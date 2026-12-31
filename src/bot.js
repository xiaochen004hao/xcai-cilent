import { loadConfig, loadSystemPrompt, loadToolDefinitions, promptFingerprint, loadFallbackLines, loadPromoText, loadRateLimitLines } from './config.js';
import { isPrivateUrl } from './net-guard.js';
import { createBackend, GLMBackend, normalizeThinkingLevel, normalizeMainProvider } from './ai.js';
import { OpenAICompatClient } from './openai-compat.js';
import { QianwenWebClient, qianwenModelLabel } from './qianwen-web.js';
import { YuanbaoWebClient } from './yuanbao-web.js';
import { ApiLimiter } from './api-limiter.js';
import { migrateState, SCHEMA_VERSION } from './state-migrate.js';
import { GroupProfiles } from './group-profiles.js';
import {
  AMD_DEFAULT_MODEL, AMD_FALLBACK_CHAIN, AMD_DEFAULT_BASE, AMD_CATALOG,
  normalizeAmdModel, fallbackModelsFor,
  normalizeProviderId, providerLabel, providerDescriptor,
} from './providers.js';
import { createToolRunner } from './tools.js';
import { createLogger, preview, shortId } from './logger.js';
import { isGuardRefusal, humanizeMessageContent, senderLevelTag, cleanOutgoingText, convertNativeToolCalls, stripParagraphEndingPeriods } from './format.js';
import { mergeStates, syncWithRemote } from './statesync.js';
import { GitHubGistStore } from './github-sync.js';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const RATE_LIMIT_RE = /10061|\b429\b|请求过于频繁/;
const SILENCE = '【SILENCE】';
/** 非管理员调用管理工具时的拦截返回（不是 Error，避免模型反复重试同一错误） */
const ADMIN_DENIED = '（未执行）你不是本群管理员，没有这个权限。直接跟对方说你弄不了，别再去试管理工具，也别向群友解释系统报错。';

/**
 * 「一次回复多条气泡」的分隔符。
 * 模型把要连发的几条写在**同一条回复**里，用 `<msg/>` 隔开：程序逐条发出去，
 * 群友看到的是好几条独立气泡，但只花 1 次请求（以前是每条一个来回，很容易撞限流）。
 * 宽容一点：`<msg></msg>`、`[[msg]]`、`〔msg〕` 都认。
 */
/**
 * 「这轮真说完了」标记：模型在一轮回复的最后写 `<done/>`，程序就不再拿回声去问它，
 * 直接结束这条链路——每次说完省掉一次必然只会回 【SILENCE】 的请求。
 */
const DONE_TOKEN = /(?:<done\s*\/?>|<\/done>|【END】|〔\s*end\s*〕)/gi;

/**
 * 气泡分隔符：`<msg/>`。
 * 支持**每条之间单独等一会儿**：`<msg 1000/>`＝等 1 秒再发下一条（毫秒，也可写 `<msg wait="3000"/>`）。
 * 这样"先说你好，一秒后说哈哈哈，三秒后说再见"能在**一次请求**里做到，不用一轮一轮问模型。
 */
const BUBBLE_BREAK = /\s*<msg\b([^>]*?)\/?>\s*/gi;

/**
 * 「发出那一刻的真实时间」占位符 `<now/>`。
 * 模型没法知道现在几点，工具又只能一次回复查一次 —— 让它写 `<now/>`，
 * 由程序在**每条气泡真正发出去的那一毫秒**替换成真实时间，就不会有"编时间"和"三轮才对"。
 *   `<now/>`       → 2026-12-12 20:56:09
 *   `<now time/>`  → 20:56:09
 *   `<now date/>`  → 2026-12-12
 */
const NOW_TOKEN = /<\s*now(?:\s+(time|clock|date|weekday|week))?\s*\/?>/gi;

export function formatNow(timezone = 'Asia/Shanghai', style = 'full') {
  const opts = style === 'time'
    ? { timeZone: timezone, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : style === 'date'
      ? { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }
      : style === 'weekday'
        ? { timeZone: timezone, weekday: 'long' }
        : { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' };
  const locale = style === 'weekday' ? 'zh-CN' : 'sv-SE';
  try {
    return new Intl.DateTimeFormat(locale, opts).format(new Date());
  } catch {
    return new Intl.DateTimeFormat(locale, { ...opts, timeZone: 'Asia/Shanghai' }).format(new Date());
  }
}

/** 把文本里的 `<now/>` 换成此刻的真实时间 */
export function renderNowTokens(text, timezone) {
  return String(text ?? '').replace(NOW_TOKEN, (_m, style) => {
    const kind = String(style || '').toLowerCase();
    const st = kind === 'time' || kind === 'clock' ? 'time'
      : kind === 'date' ? 'date'
        : kind === 'weekday' || kind === 'week' ? 'weekday' : 'full';
    return formatNow(timezone, st);
  });
}

/** 单条等待的上限：再长就不像活人在打字了，也怕把链路挂住 */
const MAX_BUBBLE_WAIT = 30000;
/** 一条回复里所有气泡等待的总上限，防止模型写一串 30s 把链路挂住 */
const MAX_TOTAL_WAIT = 120000;

/**
 * 把一条回复拆成多条气泡。
 * @returns {{text:string, waitMs:number|null}[]} waitMs = 这条**之前**要等多久（只有分隔符带了时间才有）
 */
export function splitBubbleParts(text, max = 12) {
  // 兼容早期写法
  const s = String(text ?? '')
    .replace(/<\/msg\s*>/gi, '<msg/>')          // </msg> 也当分隔符
    .replace(/\[\[\s*msg[^\]]*\]\]/gi, '<msg/>')
    .replace(/〔\s*msg[^〕]*〕/gi, '<msg/>')
    .trim();
  if (!s) return [];

  const parts = [];
  let last = 0;
  let wait = null;
  BUBBLE_BREAK.lastIndex = 0;
  for (let m = BUBBLE_BREAK.exec(s); m; m = BUBBLE_BREAK.exec(s)) {
    const chunk = s.slice(last, m.index).trim();
    const num = (m[1] || '').match(/\d+/);
    const ms = num ? Math.min(Math.max(Number(num[0]), 0), MAX_BUBBLE_WAIT) : null;
    if (chunk) parts.push({ text: chunk, waitMs: wait });
    else if (ms !== null) wait = ms; // 连续分隔符：时间叠加到下一段
    last = BUBBLE_BREAK.lastIndex;
    wait = ms;
  }
  const tail = s.slice(last).trim();
  if (tail) parts.push({ text: tail, waitMs: wait });
  if (!parts.length) return [];

  if (parts.length > max) {
    const head = parts.slice(0, max - 1);
    const merged = parts.slice(max - 1).map((p) => p.text).join('\n');
    return [...head, { text: merged, waitMs: parts[max - 1].waitMs }];
  }
  return parts;
}

/** 只要文本（兼容旧调用/测试） */
export function splitBubbles(text, max = 12) {
  return splitBubbleParts(text, max).map((p) => p.text);
}


/** "机器人被装进会话"的事件名：Kuke 不同版本叫法不一样，统一按入群处理 */
const INSTALL_EVENTS = new Set([
  'bot.installed', 'bot.install', 'bot.added', 'bot.installation.created',
  'group.bot.installed', 'group.bot.added', 'bot_installed',
  'bot.enabled', 'bot.installation.updated', 'group.bot.enabled',
]);

/** "机器人被移出会话 / 停用 / 群被删除"的事件名：统一标记会话不可用（保留历史，仅停止访问） */
const REMOVE_EVENTS = new Set([
  'bot.removed', 'bot.uninstalled', 'bot.installation.deleted', 'bot.disabled',
  'group.bot.removed', 'group.bot.disabled', 'bot_removed', 'group.deleted',
  'conversation.deleted',
]);
/** 群被删/解散：彻底清除本地数据 */
const HARD_DELETE_EVENTS = new Set(['group.deleted', 'conversation.deleted']);
/** 机器人被移出/卸载（不是禁用）：彻底清除本地数据 */
const BOT_REMOVED_EVENTS = new Set([
  'bot.removed', 'bot.uninstalled', 'bot.installation.deleted', 'group.bot.removed', 'bot_removed',
]);
/** 机器人被停用/禁用：保留数据，只停止响应 */
const BOT_DISABLED_EVENTS = new Set(['bot.disabled', 'group.bot.disabled']);

/** 图片扩展名（Kuke 的存储路径经常没有扩展名，所以这只能当辅助判断） */
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|heic)(\?[^#]*)?(#.*)?$/i;

/** 头像/图标/封面这类 URL 不是"对方发来的图"，必须排除，否则会把对方头像当图片发给 GLM */
const IGNORE_KEY_RE = /^(avatar|avatar_url|icon|icon_url|emoji|badge|cover|cover_url|background|bg)$/i;

function isImageUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) && IMAGE_EXT_RE.test(value.split('?')[0]);
}

/** 相对路径按 Kuke API 的 origin 补全（/api/v1/uploads/... 这种） */
function resolveUrl(raw, base) {
  if (!raw || typeof raw !== 'string') return '';
  const s = raw.trim().replace(/^&amp;/, '&');
  if (/^(https?:)?\/\//i.test(s)) return s.startsWith('//') ? `https:${s}` : s;
  if (s.startsWith('/')) {
    try { return new URL(s, base).toString(); } catch { return ''; }
  }
  if (/^data:image\//i.test(s)) return '';
  return '';
}

function shorten(url, n = 70) {
  return String(url).length > n ? `${String(url).slice(0, n)}…` : String(url);
}

/**
 * 递归找出一个结构里像图片的地址。
 * Kuke 各接口对图片字段命名不统一，这里按「键名像图片 / 类型像图片 / 后缀像图片」三选一。
 *
 * @param {any} node
 * @param {string} typeHint 消息 type（image 时对内层一切 url 都放宽）
 * @returns {Array<{url:string, thumb:string}>}
 */
function scanMediaNodes(node, typeHint = '', depth = 0, seen = new Set()) {
  const out = [];
  if (!node || depth > 5) return out;
  if (typeof node === 'string') {
    if (isImageUrl(node)) out.push({ url: node, thumb: '' });
    return out;
  }
  if (typeof node !== 'object') return out;
  if (seen.has(node)) return out;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node) out.push(...scanMediaNodes(item, typeHint, depth + 1, seen));
    return out;
  }

  const kind = String(node.type || node.kind || node.category || node.mime || node.content_type || '').toLowerCase();
  const imageish = /image|photo|picture|img|sticker|gif|图/.test(kind)
    || /^image$/i.test(typeHint);
  const urlish = ['url', 'src', 'href', 'link', 'path', 'file', 'file_url', 'fileUrl', 'image_url', 'imageUrl',
    'thumbnail', 'thumbnail_url', 'thumb', 'thumb_url', 'preview', 'preview_url', 'previewUrl',
    'origin_url', 'originUrl', 'raw_url', 'rawUrl', 'download_url', 'downloadUrl'];

  const pick = (obj) => {
    for (const key of urlish) {
      const val = obj[key];
      if (typeof val === 'string' && val) {
        const thumb = obj.thumbnail_url || obj.thumb_url || obj.thumb || obj.preview_url || '';
        out.push({ url: val, thumb: typeof thumb === 'string' ? thumb : '' });
      } else if (val && typeof val === 'object' && typeof val.url === 'string') {
        out.push({ url: val.url, thumb: '' });
      }
    }
  };

  if (imageish) pick(node);

  for (const [key, val] of Object.entries(node)) {
    if (IGNORE_KEY_RE.test(key)) continue;
    const keyIsImage = /image|img|photo|picture|pic|sticker|thumb|attachment|media|file|upload/i.test(key);
    if (typeof val === 'string') {
      if (!/^https?:\/\//i.test(val) && !val.startsWith('/')) continue;
      if (imageish || keyIsImage || isImageUrl(val)) {
        const thumb = node.thumbnail_url || node.thumb_url || '';
        out.push({ url: val, thumb: typeof thumb === 'string' ? thumb : '' });
      }
    } else if (val && typeof val === 'object') {
      out.push(...scanMediaNodes(val, imageish || keyIsImage ? 'image' : typeHint, depth + 1, seen));
    }
  }

  // 去重（同一个 url 只保留一次）
  const uniq = new Map();
  for (const hit of out) if (hit.url && !uniq.has(hit.url)) uniq.set(hit.url, hit);
  return [...uniq.values()];
}

/**
 * XCAIBot —— Scratch 项目 `主场景/AI/main.js` + `全局/#modules/ai/main.js` 的 JS 移植。
 *
 * Scratch 结构映射：
 *   whenBotEvent            -> handleEvent(type, payload)
 *   clone per conversation  -> Session（每群独立后端 + 消息缓冲）
 *   "ai.问"                 -> backend.ask()
 *   "ai.调用工具"           -> toolRunner.run()
 *   主循环 while(true)      -> Session.processPending()（由事件驱动/轮询驱动）
 */
export class XCAIBot {
  constructor(options = {}) {
    this.config = loadConfig(options);
    // 控制台保存的运行期配置覆盖（.state/runtime.json）：下次启动继续生效
    const runtime = loadRuntimeOverrides(this.config);
    if (runtime) Object.assign(this.config, runtime);
    this.log = createLogger({ level: this.config.logLevel, tag: 'XCAI' });
    this.systemPrompt = loadSystemPrompt(this.config);
    // 原始工具清单：模型写出不存在的工具时，原样再发它一次
    this.toolDefinitions = loadToolDefinitions();
    // 安全拦截兜底话术（模型被平台拦成空回复/模板道歉时用一句真人话带过）
    this.fallbackLines = loadFallbackLines();
    // 提示词指纹：变了就不再续接旧 GLM 会话（旧会话里没有新设定）
    this.promptHash = promptFingerprint(this.systemPrompt);
    this.driver = null;
    this.sessions = new Map(); // conversationId -> Session
    // 每个群机器人的角色（admin/member/unknown）：管理员工具门禁 + 每轮状态提示用
    this._roles = new Map();
    this._stateDirty = false;
    // 状态同步失败退避：连续失败时指数拉长自动同步间隔，日志也限频（否则每分钟刷一条 WARN）
    this._syncFailCount = 0;
    this._syncBackoffUntil = 0;
    this._syncLastWarnAt = 0;
    // 主模型提供方（XCAI_MAIN_PROVIDER）：amd（默认）| chatglm | qianwen-web | yuanbao-web
    // 旧版 zai / hy4 作为迁移别名统一映射到 amd
    this.mainProvider = normalizeMainProvider(this.config.mainProvider);
    // 千问国内版凭证：Cookie + 用户 id + 设备 id（npm run qianwen:login 导出）
    this.qianwenReady = Boolean(this.config.qianwenCookie && this.config.qianwenUserId && this.config.qianwenDeviceId);
    // 元宝凭证：Cookie + 设备签名头（npm run yuanbao:login 导出）
    this.yuanbaoReady = Boolean(this.config.yuanbaoCookie && Object.keys(this.config.yuanbaoHeaders || {}).length);
    // GLM 网页版凭证（只在控制台按群手动选择 chatglm 时使用）
    this.chatglmReady = Boolean(this.config.chatglmRefreshToken || this.config.chatglmCookieString);
    // AMD GPU Cloud（OpenAI 兼容 API）：默认主通道；Key 为 XCAI_AMD_API_KEY（旧 HY4_API_KEY 只读兼容）
    this.amdReady = Boolean(String(this.config.amdApiKey || '').trim());
    if (this.mainProvider === 'qianwen-web' && !this.qianwenReady) {
      this.log.warn('XCAI_MAIN_PROVIDER=qianwen-web 但未配置千问国内版凭证（运行 npm run qianwen:login 导出 .state/qianwen-session.json）');
      this.mainProvider = this.amdReady ? 'amd' : (this.chatglmReady ? 'chatglm' : 'amd');
    }
    if (this.mainProvider === 'yuanbao-web' && !this.yuanbaoReady) {
      this.log.warn('XCAI_MAIN_PROVIDER=yuanbao-web 但未配置元宝凭证（运行 npm run yuanbao:login 导出 .state/yuanbao-session.json）');
      this.mainProvider = this.amdReady ? 'amd' : (this.chatglmReady ? 'chatglm' : 'amd');
    }
    if (this.mainProvider === 'amd' && !this.amdReady) {
      if (this.chatglmReady) {
        // 老用户升级/本地测试兜底：没配 AMD Key 但还有 GLM 网页凭证时先跑 chatglm（配好 Key 重启即恢复 AMD）
        this.log.warn('未配置 AMD API Key（XCAI_AMD_API_KEY），主模型暂时回退为 GLM 网页版（chatglm）；配置 Key 后重启即恢复 AMD GPU Cloud');
        this.mainProvider = 'chatglm';
      } else {
        this.log.warn('XCAI_MAIN_PROVIDER=amd 但未配置 AMD API Key（XCAI_AMD_API_KEY）：调用时会报错，请在 .env 配置或在控制台按群手动选择其它提供方');
      }
    }
    this.config.mainProvider = this.mainProvider;
    // AMD 共享限流器：主模型 + 自动降级模型共用同一个 key，串行排队、429 同步暂停
    this.amdLimiter = new ApiLimiter({
      key: 'amd',
      maxConcurrent: Number(this.config.amdConcurrency) || 1,
      minIntervalMs: Number.isFinite(Number(this.config.amdMinIntervalMs)) ? Number(this.config.amdMinIntervalMs) : 800,
      maxRetries: Number.isFinite(Number(this.config.amdMaxRetries)) ? Number(this.config.amdMaxRetries) : 2,
    });
    // 所有群会话共享一个 GLM 客户端（同一凭证池，避免每群各自 refresh）
    this.client = this.chatglmReady
      ? GLMBackend.createClient({ ...this.config, model: this.config.chatglmModel || 'glm-5.4' })
      : null;
    // 共享千问国内版客户端（Cookie+XSRF 鉴权；无需浏览器票据/滑块，凭证有效期以月计）
    this.qianwenClient = this.qianwenReady
      ? new QianwenWebClient({
        cookie: this.config.qianwenCookie || '',
        xsrfToken: this.config.qianwenXsrfToken || '',
        userId: this.config.qianwenUserId || '',
        deviceId: this.config.qianwenDeviceId || '',
        groupId: this.config.qianwenGroupId || '',
        base: this.config.qianwenBase || 'https://chat2.qianwen.com',
        model: this.config.qianwenModel || 'tongyi-qwen38-flash-model',
        timeout: Number(this.config.qianwenTimeout) || 60000,
        fetchImpl: this.config.fetchImpl,
        log: (...a) => this.log.warn('[千问国内版]', ...a),
      })
      : null;
    // 共享元宝客户端（Cookie + 设备签名头；DeepSeek 思考模式）
    this.yuanbaoClient = this.yuanbaoReady
      ? new YuanbaoWebClient({
        cookie: this.config.yuanbaoCookie || '',
        headers: this.config.yuanbaoHeaders || {},
        agentId: this.config.yuanbaoAgentId || '',
        projectId: this.config.yuanbaoProjectId || '',
        chatModelId: this.config.yuanbaoChatModelId || '',
        base: this.config.yuanbaoBase || '',
        timeout: Number(this.config.yuanbaoTimeout) || 90000,
        fetchImpl: this.config.fetchImpl,
        log: (...a) => this.log.warn('[元宝]', ...a),
      })
      : null;
    // 自动降级通道：只使用 AMD API 模型（默认 GLM-5.3-Flash），与主模型共享限流器；
    // 网页通道（chatglm / qianwen-web / yuanbao-web）只能在控制台按群手动选择，不参与自动降级。
    this.fallback = this._buildFallback();
    const providerDesc = this.mainProvider === 'qianwen-web'
      ? `千问国内版 qianwen.com（${qianwenModelLabel(this.config.qianwenModel)}）`
      : this.mainProvider === 'yuanbao-web'
        ? '腾讯元宝 yuanbao.tencent.com（DeepSeek 思考模式）'
        : this.mainProvider === 'amd'
          ? `AMD GPU Cloud（${this.config.model || AMD_DEFAULT_MODEL}${this.fallback?.models?.length ? `，自动降级 ${this.fallback.models.join('/')}` : ''}）`
          : `chatglm.cn（${this.config.chatglmModel || 'glm-5.4'}）`;
    this.log.info(`主模型提供方: ${providerDesc}`);
    this.state = { lastIds: {}, messageCursors: {}, deletedConversations: {}, welcomed: {}, sessions: {}, groupSettings: {} };
    // 正在进行的失效群扫描（防止定时+控制台重复跑）
    this._staleScanPromise = null;
    // 群资料缓存（群名/头像/简介）：控制台展示真实群信息，Session 初始化时顺手更新
    this.groups = new GroupProfiles({ bot: this, log: (...a) => this.log.debug('群资料', ...a) });
    this.groups.load();
    // 降级回答标记（控制台在聊天记录里给这些消息加「降级回答」角标）
    this._fallbackReplies = new Map();
    // 运行期观测（控制台用）：按模型聚合的调用统计 + 降级次数 + 事件环形缓冲
    this.modelStats = {};
    this._fallbackCount = 0;
    this._lastFallback = null;
    this._startedAt = Date.now();
    this._events = [];
    this._eventSeq = 0;
    this._eventSubs = new Set();
    this.toolRunner = createToolRunner({
      getOnlineUsers: () => this.driver?.getOnlineUsers?.() ?? '[]',
      getGroupInfo: (cid) => this.driver?.getConversationContext?.(cid) ?? null,
      getMembers: (cid) => this.driver?.getMembers?.(cid) ?? [],
      getUser: (uid) => this.driver?.getUser?.(uid) ?? null,
      listGroupFiles: (cid, opts) => this.driver?.listGroupFiles?.(cid, opts) ?? [],
      communityApi: (method, p, opts) => this.driver?.communityApi?.(method, p, opts),
      runPythonTimeout: 2000,
      timezone: this.config.timezone,
    });
    // 已发过宣传的会话：内存去重 + 落盘去重（重启也不能再发一遍）
    this._welcomed = new Set();
    this.promo = loadPromoText();
  }

  /** 注入 chat 驱动（demo / http），并恢复持久化状态 */
  async attachDriver(driver) {
    this.driver = driver;
    driver.onEvent((type, payload) => this.handleEvent(type, payload));
    await this._loadState();
    for (const id of Object.keys(this.state.welcomed || {})) this._welcomed.add(String(id));
    this.log.info(`机器人已连接驱动: ${driver.constructor.name}`);
    if (this._welcomed.size) this.log.info(`已发过宣传的私聊会话: ${this._welcomed.size} 个（不再重发）`);
    // 本地 ↔ 云端 state 同步（configured 才启用）：先拉一次合并完，再开始定时推送
    if (this._syncConfigured()) {
      await this.syncState('startup');
      this._startStateSync();
    }
    // 启动后延迟扫描一次失效会话（群被删/机器人被移出 → 清除本地数据；仅被停用 → 保留）
    if (typeof driver.listConversations === 'function' || typeof driver.probeConversationStatus === 'function') {
      const t = setTimeout(() => { this.detectStaleConversations().catch(() => {}); }, 2500);
      t.unref?.();
    }
  }

  /**
   * 清除某个群在本地的全部数据（群被删除 / 机器人被移出时调用）：
   * state.sessions（含各平台对话记录/dialog）、groupSettings、messageCursors、lastIds、welcomed、
   * 内存里的 Session/切换暂存/群缓存/角色/降级回答标记、groups.json 群资料；并写墓碑防止状态同步复活。
   */
  async purgeConversationData(conversationId, reason = '') {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return false;
    const old = this.sessions.get(cid);
    if (old?.dispose) { try { old.dispose(); } catch { /* 忽略 */ } }
    this.sessions.delete(cid);
    this._switchCarry?.delete?.(cid);
    this._roles?.delete?.(cid);
    this._roleAt?.delete?.(cid);
    this._groupCache?.delete?.(cid);
    this._fallbackReplies?.delete?.(cid);
    this._welcomed?.delete?.(cid);
    try { this.groups?.remove?.(cid); } catch { /* 忽略 */ }
    if (!this.state || typeof this.state !== 'object') this.state = {};
    if (!this.state.deletedConversations || typeof this.state.deletedConversations !== 'object') this.state.deletedConversations = {};
    this.state.deletedConversations[cid] = Date.now();
    for (const k of ['sessions', 'groupSettings', 'messageCursors', 'lastIds', 'welcomed']) {
      if (this.state[k] && typeof this.state[k] === 'object') delete this.state[k][cid];
    }
    await this.saveState();
    this.log.info(`已彻底清除失效群 ${cid} 的本地数据${reason ? `（${reason}）` : ''}`);
    return true;
  }

  /**
   * 扫描本地存过数据的会话，找出已失效的：
   * - 先拿机器人所在会话清单（GET /bot-api/conversations）；不在清单里的逐个探测：
   *   - 群被删除/解散 → 清除全部本地数据
   *   - 机器人被移出（群还在但机器人不在成员里）→ 清除全部本地数据
   *   - 机器人仅被停用/禁用（群在且机器人还在）→ 只标记不可用，保留数据
   *   - 网络/权限不明 → 不清
   * 返回 [{cid, state, action}]。
   */
  async detectStaleConversations({ purge = true, reason = 'scan' } = {}) {
    if (this._staleScanPromise) return this._staleScanPromise;
    this._staleScanPromise = (async () => {
      const results = [];
      if (!this.driver || typeof this.driver.listConversations !== 'function') return results;
      let list;
      try { list = await this.driver.listConversations(); } catch (e) {
        this.log.warn(`扫描失效群失败：拿不到会话清单（${String(e.message || e).slice(0, 100)}）`);
        return results;
      }
      const present = new Set();
      for (const c of (Array.isArray(list) ? list : [])) {
        const id = c?.id ?? c?.conversation_id;
        if (id != null) present.add(String(id));
      }
      if (!present.size) return results; // 清单空（接口异常/分页差异）不贸然清理
      const store = (m) => (m && typeof m === 'object' ? Object.keys(m) : []);
      const candidates = new Set([
        ...store(this.state?.sessions), ...store(this.state?.groupSettings),
        ...store(this.state?.messageCursors), ...store(this.state?.lastIds),
        ...Array.from(this.groups?.map?.keys?.() || []),
      ]);
      for (const cid of candidates) {
        if (present.has(cid)) continue;
        if (this.state?.deletedConversations?.[cid]) continue;
        if (typeof this.driver.probeConversationStatus !== 'function') continue;
        let st;
        try { st = await this.driver.probeConversationStatus(cid); } catch (e) { st = { state: 'unknown', error: e.message }; }
        const state = st?.state || 'unknown';
        let action = 'keep';
        if (state === 'deleted' || state === 'kicked') {
          if (purge) {
            try { this.driver?.markConversationRemoved?.(cid, `stale:${state}`); } catch { /* 忽略 */ }
            await this.purgeConversationData(cid, state === 'deleted' ? '群已删除/解散' : '机器人已被移出群');
            action = 'purged';
          }
          else action = 'would-purge';
        } else if (state === 'disabled') {
          action = 'disabled-keep';
          this.log.info(`失效群扫描：群 ${cid} 机器人仅被停用（保留数据）`);
        } else {
          action = 'unknown-keep';
          this.log.warn(`失效群扫描：群 ${cid} 无法判定状态（${st?.detail || st?.error || state}），暂不清除数据`);
        }
        results.push({ cid, state, action });
      }
      return results;
    })();
    try { return await this._staleScanPromise; } finally { this._staleScanPromise = null; }
  }

  /** 是否配置了任一种 state 同步（HTTP 控制台端点 或 GitHub 私密 Gist） */
  _syncConfigured() {
    if (this.config.stateSyncUrl && this.config.stateSyncToken) return true;
    return Boolean(this.config.stateGhToken);
  }

  /** 同步方式：'http' | 'github' | 'none'（HTTP 端点优先） */
  syncMode() {
    if (this.config.stateSyncUrl && this.config.stateSyncToken) return 'http';
    if (this.config.stateGhToken) return 'github';
    return 'none';
  }

  _stateSig(st) {
    return JSON.stringify({ w: st?.welcomed || {}, l: st?.lastIds || {}, m: st?.messageCursors || {}, d: st?.deletedConversations || {}, s: st?.sessions || {}, g: st?.groupSettings || {} });
  }

  /** 初始化/复用一个 GitHub Gist 客户端；本地新建的 gist id 会落到 .state/github-sync.json */
  _getGitHubStore() {
    if (this._ghStore) return this._ghStore;
    let gistId = String(this.config.stateGhGist || '').trim();
    const file = path.join(path.dirname(this.config.stateFile || ''), 'github-sync.json');
    if (!gistId && existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        if (saved?.gistId) gistId = String(saved.gistId);
      } catch { /* 忽略 */ }
    }
    this._ghStore = new GitHubGistStore({
      token: this.config.stateGhToken,
      gistId,
      fileName: this.config.stateGhFile || 'xcai-state.json',
      apiBase: this.config.stateGhApi || 'https://api.github.com',
      fetchImpl: this.config.fetchImpl,
      log: (...a) => this.log.warn('[GitHub同步]', ...a),
      onGistId: async (id) => {
        this.config.stateGhGist = id;
        try {
          const { mkdir, writeFile } = await import('node:fs/promises');
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, JSON.stringify({ gistId: id, savedAt: new Date().toISOString() }, null, 2), 'utf8');
        } catch { /* 落盘失败不影响同步 */ }
        this.log.warn(`已创建 GitHub 私密 Gist，id=${id}。请把 XCAI_STATE_GH_GIST=${id} 填到本机和云端环境变量（否则云端会另建一个）`);
      },
    });
    return this._ghStore;
  }

  /** GitHub Gist 同步：pull → merge → 有变化就应用并 push */
  async _syncGithub(reason = '') {
    const store = this._getGitHubStore();
    const remote = await store.pull();
    const local = this.state || {};
    const merged = remote ? mergeStates(local, remote) : { ...local, updatedAt: new Date().toISOString() };
    const localHasNew = this._stateSig(merged) !== this._stateSig(local);
    const wasDirty = Boolean(this._stateDirty);
    if (localHasNew) {
      this.applyMergedState(merged, { save: false });
      this.log.info(`状态同步(GitHub/${reason})：已合并远端 ${Object.keys(merged.sessions || {}).length} 个会话 / ${Object.keys(merged.welcomed || {}).length} 条宣传记录`);
    }
    await this.saveState({ skipSyncFlag: true });
    const needPush = reason === 'startup' || !remote || localHasNew || wasDirty;
    if (needPush) {
      const r = await store.push(this.state);
      if (reason === 'startup' && !r.created) this.log.info(`状态同步(GitHub/${reason})：已与 Gist ${r.id} 对齐`);
    }
    this._stateDirty = false;
    return this.state;
  }

  // ------------------------------------------------------------------ 状态同步
  /** 把一份（合并后的）state 应用到内存（不直接覆盖运行中的 GLM 会话，只影响落盘/后续新会话） */
  applyMergedState(merged, { save = true } = {}) {
    // 合并来的 state 同样先做 schema v2 迁移（丢掉旧 zai|* / hy4|* 槽位）
    this.state = { ...migrateState(merged), promptHash: this.promptHash };
    for (const id of Object.keys(this.state.welcomed || {})) this._welcomed.add(String(id));
    // 导入/同步带来不同的会话 id 时，丢弃空闲的旧内存会话，下一条消息按新 id 续接。
    // 关键：必须按当前后端对应的平台/模型槽位比较——以前拿 GLM id 去比千问会话，每次同步都误删重建（"经常开新对话"）。
    let dropped = 0;
    for (const [id, s] of [...this.sessions]) {
      const saved = merged?.sessions?.[id] || {};
      const prov = s.backend?.provider || 'chatglm';
      const model = this._backendModel(s.backend || {});
      const slot = saved.platformSessions?.[`${prov}|${model}`];
      const metaOk = !saved.aiProvider || (saved.aiProvider === prov && (!saved.aiModel || saved.aiModel === model));
      const legacyOk = metaOk && (saved.aiProvider === prov);
      if (prov === 'amd') {
        // 无状态后端（AMD）：只有合并进来更长的 dialog 历史时才丢弃空闲会话，让下条消息按新历史重建
        const wantLen = Array.isArray(slot?.dialog) ? slot.dialog.length : 0;
        const curLen = typeof s.backend?.exportDialog === 'function' ? s.backend.exportDialog().length : 0;
        if (wantLen > curLen && !s.processing) {
          this.sessions.delete(id);
          dropped += 1;
        }
        continue;
      }
      const want = prov === 'qianwen-web'
        ? (slot?.sessionId || (legacyOk ? saved.qianwenSessionId : '') || '')
        : prov === 'yuanbao-web'
          ? (slot?.conversationId || (legacyOk ? saved.yuanbaoConversationId : '') || '')
          : (slot?.conversationId || (legacyOk ? saved.glmConversationId : '') || '');
      const cur = s.backend?.conversationId || '';
      if (want && want !== cur && !s.processing) {
        this.sessions.delete(id);
        dropped += 1;
      }
    }
    if (dropped) this.log.info(`状态合并：${dropped} 个空闲会话将在下条消息按同步来的会话 id 续接`);
    if (save) this.saveState().catch(() => {});
    return this.state;
  }

  /** 与云端/另一实例交换并合并 state；成功返回合并后状态，失败只记日志（不打断机器人） */
  async syncState(reason = '') {
    if (this._syncing || !this._syncConfigured()) return null;
    if (reason === 'interval' && Date.now() < (this._syncBackoffUntil || 0)) return null;
    this._syncing = true;
    try {
      let result;
      if (this.syncMode() === 'github') {
        result = await this._syncGithub(reason);
      } else {
        const merged = await syncWithRemote({
          url: this.config.stateSyncUrl,
          token: this.config.stateSyncToken,
          state: this.state,
          fetchImpl: this.config.fetchImpl,
          log: this.log,
        });
        this.applyMergedState(merged, { save: false });
        await this.saveState({ skipSyncFlag: true });
        this._stateDirty = false;
        if (reason === 'startup') {
          const s = merged.sessions || {};
          this.log.info(`状态同步(${reason})：已合并 ${Object.keys(s).length} 个会话 / ${Object.keys(merged.welcomed || {}).length} 条宣传记录`);
        } else {
          this.log.debug(`状态同步(${reason})完成`);
        }
        result = this.state;
      }
      this._syncFailCount = 0;
      this._syncBackoffUntil = 0;
      this._syncLastWarnAt = 0;
      return result;
    } catch (e) {
      this._syncFailCount += 1;
      // 20s → 40s → 80s … 上限 10 分钟；自动同步跳过退避期，手动同步不受限
      const delay = Math.min(10 * 60000, 20000 * (2 ** Math.min(6, this._syncFailCount - 1)));
      this._syncBackoffUntil = Date.now() + delay;
      const now = Date.now();
      if (this._syncFailCount === 1 || now - this._syncLastWarnAt >= 5 * 60000) {
        this._syncLastWarnAt = now;
        const tail = this._syncFailCount > 1
          ? `（连续第 ${this._syncFailCount} 次失败，已退避 ${Math.round(delay / 1000)}s）`
          : `（${Math.round(delay / 1000)}s 后自动重试）`;
        this.log.warn(`状态同步失败（本地状态不受影响）${tail}: ${e.message}`);
      } else {
        this.log.debug(`状态同步失败（连续第 ${this._syncFailCount} 次，静默退避中）: ${e.message}`);
      }
      return null;
    } finally {
      this._syncing = false;
    }
  }

  _startStateSync() {
    if (this._syncTimer) return;
    const interval = Math.max(5000, Number(this.config.stateSyncIntervalMs) || 60000);
    const isGh = this.syncMode() === 'github';
    this._syncTimer = setInterval(() => {
      // HTTP 端点模式：有本地变更才推（远端会主动打到本机端点）；GitHub 模式：每轮都拉一次看远端有没有新东西
      if (this._stateDirty || isGh) this.syncState('interval').catch(() => {});
    }, interval);
    this._syncTimer.unref?.();
    const target = isGh
      ? `GitHub 私密 Gist ${this._ghStore?.gistId || this.config.stateGhGist || '(首次推送自动创建)'}`
      : this.config.stateSyncUrl;
    this.log.info(`状态同步已启用（${isGh ? 'GitHub Gist' : 'HTTP 端点'}）→ ${target}（每 ${Math.round(interval / 1000)}s 同步；同一时间只应有一个实例在收消息）`);
  }

  // ------------------------------------------------------------------ 群角色 / 管理员门禁
  /**
   * 查本群成员，确认机器人自己的角色（owner/admin → admin，其余 → member；查不到 → unknown）。
   * 匹配优先级：user_id === botUserId → 机器人标记的成员 → 昵称等于机器人名 → 唯一 bot 成员。
   */
  async refreshSessionRole(conversationId, { force = false } = {}) {
    const cid = String(conversationId);
    const cached = this._roles.get(cid);
    if (!force && cached && Date.now() - (this._roleAt?.get?.(cid) || 0) < 30000) return cached;
    let role = 'unknown';
    try {
      const members = await this.driver?.getMembers?.(conversationId);
      if (Array.isArray(members) && members.length) {
        const meId = this.driver?.botUserId;
        const nickOf = (m) => m.nickname || m.user?.nickname || m.user?.username || '';
        const uidOf = (m) => m.user_id ?? m.user?.id ?? m.id;
        const isBot = (m) => Boolean(m.is_bot || m.user?.is_bot);
        let mine = meId != null ? members.find((m) => Number(uidOf(m)) === Number(meId)) : null;
        if (!mine) {
          const named = members.filter((m) => nickOf(m) === this.config.name);
          mine = named.find(isBot) || named[0] || null;
        }
        if (!mine) {
          const bots = members.filter(isBot);
          if (bots.length === 1) mine = bots[0];
        }
        if (mine) {
          const r = String(mine.role || mine.role_code || '').toLowerCase();
          role = (r === 'owner' || r === 'admin' || r === '管理员' || r === '群主') ? 'admin' : 'member';
        } else {
          this.log.debug(`群 ${cid} 成员列表里没找到机器人自己，角色保持 unknown`);
        }
      }
    } catch (e) {
      this.log.debug(`查询群 ${cid} 机器人角色失败: ${e.message}`);
    }
    this._roles.set(cid, role);
    if (!this._roleAt) this._roleAt = new Map();
    this._roleAt.set(cid, Date.now());
    this.sessions.get(cid)?.backend?.setRole?.(role);
    return role;
  }

  /**
   * 控制台运行期改配置：只接受白名单键；数值/布尔/枚举做校验。
   * - RUNTIME_CONFIG_KEYS 持久化到 .state/runtime.json（重启继续生效）
   * - fallback* 重新构造备用通道客户端（不持久化密钥）
   * 返回实际生效的变更对象；非法值抛错（由控制台转 400）。
   */
  async applyRuntimeConfig(patch = {}) {
    if (!patch || typeof patch !== 'object') throw new Error('patch 必须是对象');
    const applied = {};
    const persisted = {};
    const touchAmd = { limiter: false, client: false, fallback: false };
    const numKeys = [
      'echoLimit', 'echoWindowMs', 'batchMs', 'batchMaxWaitMs', 'multiMsgDelayMs',
      'throttleIdleMs', 'throttleBurstWindowMs', 'throttleBurstCount', 'throttleFollowupWindowMs',
      'rateLimitCooldownMs', 'rateLimitMaxCooldownMs', 'guardCooldownMs',
      'amdTimeout', 'amdConcurrency', 'amdMinIntervalMs', 'amdMaxRetries',
      'amdFallbackStickyMs',
    ];
    for (const key of numKeys) {
      if (patch[key] === undefined || patch[key] === '') continue;
      const n = Number(patch[key]);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${key} 必须是非负数字`);
      if (key === 'amdTimeout' && n < 1000) throw new Error('amdTimeout 不能小于 1000ms');
      if (key === 'amdConcurrency' && n < 1) throw new Error('amdConcurrency 必须 >= 1');
      if (key === 'amdFallbackStickyMs' && n > 600000) throw new Error('amdFallbackStickyMs 不能大于 600000ms');
      if (key === 'throttleBurstCount' && n < 1) throw new Error('throttleBurstCount 必须 >= 1');
      this.config[key] = n;
      applied[key] = n;
      if (RUNTIME_CONFIG_KEYS.includes(key)) persisted[key] = n;
      if (key === 'amdTimeout' || key === 'amdMaxRetries') touchAmd.client = true;
      if (key === 'amdConcurrency' || key === 'amdMinIntervalMs' || key === 'amdMaxRetries') touchAmd.limiter = true;
    }
    // 联网搜索只属于 chatglm 网页版（内部字段 chatglmNetworking；兼容旧 patch.isNetworking 写法）
    const networkingPatch = patch.chatglmNetworking !== undefined ? patch.chatglmNetworking : patch.isNetworking;
    if (networkingPatch !== undefined) {
      const v = typeof networkingPatch === 'string'
        ? !/^(false|0|no|off)$/i.test(networkingPatch.trim())
        : Boolean(networkingPatch);
      this.config.chatglmNetworking = v;
      this.config.isNetworking = v; // 兼容旧字段 / 旧调用
      applied.chatglmNetworking = v;
      applied.isNetworking = v;
      persisted.chatglmNetworking = v;
    }
    // 低活跃群节流开关（每群状态独立，配置全局热改）
    if (patch.throttleEnabled !== undefined) {
      const v = typeof patch.throttleEnabled === 'string'
        ? !/^(false|0|no|off)$/i.test(patch.throttleEnabled.trim())
        : Boolean(patch.throttleEnabled);
      this.config.throttleEnabled = v;
      applied.throttleEnabled = v;
      persisted.throttleEnabled = v;
    }
    if (patch.thinking !== undefined) {
      const level = normalizeThinkingLevel(patch.thinking);
      if (!level) throw new Error('thinking 只能是 fast / deep / max');
      this.config.thinking = level;
      applied.thinking = level;
      persisted.thinking = level;
      // 只影响没有单独设置思考档位的群（每群覆盖优先）
      for (const [id, s] of this.sessions) {
        if (!this.getGroupSettings(id).thinking && s.backend?.setThinking) s.backend.setThinking(level);
      }
    }
    if (patch.model !== undefined) {
      const m = String(patch.model || '').trim();
      if (!m || m.length > 60) throw new Error('model 不合法');
      this.config.model = m;
      applied.model = m;
      persisted.model = m;
      // AMD 群：下条消息由 getSession 按新的「amd|模型」槽位自动切换会话；不改运行中的网页后端
    }
    if (patch.chatglmModel !== undefined) {
      const m = String(patch.chatglmModel || '').trim();
      if (!m || m.length > 60 || !/^[A-Za-z0-9._-]+$/.test(m)) throw new Error('chatglmModel 不合法');
      this.config.chatglmModel = m;
      applied.chatglmModel = m;
      persisted.chatglmModel = m;
      // 只影响没有单独设置模型/提供方的 GLM 网页群（每群覆盖优先）
      for (const [id, s] of this.sessions) {
        const gs = this.getGroupSettings(id);
        if (gs.provider === 'auto' && !gs.model && s.backend?.provider === 'chatglm' && s.backend?.config) s.backend.config.model = m;
      }
    }
    // AMD 自动降级模型链（只能是 AMD API 模型；默认 GLM-5.3-Flash）
    if (patch.amdFallbackModels !== undefined) {
      const list = (Array.isArray(patch.amdFallbackModels) ? patch.amdFallbackModels : String(patch.amdFallbackModels || '').split(','))
        .map((x) => String(x).trim()).filter(Boolean).slice(0, 6);
      if (!list.length) throw new Error('amdFallbackModels 至少一个模型');
      this.config.amdFallbackModels = list;
      applied.amdFallbackModels = list;
      persisted.amdFallbackModels = list;
      touchAmd.fallback = true;
    }
    if (touchAmd.limiter) {
      this.amdLimiter.maxConcurrent = Math.max(1, Number(this.config.amdConcurrency) || 1);
      this.amdLimiter.minIntervalMs = Math.max(0, Number(this.config.amdMinIntervalMs) || 0);
      this.amdLimiter.maxRetries = Math.max(0, Number(this.config.amdMaxRetries) || 0);
    }
    if (touchAmd.client || touchAmd.limiter) {
      for (const s of this.sessions.values()) {
        const c = s.backend?.client;
        if (s.backend?.provider === 'amd' && c) {
          c.timeout = Number(this.config.amdTimeout) || 120000;
          c.maxRetries = Math.max(0, Number(this.config.amdMaxRetries) || 0);
        }
      }
      touchAmd.fallback = true;
    }
    if (touchAmd.fallback) this.rebuildFallback();
    if (Object.keys(persisted).length) {
      try {
        const file = runtimeConfigFile(this.config);
        let cur = {};
        if (existsSync(file)) { try { cur = JSON.parse(readFileSync(file, 'utf8')); } catch {} }
        Object.assign(cur, persisted);
        const { mkdir, writeFile } = await import('node:fs/promises');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify(cur, null, 2), 'utf8');
      } catch (e) {
        this.log.warn('保存运行期配置失败:', e.message);
      }
    }
    return applied;
  }

  /** 配置变更后重建备用通道 */
  rebuildFallback() {
    this.fallback = this._buildFallback();
    this._sessionFallback = new Map();
  }

  /** 运行期热更新千问国内版凭证（重新 npm run qianwen:login 后可热加载） */
  reloadQianwenSession(saved = {}) {
    const next = {
      cookie: String(saved.cookie || '').trim(),
      xsrfToken: String(saved.xsrfToken || '').trim(),
      userId: String(saved.userId || '').trim(),
      deviceId: String(saved.deviceId || '').trim(),
    };
    if (!next.cookie || !next.userId || !next.deviceId) return false;
    this.config.qianwenCookie = next.cookie;
    if (next.xsrfToken) this.config.qianwenXsrfToken = next.xsrfToken;
    this.config.qianwenUserId = next.userId;
    this.config.qianwenDeviceId = next.deviceId;
    const seen = new Set();
    const visit = (client) => {
      if (!client || seen.has(client)) return;
      seen.add(client);
      if (typeof client.setAuth === 'function') client.setAuth(next);
      if (Array.isArray(client.providers)) client.providers.forEach(visit);
    };
    visit(this.qianwenClient);
    visit(this.fallback);
    return true;
  }

  /** 运行期热更新元宝凭证（重新 npm run yuanbao:login 后可热加载） */
  reloadYuanbaoSession(saved = {}) {
    const cookie = String(saved.cookie || '').trim();
    const headers = saved.headers && typeof saved.headers === 'object' ? saved.headers : {};
    if (!cookie || !Object.keys(headers).length) return false;
    this.config.yuanbaoCookie = cookie;
    this.config.yuanbaoHeaders = headers;
    if (saved.agentId) this.config.yuanbaoAgentId = String(saved.agentId);
    if (saved.projectId) this.config.yuanbaoProjectId = String(saved.projectId);
    this.yuanbaoReady = true;
    const seen = new Set();
    const visit = (client) => {
      if (!client || seen.has(client)) return;
      seen.add(client);
      if (typeof client.setAuth === 'function') client.setAuth({ cookie, headers });
      if (Array.isArray(client.providers)) client.providers.forEach(visit);
    };
    visit(this.yuanbaoClient);
    visit(this.fallback);
    return true;
  }

  /**
   * 组装自动降级通道：只使用 AMD GPU Cloud 的 API 模型（默认链 DeepSeek-V4.1-Flash → Hy4.1-flash，
   * 可用 XCAI_AMD_FALLBACK_MODELS 配置）。
   * 网页通道（chatglm / qianwen-web / yuanbao-web）只能在控制台按群手动选择，绝不进入自动降级。
   * 缺 AMD Key，或降级模型与主模型（provider=amd 时）完全重复 → 返回 null。
   */
  _buildFallback() {
    const c = this.config;
    const apiKey = String(c.amdApiKey || '').trim();
    if (!apiKey) return null;
    const mainProv = normalizeMainProvider(c.mainProvider);
    const mainModel = mainProv === 'amd' ? normalizeAmdModel(c.model) : '';
    const models = mainProv === 'amd'
      ? fallbackModelsFor(mainModel, c.amdFallbackModels)
      : (Array.isArray(c.amdFallbackModels) ? c.amdFallbackModels : [c.amdFallbackModels])
        .map((x) => normalizeAmdModel(x)).filter(Boolean);
    const uniq = [...new Set(models)].filter((m) => !(mainProv === 'amd' && m === mainModel));
    if (!uniq.length) return null;
    return this._newFallbackClient(uniq);
  }

  _newFallbackClient(models) {
    const c = this.config;
    return new OpenAICompatClient({
      apiKey: String(c.amdApiKey || '').trim(),
      base: String(c.amdBase || AMD_DEFAULT_BASE).replace(/\/+$/, ''),
      models,
      timeout: Number(c.amdTimeout) || 120000,
      maxRetries: Number.isFinite(Number(c.amdMaxRetries)) ? Number(c.amdMaxRetries) : 2,
      fetchImpl: c.fetchImpl,
      limiter: this.amdLimiter,
      limiterKey: 'amd-fallback',
      name: 'AMD 自动降级',
      log: (...a) => this.log.warn('[AMD降级]', ...a),
    });
  }

  /**
   * 给某个会话取降级客户端：候选链必须剔除「该群当前主模型」本身（群可以单独把主模型设成 DS/Hy）。
   * 旧实现所有群共用全局链：群主模型=DS 时降级链仍是 DS→Hy，先拿同一个满载模型再撞 20s 才换下一个。
   * 候选与全局默认降级链相同则直接用 this.fallback（保留测试/控制台对 bot.fallback 的热改）。
   */
  fallbackFor(provider, model) {
    if (!this.fallback) return null;
    if (provider !== 'amd') return this.fallback;
    const main = normalizeAmdModel(model);
    const models = fallbackModelsFor(main, this.config.amdFallbackModels);
    const same = models.length === this.fallback.models.length
      && models.every((m, i) => m === this.fallback.models[i]);
    if (same) return this.fallback;
    if (!this._sessionFallback) this._sessionFallback = new Map();
    const key = models.join('|');
    let c = this._sessionFallback.get(key);
    if (!c) {
      if (!String(this.config.amdApiKey || '').trim()) return null;
      c = this._newFallbackClient(models);
      this._sessionFallback.set(key, c);
    }
    return c;
  }

  // ------------------------------------------------------------------ 运行期观测（控制台）
  /** 订阅运行期事件（SSE 用）；返回取消订阅函数 */
  onEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    this._eventSubs.add(fn);
    return () => this._eventSubs.delete(fn);
  }

  _emitEvent(type, data = {}) {
    const now = Date.now();
    const ev = { id: ++this._eventSeq, at: new Date(now).toISOString(), ts: now, type, data };
    this._events.push(ev);
    if (this._events.length > 200) this._events.splice(0, this._events.length - 200);
    for (const fn of this._eventSubs) {
      try { fn(ev); } catch { /* 订阅方出错不影响主流程 */ }
    }
    return ev;
  }

  getEvents(limit = 100) {
    const n = Math.max(1, Math.min(200, Number(limit) || 100));
    return this._events.slice(-n);
  }

  /** 按「provider|model」聚合调用统计（rolling，进程内） */
  _recordModelStat(provider, model, { ok = true, latencyMs = 0, fallback = false, rateLimited = false, usage = null, error = '' } = {}) {
    const prov = String(provider || 'unknown');
    const mod = String(model || 'unknown');
    const key = `${prov}|${mod}`;
    const st = this.modelStats[key] || (this.modelStats[key] = {
      key, provider: prov, model: mod,
      calls: 0, ok: 0, errors: 0, rateLimits: 0, fallbacks: 0,
      totalLatencyMs: 0, lastLatencyMs: 0,
      lastSuccessAt: 0, lastErrorAt: 0, lastError: '',
      promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0,
      lastUsageAt: 0,
    });
    st.calls += 1;
    const lat = Math.max(0, Math.round(Number(latencyMs) || 0));
    if (ok) {
      st.ok += 1;
      st.lastLatencyMs = lat;
      if (lat) st.totalLatencyMs += lat;
      st.lastSuccessAt = Date.now();
      st.lastError = '';
    } else {
      st.errors += 1;
      st.lastErrorAt = Date.now();
      st.lastError = String(error || '').slice(0, 240);
    }
    if (rateLimited) st.rateLimits += 1;
    if (fallback) st.fallbacks += 1;
    if (usage && typeof usage === 'object') {
      st.promptTokens += Number(usage.promptTokens || 0) || 0;
      st.completionTokens += Number(usage.completionTokens || 0) || 0;
      st.reasoningTokens += Number(usage.reasoningTokens || 0) || 0;
      st.totalTokens += Number(usage.totalTokens || 0) || 0;
      st.lastUsageAt = Date.now();
    }
    return st;
  }

  getModelStats() {
    const out = {};
    for (const [key, st] of Object.entries(this.modelStats)) {
      const done = st.ok + st.errors;
      out[key] = {
        ...st,
        // 延迟只按成功调用统计（失败/限流的耗时不算进响应速度）
        avgLatencyMs: st.ok ? Math.round(st.totalLatencyMs / st.ok) : 0,
        successRate: done ? Math.round((st.ok / done) * 100) : null,
      };
    }
    return out;
  }

  /** 某会话的运行期状态快照（控制台状态接口 / 群详情抽屉用） */
  getSessionRuntime(s = {}) {
    const lim = this.amdLimiter?.snapshot?.() || null;
    const now = Date.now();
    const pending = Array.isArray(s.pending) ? s.pending.length : 0;
    const rlUntil = Math.max(0, Number(s._rateLimitedUntil) || 0);
    let state = 'idle';
    if (s.paused) state = 'paused';
    else if (s.processing) state = s._fallbackActive ? 'fallback' : 'thinking';
    else if (rlUntil > now) state = 'rate-limited';
    else if (lim && lim.pauseRemainingMs > 0 && pending > 0) state = 'rate-limited';
    else if (pending > 0) state = 'queued';
    else if (
      (s._fallbackActive && s.processing)
      || (this._lastFallback?.sessionId === String(s.id) && s.lastFallback && !s._outageNotified
        && Date.now() - Number(this._lastFallback.at || 0) < 30000)
    ) state = 'fallback';
    else if (s.lastError && s.lastErrorAt > (s.lastSuccessAt || 0) && now - s.lastErrorAt < 120000 && !s._outageNotified) state = 'error';
    const tokens = s.tokens || { prompt: 0, completion: 0, reasoning: 0, total: 0 };
    return {
      state,
      pending,
      paused: Boolean(s.paused),
      processing: Boolean(s.processing),
      processingSince: s.processingSince || 0,
      rateLimitedUntil: rlUntil > now ? rlUntil : 0,
      rateLimitCount: s.rateLimitCount || 0,
      lastLatencyMs: s.lastLatencyMs || 0,
      lastSuccessAt: s.lastSuccessAt || 0,
      lastError: s.lastError || '',
      lastErrorAt: s.lastErrorAt || 0,
      lastProvider: s.lastProvider || s.backend?.provider || '',
      lastModelUsed: s.lastModelUsed || '',
      lastFallback: Boolean(s.lastFallback),
      fallbackActive: Boolean(s._fallbackActive),
      fallbackCount: s.fallbackCount || 0,
      lastFallbackInfo: s._lastFallback || null,
      // 本群「模型最近看到过的消息 id」游标（清空记忆会先推进到最新，旧记录不再回灌）
      lastSeenMessageId: this.getMessageCursor?.(s.id) ?? 0,
      tokens: { ...tokens },
      lastTokens: s.lastTokens || null,
    };
  }

  /** 角色变了（role_updated 事件）→ 刷新并记日志 */
  async onRoleUpdated(conversationId) {
    const before = this._roles.get(String(conversationId)) || 'unknown';
    const after = await this.refreshSessionRole(conversationId, { force: true });
    if (before !== after) this.log.info(`群 ${conversationId} 机器人角色 ${before} → ${after}`);
    else this.log.info(`群 ${conversationId} 角色未变（${after}）`);
  }

  /**
   * 清空某群的 GLM 记忆（控制台/重置用）：丢弃后端会话、重新新建；
   * 未处理的 pending 保留，角色缓存保留。
   * 关键：推进本群「模型最近看到过的消息 id」游标到当前最新消息——不然下条消息触发
   * _ensureInitialized 时会把最近 50 条旧记录重新灌进 <群聊记录>，看起来像"没清掉"。
   * 游标按群隔离（不同群的 id 全局递增但互不影响）；只增不减。
   */
  async resetSessionMemory(conversationId) {
    const cid = String(conversationId);
    // 取当前最新消息 id：优先问上游，拿不到就用已知的最大 id（lastIds / 现有游标）
    let latestId = 0;
    try {
      const msgs = await this.driver?.getMessages?.(cid, 1);
      const last = Array.isArray(msgs) ? msgs[msgs.length - 1] : null;
      latestId = Number(last?.id) || 0;
    } catch { /* 接口不可用就用本地已见过的最大 id */ }
    const knownMax = Math.max(
      latestId,
      Number(this.state?.lastIds?.[cid]) || 0,
      this.getMessageCursor(cid),
    );
    if (knownMax > 0) this.setMessageCursor(cid, knownMax);
    const old = this.sessions.get(cid);
    const pending = old?.pending ? [...old.pending] : [];
    const paused = old?.paused || false;
    try { old?.dispose?.(); } catch { /* 忽略 */ }
    if (this.state.sessions) delete this.state.sessions[cid];
    this.sessions.delete(cid);
    await this.saveState();
    const fresh = this.getSession(cid);
    fresh.pending = pending;
    fresh.paused = paused;
    fresh.greeted = true; // 重置记忆不等于重新入群打招呼
    try { await fresh._ensureInitialized(); } catch {}
    this.log.info(`已清空群 ${cid} 的会话记忆（游标推进到 #${this.getMessageCursor(cid)}，旧记录不会再补回来）`);
    return fresh;
  }

  /** 每群「模型最近看到过的消息 id」游标（按数字比较；KukeChat 消息 id 全局单调递增） */
  getMessageCursor(conversationId) {
    const n = Number(this.state?.messageCursors?.[String(conversationId)]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /** 推进某群的已读游标（只增不减）；返回生效后的游标 */
  setMessageCursor(conversationId, messageId) {
    const cid = String(conversationId);
    const n = Number(messageId);
    if (!Number.isFinite(n) || n <= 0) return this.getMessageCursor(cid);
    if (!this.state.messageCursors || typeof this.state.messageCursors !== 'object') this.state.messageCursors = {};
    const cur = this.getMessageCursor(cid);
    if (n > cur) this.state.messageCursors[cid] = Math.floor(n);
    return this.getMessageCursor(cid);
  }

  /** 给某个后端挑它的模型 id：AMD/千问/元宝用 backend.model，GLM 网页用 backend.config.model */
  _backendModel(b) {
    const prov = b?.provider || 'chatglm';
    return (prov === 'amd' || prov === 'qianwen-web' || prov === 'yuanbao-web')
      ? String(b?.model || '')
      : String(b?.config?.model || '');
  }

  /** 某群某「平台|模型」槽位里保存的续接上下文（会话 id / 无状态后端的 dialog） */
  _slotInfo(saved, ps, platformKey, provider, samePlatform, legacyOk) {
    const slot = ps[platformKey] || null;
    const info = {
      resumeId: '', resumeQianwenSessionId: '', resumeQianwenParentReqId: '',
      resumeYuanbaoConversationId: '', resumeDialog: [],
    };
    if (provider === 'amd') {
      // AMD 无状态 API：对话历史按「amd|模型」槽位落盘，恢复时整份带回来（dialog 40 条以内）
      info.resumeDialog = Array.isArray(slot?.dialog) ? slot.dialog : [];
    } else if (provider === 'chatglm') {
      info.resumeId = slot?.conversationId || ((samePlatform || legacyOk) ? (saved.glmConversationId || '') : '');
    } else if (provider === 'yuanbao-web') {
      info.resumeYuanbaoConversationId = slot?.conversationId || ((samePlatform || legacyOk) ? (saved.yuanbaoConversationId || '') : '');
    } else {
      info.resumeQianwenSessionId = slot?.sessionId || ((samePlatform || legacyOk) ? (saved.qianwenSessionId || '') : '');
      info.resumeQianwenParentReqId = slot?.parentReqId || ((samePlatform || legacyOk) ? (saved.qianwenParentReqId || '') : '');
      if (!info.resumeQianwenSessionId) info.resumeQianwenParentReqId = '';
    }
    return info;
  }

  /**
   * 切模型前把旧会话的上下文/待处理消息收好（同步，不依赖 await saveState）：
   * - 旧后端当前的对话记录写回 state.sessions[cid].platformSessions[旧平台|旧模型]；
   * - 未处理消息 / 连发链路 / 节流状态 / 引用缓存放进 _switchCarry，由新建的 Session 接走；
   * - 清掉旧会话的定时器，防止残留定时器在旧后端上继续跑。
   */
  _captureSessionForSwitch(cid, old) {
    if (!old) return;
    const b = old.backend || {};
    const prov = b.provider || 'chatglm';
    const model = this._backendModel(b);
    const key = `${prov}|${model}`;
    if (this.state.sessions && typeof this.state.sessions === 'object') {
      const saved = this.state.sessions[cid] || (this.state.sessions[cid] = {});
      const prev = (saved.platformSessions && typeof saved.platformSessions === 'object') ? saved.platformSessions : {};
      const now = new Date().toISOString();
      if (prov === 'amd') {
        const dialog = typeof b.exportDialog === 'function' ? b.exportDialog() : [];
        prev[key] = { provider: prov, model, dialog: Array.isArray(dialog) ? dialog.slice(-40) : [], updatedAt: now };
      } else if (prov === 'qianwen-web') {
        prev[key] = { sessionId: b.conversationId || '', parentReqId: b.parentId || '', updatedAt: now };
      } else {
        prev[key] = { conversationId: b.conversationId || '', updatedAt: now };
      }
      saved.platformSessions = prev;
    }
    if (!this._switchCarry) this._switchCarry = new Map();
    const prevCarry = this._switchCarry.get(cid);
    const pending = [...(prevCarry?.pending || []), ...(Array.isArray(old.pending) ? old.pending.splice(0) : [])];
    this._switchCarry.set(cid, {
      pending,
      chain: old.chain,
      replyTo: old.replyTo,
      lastSentIds: old.lastSentIds,
      sentTextById: old._sentTextById,
      msgCache: old._msgCache,
      throttle: old._throttle,
    });
    try { old.dispose?.(); } catch { /* 忽略 */ }
  }

  /** 每个群一个独立 Session；重启后按「平台|模型」各自的会话槽续接（来回切换不丢会话） */
  getSession(conversationId) {
    const cid = String(conversationId);
    const eff = this.resolveGroupConfig(cid);
    const provider = eff.provider;
    const platformKey = `${provider}|${eff.model}`;
    const existing = this.sessions.get(cid);
    if (existing) {
      const eb = existing.backend || {};
      const existKey = `${eb.provider || 'chatglm'}|${this._backendModel(eb)}`;
      if (existKey === platformKey) {
        this.log.debug(`复用已加载的群会话 ${cid}`);
        return existing;
      }
      if (existing.processing) {
        this.log.debug(`群 ${cid} 正在处理中，设置变更（${existKey} → ${platformKey}）等本轮结束再生效`);
        return existing;
      }
      this._captureSessionForSwitch(cid, existing);
      this.sessions.delete(cid);
      this.log.info(`群 ${cid} 模型设置变更（${existKey} → ${platformKey}），下条消息切换会话`);
    }
    const saved = this.state?.sessions?.[cid] || {};
    const savedProvider = normalizeProviderId(saved.aiProvider, { fallback: '' });
    const savedModel = String(saved.aiModel || '').trim();
    const lastModel = savedModel
      || (savedProvider === 'qianwen-web' ? 'tongyi-qwen38-flash-model'
        : savedProvider === 'yuanbao-web' ? (this.config.yuanbaoChatModelId || 'deep_seek')
          : savedProvider === 'amd' ? (this.config.model || AMD_DEFAULT_MODEL)
            : savedProvider === 'chatglm' ? (this.config.chatglmModel || 'glm-5.4') : '');
    const lastKey = savedProvider ? `${savedProvider}|${lastModel}` : '';
    const samePlatform = lastKey === platformKey;
    const ps = (saved.platformSessions && typeof saved.platformSessions === 'object') ? saved.platformSessions : {};
    const slot = ps[platformKey] || null;
    // 旧版 state 没有 platformSessions/aiModel：qianwen 老记录默认就是 3.8，GLM 老记录无模型信息
    const legacyOk = !saved.aiModel && (
      (provider === 'qianwen-web' && savedProvider === 'qianwen-web' && eff.model === 'tongyi-qwen38-flash-model')
      || (provider === 'chatglm' && savedProvider === 'chatglm')
      || (!saved.aiProvider && provider === 'chatglm')
    );
    const info = this._slotInfo(saved, ps, platformKey, provider, samePlatform, legacyOk);
    const {
      resumeId, resumeQianwenSessionId, resumeQianwenParentReqId,
      resumeYuanbaoConversationId, resumeDialog,
    } = info;
    const hasResume = Boolean(resumeId || resumeQianwenSessionId || resumeYuanbaoConversationId || resumeDialog.length);
    const platformChanged = Boolean(lastKey && lastKey !== platformKey);
    // 切模型（含切到还没用过的新模型槽位）也要补最近群聊：新模型第一轮不能对刚才聊的内容失忆
    const rejoinHistory = Boolean(platformChanged);
    const promptChanged = Boolean(hasResume && saved.promptHash && saved.promptHash !== this.promptHash);
    const modelLabelOf = (prov, model) => (prov === 'yuanbao-web' ? 'DeepSeek思考'
      : prov === 'qianwen-web' ? qianwenModelLabel(model) : model);
    const provLabel = providerLabel(provider);
    const modelLabel = modelLabelOf(provider, eff.model);
    let fromLabel = '';
    if (lastKey) {
      const cut = lastKey.indexOf('|');
      const lp = lastKey.slice(0, cut);
      const lm = lastKey.slice(cut + 1);
      fromLabel = `${providerLabel(lp)} ${modelLabelOf(lp, lm)}`;
    }
    this.log.info(
      `群 ${cid} ⇄ ${provLabel} ${hasResume ? (shortId(resumeId || resumeQianwenSessionId || resumeYuanbaoConversationId) || `对话 ${resumeDialog.length} 条`) : '（新建）'}`
      + ` · 模型 ${modelLabel} · 思考 ${eff.thinking}`
      + (platformChanged ? ` · 切换（${fromLabel} → ${provLabel} ${modelLabel}）` : '')
      + (rejoinHistory ? '，续接对应会话并补记最近群聊' : promptChanged ? ' · 提示词已更新，下轮补发设定' : '')
      + (!hasResume && !platformChanged ? ' · 首轮会注入完整设定' : ''),
    );
    // 传副本：避免后端降级时改到全局配置
    const backend = createBackend(
      {
        ...this.config,
        mainProvider: provider,
        thinking: eff.thinking,
        // GLM 网页通道用 chatglmModel/eff.model；AMD 用 amdModel；不要把 AMD 的全局模型误传给 chatglm
        model: provider === 'chatglm' ? eff.model : (this.config.chatglmModel || 'glm-5.4'),
        amdModel: provider === 'amd' ? eff.model : normalizeAmdModel(this.config.model),
        qianwenModel: provider === 'qianwen-web' ? eff.model : (this.config.qianwenModel || 'tongyi-qwen38-flash-model'),
        resumeConversationId: resumeId,
        resumeQianwenSessionId,
        resumeQianwenParentReqId,
        resumeYuanbaoConversationId,
        resumeDialog,
        rejoinHistory,
        switchFrom: platformChanged ? lastKey : '',
        promptChanged,
        qianwenClient: this.qianwenClient,
        yuanbaoClient: this.yuanbaoClient,
        amdLimiter: this.amdLimiter,
      },
      (...a) => this.log.info(`群 ${cid}`, ...a),
    );
    if (this.client) backend.setClient(this.client);
    backend.setRole?.(this._roles.get(cid) || 'unknown');
    const s = new Session(cid, backend, this);
    this.sessions.set(cid, s);
    const carry = this._switchCarry?.get(cid);
    if (carry) {
      this._switchCarry.delete(cid);
      s.pending = Array.isArray(carry.pending) ? carry.pending : [];
      if (carry.chain) s.chain = carry.chain;
      if (carry.replyTo) s.replyTo = carry.replyTo;
      if (Array.isArray(carry.lastSentIds)) s.lastSentIds = carry.lastSentIds;
      if (carry.sentTextById) s._sentTextById = carry.sentTextById;
      if (carry.msgCache instanceof Map) {
        for (const [k, v] of carry.msgCache) s._msgCache.set(k, v);
        while (s._msgCache.size > (s._msgCacheLimit || 200)) s._msgCache.delete(s._msgCache.keys().next().value);
      }
      if (carry.throttle) s._throttle = carry.throttle;
      if (s.pending.length) setTimeout(() => { s.processPending().catch(() => {}); }, 0).unref?.();
    }
    return s;
  }

  /** 缓存：conversationId -> 是否群聊（title 非空）。个人会话不建 GLM 会话 */
  async _isGroupChat(conversationId) {
    if (this._groupCache === undefined) this._groupCache = new Map();
    if (this._groupCache.has(conversationId)) return this._groupCache.get(conversationId);
    // 已有群资料（真实群名）：直接判定为群聊，不必再打接口
    if (this.groups?.get?.(conversationId)?.title) {
      this._groupCache.set(conversationId, true);
      return true;
    }
    // 会话被标记不可用（机器人不在群/群已删除/被禁用）：不能把"查不到"缓存成"私聊"，
    // 否则机器人重新进群后会被当成个人会话只发宣传、永远不回复
    if (this.driver?.isConversationUnavailable?.(conversationId)) return false;
    let title = '';
    try { title = await this.driver?.getGroupTitle?.(conversationId) ?? ''; } catch {}
    const isGroup = Boolean(title);
    if (!isGroup && this.driver?.isConversationUnavailable?.(conversationId)) return false;
    this._groupCache.set(conversationId, isGroup);
    return isGroup;
  }

  /** 查一个用户的显示名（失败就退回 用户+id） */
  async _displayNameOf(userId, fallback = '') {
    if (userId == null) return fallback || '有人';
    try {
      const got = await this.driver?.getUser?.(userId);
      const u = got?.user || got || {};
      return u.nickname || u.display_name || u.name || u.username || fallback || `用户${userId}`;
    } catch { return fallback || `用户${userId}`; }
  }

  /**
   * 把「不影响主流程的背景信息」（群友点赞/回应、撤回、成员变动等）写成静默提示塞进该群 pending：
   * 不单独触发模型请求，跟着下一次真正的回复一起给模型看；会话不存在或群已禁用时直接忽略。
   */
  async _pushSilentNotice(conversationId, content, { idPrefix = 'notice' } = {}) {
    const cid = String(conversationId);
    const s = this.sessions.get(cid);
    if (!s) return false;
    if (this.getGroupSettings(cid).enabled === false) return false;
    const text = String(content || '').trim();
    if (!text) return false;
    await s.enqueue({
      id: `${idPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      conversation_id: cid,
      sender_display_name: '系统',
      content: `<系统事件>${text}（这是程序同步给你的背景信息，不是群友新发的聊天消息；不用专门为它单独发言，留着当上下文，合适时可以顺口回应一句，别提"系统事件"。）</系统事件>`,
      metadata: {},
      _systemEvent: true,
      _silentNotice: true,
    });
    return true;
  }

  /**
   * 表情回应变化（message.reaction.updated）：算出「谁给哪条消息新增/取消了什么表情」，
   * 尤其标出是不是给机器人自己发的消息点的；快照存 Session 内，按群隔离。
   */
  async _handleReactionEvent(conversationId, event = {}) {
    const cid = String(conversationId);
    if (this.getGroupSettings(cid).enabled === false) return;
    // 会话不在内存（刚重启/还没人说话）也按已保存的会话配置建一个，别漏掉群友的点赞；
    // 只会在本群 pending 里攒静默提示，不会单独触发请求。
    const session = this.sessions.get(cid) || this.getSession(cid);
    const mid = event.message_id ?? event.id ?? null;
    const list = Array.isArray(event.reactions) ? event.reactions : [];
    if (!session._reactionSnapshots) session._reactionSnapshots = new Map();
    const prev = session._reactionSnapshots.get(mid) || new Map();
    const cur = new Map();
    for (const r of list) {
      const emoji = String(r?.emoji ?? '');
      if (!emoji) continue;
      const users = Array.isArray(r?.users) ? r.users : [];
      const ids = users.map((u) => u?.id ?? u?.user_id).filter((v) => v != null).map((v) => Number(v));
      const names = users.map((u) => u?.nickname || u?.display_name || u?.name || u?.username || (u?.id != null ? `用户${u.id}` : '')).filter(Boolean);
      cur.set(emoji, { count: Number(r?.count) || ids.length || 0, ids, names });
    }
    session._reactionSnapshots.set(mid, cur);
    // 只保留最近 80 条消息的回应快照，避免内存膨胀
    while (session._reactionSnapshots.size > 80) {
      session._reactionSnapshots.delete(session._reactionSnapshots.keys().next().value);
    }
    const added = [];
    const removed = [];
    for (const [emoji, info] of cur) {
      const old = prev.get(emoji);
      if (!old) { added.push({ emoji, names: info.names, count: info.count }); continue; }
      const oldIds = new Set(old.ids);
      const freshIds = info.ids.filter((id) => !oldIds.has(id));
      if (freshIds.length) {
        const names = freshIds.map((id) => info.names[info.ids.indexOf(id)] || `用户${id}`);
        added.push({ emoji, names, count: info.count });
      }
    }
    for (const [emoji, old] of prev) {
      const info = cur.get(emoji);
      if (!info) { removed.push({ emoji, names: old.names }); continue; }
      const nowIds = new Set(info.ids);
      const goneIds = old.ids.filter((id) => !nowIds.has(id));
      if (goneIds.length) removed.push({ emoji, names: goneIds.map((id) => old.names[old.ids.indexOf(id)] || `用户${id}`) });
    }
    if (!added.length && !removed.length) { this.log.debug(`表情回应事件 #${mid} 无新增/取消，跳过`); return; }
    const mineText = session._sentTextById?.get?.(String(mid)) || '';
    const isMine = Boolean(mineText) || (session.lastSentIds || []).some((x) => String(x) === String(mid));
    const who = isMine ? `给「我」发的消息 #${mid}${mineText ? `（${mineText}）` : ''}` : `给消息 #${mid}`;
    const parts = [];
    for (const a of added) parts.push(`${a.names.join('、') || '有人'}${who}点了 ${a.emoji}（现在 ${a.count} 个）`);
    for (const r of removed) parts.push(`${r.names.join('、') || '有人'}取消了对消息 #${mid} 的 ${r.emoji} 回应`);
    this.log.info(`表情回应变化 #${mid}：${parts.join('；')}`);
    // 群友的回应跨群时互不影响：提示只进本群会话；bot 自己的消息文本也只在本群会话里查
    void cid;
    await this._pushSilentNotice(cid, `${parts.join('；')}。`, { idPrefix: 'reaction' });
  }

  /** 群成员变动（退群/被移出/禁言/角色变化）→ 写成静默提示给本群模型 */
  async _noteMemberEvent(conversationId, eventType, event = {}) {
    const cid = String(conversationId);
    if (!this.sessions.has(cid)) return;
    const uid = event.user_id ?? event.member?.user_id ?? event.member?.id ?? event.member_id;
    if (uid == null) return;
    if (this.driver?.botUserId != null && Number(uid) === Number(this.driver.botUserId)) return;
    const name = event.nickname || event.user?.nickname || await this._displayNameOf(uid);
    let text = '';
    if (eventType === 'group.member.left') text = `群友「${name}」（用户ID ${uid}）自己退出了本群`;
    else if (eventType === 'group.member.removed') text = `群友「${name}」（用户ID ${uid}）被移出了本群`;
    else if (eventType === 'group.member.mute_updated') {
      const until = Date.parse(String(event.muted_until || ''));
      const mins = Number.isFinite(until) ? Math.max(1, Math.ceil((until - Date.now()) / 60000)) : 0;
      text = event.muted
        ? `群友「${name}」（用户ID ${uid}）被禁言${mins ? `（约 ${mins} 分钟）` : ''}`
        : `群友「${name}」（用户ID ${uid}）的禁言被解除`;
    } else if (eventType === 'group.member.role_updated') {
      const role = String(event.role || '').toLowerCase();
      const roleText = role === 'admin' ? '管理员' : role === 'owner' ? '群主' : '普通成员';
      text = `群友「${name}」（用户ID ${uid}）的群角色变成了${roleText}`;
    }
    if (text) await this._pushSilentNotice(cid, `${text}。`, { idPrefix: 'member' });
  }

  /** 对应 Scratch: kukechat.whenBotEvent -> 处理事件 */
  async handleEvent(eventType, rawJson) {
    const event = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    // Kuke 不同事件把会话 id 放在不同位置：conversation_id / conversation.id / chat_id
    const conversationId = String(
      event.conversation_id ?? event.conversationId ?? event.conversation?.id
      ?? event.chat_id ?? event.data?.conversation_id ?? '',
    );
    if (!conversationId) {
      this.log.warn(`事件 ${eventType} 没有会话 id，已跳过（payload: ${preview(JSON.stringify(event), 240)}）`);
      return;
    }

    // 防重复投递：WS 双连接或服务端重推会让同一 message.created 到达两次
    // （真实事故：同一条真人消息被计成 2 条提交给模型，回复里还把同句话复述两遍）
    if (eventType === 'message.created' && event.id != null) {
      const key = `${conversationId}:${event.id}`;
      const now = Date.now();
      if (!this._recentEventIds) this._recentEventIds = new Map();
      for (const [k, ts] of this._recentEventIds) if (now - ts > 60000) this._recentEventIds.delete(k);
      if (this._recentEventIds.has(key)) {
        this.log.warn(`事件 message.created #${event.id} 60 秒内重复投递，已忽略`);
        return;
      }
      this._recentEventIds.set(key, now);
    }

    this.log.group(`事件 ${eventType} · 会话 ${conversationId}`);

    // 自己发的消息被回推时忽略（避免自问自答）
    if (event.sender_id != null && this.driver?.botUserId != null
      && Number(event.sender_id) === Number(this.driver.botUserId)) {
      this.log.debug('忽略机器人自己的消息');
      this.log.groupEnd();
      return;
    }

    // 会话可用性：
    //  - 机器人被移出/卸载/停用/群被删（REMOVE_EVENTS）→ 立即标记不可用（保留历史让控制台能看到原因与次数），只停访问
    //  - 普通群成员被移出（group.member.removed）→ 只有被移出的是机器人自己才算
    //  - 其它来自该会话的 WS 事件 → 证明机器人此刻在群里，清掉历史不可用标记（可能之前是误判或已重新拉回）
    if (HARD_DELETE_EVENTS.has(eventType)) {
      try { this.driver?.markConversationRemoved?.(conversationId, eventType); } catch { /* 忽略 */ }
      await this.purgeConversationData(conversationId, `群删除事件 ${eventType}`).catch(() => {});
      this.log.groupEnd();
      return;
    }
    if (BOT_REMOVED_EVENTS.has(eventType)) {
      try { this.driver?.markConversationRemoved?.(conversationId, eventType); } catch { /* 忽略 */ }
      await this.purgeConversationData(conversationId, `移除事件 ${eventType}`).catch(() => {});
      this.log.groupEnd();
      return;
    }
    if (BOT_DISABLED_EVENTS.has(eventType)) {
      this.driver?.markConversationRemoved?.(conversationId, eventType);
      const sess = this.sessions.get(conversationId);
      if (sess) {
        sess.pending = [];
        this.sessions.delete(conversationId);
      }
      this._groupCache?.delete(conversationId);
      const h = this.driver?.getConversationHealth?.(conversationId);
      this.log.info(`机器人被停用会话 ${conversationId}（${eventType}）：保留历史并标记不可用（累计 ${h?.totalFailures ?? 1} 次）`);
      this.log.groupEnd();
      return;
    }
    if (eventType === 'group.member.removed') {
      const uid = event.user_id ?? event.member_id ?? event.removed_user_id ?? event.user?.id;
      const meId = this.driver?.botUserId;
      const isBot = uid != null && meId != null && Number(uid) === Number(meId);
      if (isBot) {
        // 机器人自己被移出群：不是禁用，按要求彻底清除本地数据
        await this.purgeConversationData(conversationId, `机器人被移出群 ${eventType}`).catch(() => {});
      } else {
        this.log.info(`群成员被移出 群${conversationId} · 用户 #${uid ?? '?'}（机器人未受影响）`);
        // 静默提示给本群模型：谁被移出了（不单独触发请求，下次回复时一起带上）
        await this._noteMemberEvent(conversationId, 'group.member.removed', event).catch(() => {});
      }
      this.log.groupEnd();
      return;
    }
    if (this.driver?.isConversationUnavailable?.(conversationId)) {
      this.driver?.markConversationActive?.(conversationId, eventType);
      this._groupCache?.delete(conversationId);
    }

    // 消息被撤回：自己刚发的被撤了就别接着自我续发了（否则对着空气连发）
    if (eventType === 'message.recalled' || eventType === 'message.deleted') {
      const session = this.sessions.get(conversationId);
      const actorId = event.recalled_by_id ?? event.sender_id ?? event.actor_id ?? null;
      const byBot = actorId != null && this.driver?.botUserId != null
        && Number(actorId) === Number(this.driver.botUserId);
      this.log.info(`消息被撤回${byBot ? '（自己发的，停止续发）' : ''}`);
      if (session && byBot) {
        session.pending = session.pending.filter((m) => !m._echo);
        session.chain = { count: 0, startedAt: 0, recent: [] };
      }
      // 别人撤回的消息也给模型一条静默提示（不单独触发请求）
      if (session && !byBot) {
        const mid = event.message_id ?? event.id ?? '';
        let who = '';
        if (actorId != null) who = await this._displayNameOf(actorId).catch(() => '');
        const text = who
          ? `「${who}」撤回了消息${mid !== '' ? ` #${mid}` : ''}`
          : `有一条消息${mid !== '' ? ` #${mid}` : ''}被撤回了`;
        await this._pushSilentNotice(conversationId, `${text}。`, { idPrefix: 'recall' }).catch(() => {});
      }
      this.log.groupEnd();
      return;
    }

    // 个人会话（私聊/未启用机器人的会话）：只发宣传信息，不创建 GLM 会话
    const isGroup = await this._isGroupChat(conversationId);
    if (!isGroup) {
      if (INSTALL_EVENTS.has(eventType) || eventType === 'message.created') {
        await this._sendWelcome(conversationId);
      }
      this.log.info('判定为个人会话（无群标题）：只发宣传，不建 GLM 会话');
      this.log.groupEnd();
      return;
    }

    // 控制台里关闭了本群模型：所有 AI 响应（含入群招呼/进群/按钮/系统事件）直接跳过
    if (this.getGroupSettings(conversationId).enabled === false) {
      this.log.debug(`群 ${conversationId} 已禁用模型，跳过事件 ${eventType}`);
      this.log.groupEnd();
      return;
    }

    // 群聊：安装/被邀请入群事件 → 主动打招呼；消息事件 → 交给 GLM
    if (INSTALL_EVENTS.has(eventType)) {
      await this._greetGroup(conversationId, event.conversation?.title || event.title || event.group_name || '');
      this.log.groupEnd();
      return;
    }
    // 群友进群：服务端推 group.member.joined——把查到的资料（昵称/用户名/等级/头衔/CCW 号/简介）一起交给模型
    if (eventType === 'group.member.joined') {
      const uid = event.user_id ?? event.user?.id ?? event.member?.user_id ?? event.member?.id;
      let who = '新群友';
      const bits = [];
      let profile = null;
      try {
        if (uid != null) profile = await this.driver?.getUser?.(uid);
      } catch { /* 查不到就只给 id */ }
      const userObj = profile?.user || profile || {};
      const evUser = event.user || event.member?.user || event.member || {};
      const merged = { ...evUser, ...userObj };
      who = merged.nickname || merged.display_name || merged.name || event.nickname || event.sender_display_name || `用户${uid ?? '?'}`;
      if (uid != null) bits.push(`用户ID：${uid}`);
      if (merged.username) bits.push(`用户名：@${merged.username}`);
      if (merged.account_level != null) bits.push(`账号等级：Lv.${merged.account_level}`);
      if (merged.profile_title) bits.push(`头衔：${merged.profile_title}`);
      if (merged.profile_status || merged.presence_text) bits.push(`状态：${merged.presence_text || merged.profile_status}`);
      if (merged.bio) bits.push(`简介：${String(merged.bio).replace(/\s+/g, ' ').slice(0, 100)}`);
      if (merged.profile_tagline) bits.push(`签名：${String(merged.profile_tagline).slice(0, 60)}`);
      if (merged.profile_location) bits.push(`位置：${merged.profile_location}`);
      if (merged.profile_interests) bits.push(`兴趣：${String(merged.profile_interests).slice(0, 60)}`);
      const oid = merged.ccw_student_oid;
      if (oid || merged.ccw_name) {
        const ccw = [];
        if (merged.ccw_name) ccw.push(`昵称 ${merged.ccw_name}`);
        if (oid) ccw.push(`CCW号 ${oid}`);
        if (merged.ccw_follower_count != null) ccw.push(`粉丝 ${merged.ccw_follower_count}`);
        if (merged.ccw_creation_count != null) ccw.push(`作品 ${merged.ccw_creation_count}`);
        if (merged.ccw_like_count != null) ccw.push(`获赞 ${merged.ccw_like_count}`);
        bits.push(`CCW：${ccw.join('，')}`);
      }
      if (merged.is_bot) bits.push('是机器人账号');
      if (merged.birthday && merged.is_birthday_today) bits.push(`今天生日（${merged.birthday}）`);
      const extra = bits.length ? `（${bits.join('；')}）` : '';
      const joinedAt = event.joined_at || event.created_at || '';
      const session = this.getSession(conversationId);
      // 放进 _systemEvent：走 <系统事件> 包装（不再被当成"真人点名找它"，也不会在封锁/沉默判断里算作真人消息）
      await session.enqueue({
        id: `joined-${uid ?? Date.now()}-${Date.now()}`,
        conversation_id: conversationId,
        sender_display_name: who,
        sender_id: uid ?? null,
        content: `<系统事件>新成员进群：${who}${extra}${joinedAt ? `，进群时间 ${String(joinedAt).slice(0, 19).replace('T', ' ')}` : ''}。`
          + '这是新加入本群的群友，可以像真人一样自然地打个招呼（一句话就够，提到对方名字更亲切），也可以选择不说（输出 【SILENCE】）。'
          + '不知道说什么可参考对方的资料/简介/CCW；需要更多信息可用 :[>user对方ID 或 :[>ccw对方ID 查。别提"系统事件"。</系统事件>',
        metadata: {},
        _systemEvent: true,
        _interaction: true,
      });
      this.log.info(`群友进群 ${who}(#${uid ?? '?'})${merged.username ? ` @${merged.username}` : ''}${merged.bio ? ` · ${preview(merged.bio, 30)}` : ''}，已交给模型决定是否打招呼`);
      this.log.groupEnd();
      return;
    }
    // 角色变动：刷新机器人自身角色（影响管理员工具门禁与每轮状态提示）；
    // 别人角色变化另记一条静默提示给模型（不单独触发请求）
    if (eventType === 'group.member.role_updated') {
      this.log.info(`群事件 ${eventType} · ${preview(JSON.stringify(event), 140)}`);
      try { await this.onRoleUpdated(conversationId); } catch {}
      await this._noteMemberEvent(conversationId, eventType, event).catch(() => {});
      this.log.groupEnd();
      return;
    }
    // 表情回应（点赞等）：算清楚谁给哪条消息点了/取消了什么表情，写成静默提示跟着下一轮回复给模型
    // （不单独触发请求，避免每次点赞都烧一次调用）；禁言/退群同理。
    if (eventType === 'message.reaction.updated') {
      this.log.info(`群事件 ${eventType} · ${preview(JSON.stringify(event), 140)}`);
      try { await this._handleReactionEvent(conversationId, event); } catch (e) { this.log.warn(`表情回应处理失败: ${e.message}`); }
      this.log.groupEnd();
      return;
    }
    if (eventType === 'group.member.mute_updated' || eventType === 'group.member.left') {
      this.log.info(`群事件 ${eventType} · ${preview(JSON.stringify(event), 140)}`);
      await this._noteMemberEvent(conversationId, eventType, event).catch(() => {});
      this.log.groupEnd();
      return;
    }

    // 戳一戳 / 拍一拍等：不是群友发言，不能拼成"某某：某某戳了戳你"（会被模型当成对方说的话）
    const sysEvent = detectSystemEvent(eventType, event, this.config.name, this.driver?.botUserId);
    if (sysEvent) {
      const session = this.getSession(conversationId);
      await session.enqueue({
        id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        conversation_id: conversationId,
        sender_display_name: '系统',
        content: sysEvent.content,
        metadata: {},
        _systemEvent: true,
        _interaction: true,
      });
      this.log.info(`系统事件 ${sysEvent.kind}：${preview(sysEvent.content, 100)}`);
      this.log.groupEnd();
      return;
    }

    // 按钮交互：群友点了机器人消息里的按钮/链接，把"谁点了什么"当作系统事件交给模型
    if (eventType === 'message.interaction') {
      const session = this.getSession(conversationId);
      const label = String(event.label || event.action_id || event.component_id || '?').slice(0, 80);
      const iuid = event.user_id ?? event.user?.id ?? null;
      let iwho = String(event.user_name || event.user?.nickname || `用户${iuid ?? '?'}`);
      let ibits = '';
      if (iuid != null) {
        try {
          const got = await this.driver?.getUser?.(iuid);
          const u = got?.user || got || {};
          if (u.nickname) iwho = u.nickname;
          const bits = [`用户ID：${iuid}`];
          if (u.username) bits.push(`用户名：@${u.username}`);
          if (u.account_level != null) bits.push(`账号等级：Lv.${u.account_level}`);
          if (u.profile_title) bits.push(`头衔：${u.profile_title}`);
          ibits = `（${bits.join('；')}）`;
        } catch { /* 查不到就只给昵称 */ }
      }
      const verb = event.action === 'input' ? '通过按钮填写了' : '点击了';
      const value = event.value ? `，按钮携带的值是「${String(event.value).slice(0, 120)}」` : '';
      await session.enqueue({
        id: `interaction-${event.message_id ?? Date.now()}-${Date.now()}`,
        conversation_id: conversationId,
        sender_display_name: iwho,
        sender_id: iuid,
        content: `<系统事件>${iwho}${ibits} ${verb}你发的按钮「${label}」${value}。自然地回应这件事，别提"系统事件"三个字。</系统事件>`,
        metadata: {},
        _systemEvent: true,
        _interaction: true,
      });
      this.log.groupEnd();
      return;
    }

    if (eventType !== 'message.created') {
      // 未知事件别静默丢掉：邀请入群/成员变动这类事件最容易在这里被吞，
      // 打出来既方便排查，也不会误处理。
      this.log.info(`未处理的事件类型 ${eventType}（payload: ${preview(JSON.stringify(event), 200)}）`);
      this.log.groupEnd();
      return;
    }

    // 平台的"XX 添加了机器人"这类提示，交给 bot.installed 处理，不当聊天内容
    if (isSystemNotice(event.content)) {
      this.log.info('平台系统提示消息，跳过模型');
      this.log.groupEnd();
      return;
    }

    const session = this.getSession(conversationId);
    await session.enqueue(event);
    this.log.groupEnd();
  }

  /** 新入群：只把"发生了什么"告诉模型，要不要打招呼、怎么说，全交给系统提示词 */
  async _greetGroup(conversationId, titleHint = '') {
    // 优先用事件里带的群名（新群刚装时 API 可能还没更新），拿不到再查接口
    let title = String(titleHint || '');
    if (!title) {
      try { title = (await this.driver?.getGroupTitle?.(conversationId)) || ''; } catch {}
    }
    const session = this.getSession(conversationId);
    session.log.info(`机器人入群${title ? `「${title}」` : ''}，交给模型决定是否打招呼`);
    await session.greet(title);
  }

  /**
   * 私聊宣传：**整个会话生命周期只发一次**。
   * 以前的坑：安装时发一遍，用户再发一句又发一遍（重启后内存 Set 清空，还会再来）。
   * 现在内存 + state.welcomed 双重去重，文案也从 assets/宣传.txt 读，不再手写带 [机器人] 前缀的乱句。
   */
  async _sendWelcome(conversationId) {
    if (this._welcomed.has(conversationId)) {
      this.log.debug(`私聊 ${conversationId} 已发过宣传，跳过`);
      return;
    }
    this._welcomed.add(conversationId);
    this.state.welcomed = { ...(this.state.welcomed || {}), [conversationId]: new Date().toISOString() };
    try {
      // Gandi3 原版三段式节奏：
      // ① 开头 = 机器人市场分享卡片（metadata.share_card type=bot，普通 bot 消息就能带）
      // ② 中间 = 宣传文案（assets/宣传.txt）
      // ③ 最后 = 测试群邀请卡片
      let botCard = this.config.botCard;
      if (!botCard && typeof this.driver.botCard === 'function') {
        try { botCard = await this.driver.botCard(); } catch { botCard = null; }
      }
      if (botCard) {
        // 卡片单独一条：正文用 Gandi3 原版那句吆喝，卡片挂 metadata（客户端渲染成卡片）
        await this.driver.sendMessage(conversationId, '😶我是真人！！！😫救救我！💀非常强大的🤖群聊AI，👽持续调教中⚡', { metadata: { share_card: botCard } });
        await this.driver.sendMessage(conversationId, this.promo);
        this.log.info(`私聊 ${conversationId} 宣传已发（卡片 + 文案两条，仅此一次）`);
      } else {
        await this.driver.sendMessage(conversationId, this.promo);
        this.log.info(`私聊 ${conversationId} 宣传已发（仅此一次）`);
      }
      // 最后一条：测试群邀请卡片（Gandi3 原版行为，同样走 metadata）
      await this._sendTestGroupInvite(conversationId);
    } catch (e) {
      this.log.warn(`私聊宣传发送失败 ${conversationId}: ${e.message}`);
    }
    try { await this.saveState(); } catch {}
  }

  /**
   * 测试群邀请卡片（私聊宣传的收尾，对齐 Gandi3 原版）：
   * 发一条带 metadata.share_card(type=group) 的消息，invite_url 用配置里的固定邀请链接
   * （Gandi3 积木里就是一张预先建好的邀请写死的，不需要用户 JWT）。
   * 没配 testGroupCard / 发送失败都只记日志，不影响宣传主文案。
   */
  async _sendTestGroupInvite(conversationId) {
    const card = this.config.testGroupCard;
    if (!card || !card.invite_url) return;
    const text = `对了，我平时待在一个测试群里干活，想看我的真实表现就点这个进来：${card.invite_url}`;
    try {
      if (typeof this.driver.sendShareCard === 'function') {
        await this.driver.sendShareCard(conversationId, text, card);
      } else {
        await this.driver.sendMessage(conversationId, text);
      }
      this.log.info(`私聊 ${conversationId} 测试群邀请卡片已发（群 ${card.conversation_id}）`);
    } catch (e) {
      this.log.warn(`测试群邀请卡片发送失败（不影响宣传）: ${preview(String(e.message || e), 120)}`);
    }
  }

  /** 持久化：仅保存 lastIds / 会话元数据（不保存敏感提示词） */
  async _loadState() {
    try {
      const { readFile } = await import('node:fs/promises');
      const text = await readFile(this.config.stateFile, 'utf8');
      // 旧版 state 在这里统一迁移到 schemaVersion 2（zai|* / hy4|* 槽位与旧模型全部归一/丢弃）
      this.state = migrateState(JSON.parse(text));
    } catch { /* 首次运行无状态文件 */ }
    if (!this.state || typeof this.state !== 'object') this.state = {};
    this.state.schemaVersion = SCHEMA_VERSION;
    if (!this.state.sessions || typeof this.state.sessions !== 'object') this.state.sessions = {};
    if (!this.state.groupSettings || typeof this.state.groupSettings !== 'object') this.state.groupSettings = {};
    if (!this.state.messageCursors || typeof this.state.messageCursors !== 'object') this.state.messageCursors = {};
    if (!this.state.deletedConversations || typeof this.state.deletedConversations !== 'object') this.state.deletedConversations = {};
  }

  // ------------------------------------------------------------------ 每群模型设置
  /** 某群的控制台设置：{enabled, provider(auto|amd|chatglm|qianwen-web|yuanbao-web), model, thinking} */
  getGroupSettings(cid) {
    const raw = this.state?.groupSettings?.[String(cid)] || {};
    // 别名归一（glm→chatglm、hy4/zai→amd 等），未知值按 auto 处理
    const provider = normalizeProviderId(raw.provider, { allowAuto: true, fallback: 'auto' });
    return {
      enabled: raw.enabled !== false,
      provider,
      model: String(raw.model || '').trim().slice(0, 60),
      thinking: normalizeThinkingLevel(raw.thinking) || '',
      updatedAt: raw.updatedAt || '',
      ...(raw.paused === true ? { paused: true } : {}),
    };
  }

  /** 控制台接管/恢复某群：写进 groupSettings 落盘，重启和切换模型都不丢 */
  async setGroupPaused(cid, paused) {
    const id = String(cid);
    const session = this.getSession(id);
    session.paused = Boolean(paused);
    this.state.groupSettings = {
      ...(this.state.groupSettings || {}),
      [id]: { ...this.getGroupSettings(id), paused: Boolean(paused), updatedAt: new Date().toISOString() },
    };
    await this.saveState();
    return session;
  }

  /** 解析某群实际生效的提供方/模型/思考档位（未单独设置就跟随全局） */
  resolveGroupConfig(cid) {
    const gs = this.getGroupSettings(cid);
    let provider = gs.provider === 'auto' ? this.mainProvider : gs.provider;
    // 网页通道缺凭证时回退到可用通道；AMD 保持 amd（由控制台明确显示未配置 Key，不静默改走网页）
    if (provider === 'qianwen-web' && !this.qianwenReady) provider = this.chatglmReady ? 'chatglm' : 'amd';
    if (provider === 'yuanbao-web' && !this.yuanbaoReady) provider = this.chatglmReady ? 'chatglm' : 'amd';
    const model = provider === 'qianwen-web'
      ? (gs.model || this.config.qianwenModel || 'tongyi-qwen38-flash-model')
      : provider === 'yuanbao-web'
        ? (gs.model || this.config.yuanbaoChatModelId || 'deep_seek')
        : provider === 'amd'
          ? normalizeAmdModel(gs.model || this.config.model || AMD_DEFAULT_MODEL)
          : (gs.model || this.config.chatglmModel || 'glm-5.4');
    const savedThinking = normalizeThinkingLevel(this.state?.sessions?.[String(cid)]?.thinking) || '';
    const thinking = gs.thinking || savedThinking || normalizeThinkingLevel(this.config.thinking) || 'fast';
    return { ...gs, provider, model, thinking };
  }

  /** 控制台保存某群设置：即时落盘 + 应用到运行中的会话（换模型/提供方下一条消息新建会话） */
  async setGroupSettings(cid, patch = {}) {
    const id = String(cid);
    const cur = this.getGroupSettings(id);
    const next = { ...cur };
    if (patch.enabled !== undefined) {
      next.enabled = !(patch.enabled === false || /^(false|0|no|off)$/i.test(String(patch.enabled).trim()));
    }
    if (patch.provider !== undefined) {
      const pl = String(patch.provider ?? 'auto').trim().toLowerCase();
      if (pl === '' || pl === 'auto' || pl === 'inherit' || pl === 'default') next.provider = 'auto';
      else {
        const norm = normalizeProviderId(pl, { fallback: '' });
        if (!norm) throw new Error('provider 只能是 auto / amd / chatglm / qianwen-web / yuanbao-web');
        next.provider = norm;
      }
    }
    if (patch.model !== undefined) {
      const m = String(patch.model || '').trim();
      if (m.length > 60 || (m && !/^[A-Za-z0-9._-]+$/.test(m))) throw new Error('model 不合法');
      next.model = m;
    }
    if (patch.thinking !== undefined) {
      if (patch.thinking === '' || patch.thinking === null || patch.thinking === 'default') next.thinking = '';
      else {
        const lv = normalizeThinkingLevel(patch.thinking);
        if (!lv) throw new Error('thinking 只能是 fast / deep / max');
        next.thinking = lv;
      }
    }
    // 完全没变（控制台连点同一个选项/重复 PATCH）就不重复写盘、不重复触发切会话日志
    if (cur.enabled === next.enabled && (cur.provider || 'auto') === (next.provider || 'auto')
      && String(cur.model || '') === String(next.model || '') && String(cur.thinking || '') === String(next.thinking || '')) {
      return { ok: true, unchanged: true, settings: this.getGroupSettings(id), effective: this.resolveGroupConfig(id) };
    }
    next.updatedAt = new Date().toISOString();
    this.state.groupSettings = { ...(this.state.groupSettings || {}), [id]: next };
    const eff = this.resolveGroupConfig(id);
    const live = this.sessions.get(id);
    if (live) {
      if (eff.thinking && live.backend?.thinking !== eff.thinking) live.backend?.setThinking?.(eff.thinking);
      const liveProv = live.backend?.provider || 'chatglm';
      const liveModel = this._backendModel(live.backend || {});
      if ((liveProv !== eff.provider || liveModel !== eff.model) && !live.processing) {
        // 先把旧会话当前的 dialog / 会话 id 落盘，再摘掉内存会话——
        // 以前直接 delete，切模型前尚未保存的对话会丢；新模型也接不到刚才的上下文。
        // 还没处理的消息/连发链路/节流状态/旧会话上下文交给下一个会话，切模型不能丢群里刚发的话
        this._captureSessionForSwitch(id, live);
        try { await this.saveState(); } catch { /* 落盘失败不阻止切换 */ }
        this.sessions.delete(id);
        this.log.info(`群 ${id} 模型设置变更（${liveProv}|${liveModel} → ${eff.provider}|${eff.model}），下条消息将切换对应会话`);
      }
    }
    await this.saveState();
    return { ok: true, settings: this.getGroupSettings(id), effective: eff };
  }

  async saveState() {
    try {
      const { writeFile, mkdir } = await import('node:fs/promises');
      const { dirname } = await import('node:path');
      // 注意：要先继承已落盘的 sessions，再覆盖内存里的。
      // 否则"进程刚起、某个群还没建 Session，但私聊宣传先触发了一次 saveState"时，
      // 会把其它群已保存的 glmConversationId 全冲掉（重启就变成新会话）。
      const sessions = { ...(this.state.sessions || {}) };
      // 关键：用内存里最新的 state.sessions 条目覆盖磁盘旧值 —— 否则切换模型/清空记忆后
      // 磁盘上的旧 aiProvider/aiModel 会把这次切换又冲掉（同步/导出拿到旧值）。
      for (const [id, s] of this.sessions) {
        const disk = sessions[id] || {};
        const prev = { ...(this.state?.sessions?.[id] || {}), ...disk };
        const b = s.backend || {};
        const prov = b.provider || 'chatglm';
        const isQianwen = prov === 'qianwen-web';
        const isYuanbao = prov === 'yuanbao-web';
        const isAmd = prov === 'amd';
        const modelNow = this._backendModel(b)
          || (isQianwen ? (this.config.qianwenModel || 'tongyi-qwen38-flash-model')
            : isYuanbao ? (this.config.yuanbaoChatModelId || 'deep_seek')
              : isAmd ? (this.config.model || AMD_DEFAULT_MODEL)
                : (this.config.chatglmModel || 'glm-5.4'));
        const platformKey = `${prov}|${modelNow}`;
        const now = new Date().toISOString();
        const prevPlatformSessions = (prev.platformSessions && typeof prev.platformSessions === 'object')
          ? prev.platformSessions : {};
        const platformSessions = { ...prevPlatformSessions };
        if (isAmd) {
          // 无状态后端（AMD）：把进程内 dialog 历史整份落盘到「amd|模型」槽位，
          // 切走再切回来时能恢复上下文（否则每次切回都像新开对话）。
          const dialog = typeof b.exportDialog === 'function' ? b.exportDialog() : [];
          platformSessions[platformKey] = {
            provider: prov,
            model: modelNow,
            dialog: Array.isArray(dialog) ? dialog.slice(-40) : [],
            updatedAt: now,
          };
        } else {
          const platformSlot = isQianwen
            ? { sessionId: b.conversationId || '', parentReqId: b.parentId || '', updatedAt: now }
            : { conversationId: b.conversationId || '', updatedAt: now };
          // 同一平台/模型没成功建会话时保留旧槽位，别用空 id 覆盖
          const hasLiveId = Boolean(b.conversationId);
          if (hasLiveId || !platformSessions[platformKey]) platformSessions[platformKey] = platformSlot;
        }
        sessions[id] = {
          ...prev,
          messageCount: s.messageCount,
          createdAt: s.createdAt,
          promptHash: this.promptHash,
          // 当前这个群由哪个模型提供方/哪个模型服务；切回来时据此判断是否续接
          aiProvider: prov,
          aiModel: modelNow,
          // 各家的会话 id 分开存：切换模型不会把另一家的会话记录冲掉
          glmConversationId: (isQianwen || isYuanbao || isAmd) ? (prev.glmConversationId || '') : (b.conversationId || ''),
          qianwenSessionId: isQianwen ? (b.conversationId || '') : (prev.qianwenSessionId || ''),
          qianwenParentReqId: isQianwen ? (b.parentId || '') : (prev.qianwenParentReqId || ''),
          yuanbaoConversationId: isYuanbao ? (b.conversationId || '') : (prev.yuanbaoConversationId || ''),
          // 每个平台/模型组合各自记住会话，来回切换时能续接对应平台的那一份
          platformSessions,
          // 每个群自己的思考强度（模型可通过 :[>thinking 调整）
          thinking: b.thinking || '',
          updatedAt: now,
        };
        // 清掉旧版遗留字段，避免同步来同步去
        delete sessions[id].qwenChatId;
        delete sessions[id].qwenParentId;
      }
      const state = {
        schemaVersion: SCHEMA_VERSION,
        lastIds: this.state.lastIds || {},
        // 每群「模型最近看到过的消息 id」游标：决定首轮/重建会话时哪些历史消息还能注入
        messageCursors: this.state.messageCursors || {},
        // 已清除群的墓碑（群删/机器人被移出）：状态同步合并时用来剔除远端旧数据，防止复活
        deletedConversations: this.state.deletedConversations || {},
        // 私聊宣传已发记录：重启后不再重发
        welcomed: this.state.welcomed || {},
        // 控制台里每群单独设置（启用/模型/思考），重置会话记忆不丢
        groupSettings: this.state.groupSettings || {},
        promptHash: this.promptHash,
        sessions,
        updatedAt: new Date().toISOString(),
      };
      // 目录可能还不存在（首次运行 / 新容器），必须先建
      await mkdir(dirname(this.config.stateFile), { recursive: true });
      await writeFile(this.config.stateFile, JSON.stringify(state, null, 2), 'utf8');
      // 回写内存 state：下次 saveState 继承到最新值（否则切换/清空后又被磁盘旧值带偏）
      this.state.schemaVersion = SCHEMA_VERSION;
      this.state.sessions = sessions;
      this.state.updatedAt = state.updatedAt;
      this._stateDirty = true;
    } catch (e) {
      this.log.warn('保存状态失败:', e.message);
    }
  }
}

/**
 * 控制台「保存配置」的落盘位置：运行期覆盖，只允许白名单里的非敏感键。
 * 启动时在 loadConfig 之后叠加（CLI 显式传参的 overrides 仍应优先 —— 这里只覆盖没在 env 显式设置的？）。
 * 简化：runtime 覆盖 config 默认值，但不覆盖 .env 里显式写死的项目（以配置来源区分太绕，统一按"控制台最后改的生效"。
 */
export const RUNTIME_CONFIG_KEYS = [
  'echoLimit', 'echoWindowMs', 'batchMs', 'batchMaxWaitMs', 'multiMsgDelayMs',
  'throttleEnabled', 'throttleIdleMs', 'throttleBurstWindowMs', 'throttleBurstCount', 'throttleFollowupWindowMs',
  'rateLimitCooldownMs', 'rateLimitMaxCooldownMs', 'guardCooldownMs',
  'chatglmNetworking', 'thinking', 'model', 'chatglmModel',
  'amdTimeout', 'amdConcurrency', 'amdMinIntervalMs', 'amdMaxRetries', 'amdFallbackModels', 'amdFallbackStickyMs',
];

export function runtimeConfigFile(config) {
  return path.join(path.dirname(config.stateFile || ''), 'runtime.json');
}

export function loadRuntimeOverrides(config) {
  if (process.env.XCAI_IGNORE_RUNTIME === '1') return null;
  try {
    const file = runtimeConfigFile(config);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const out = {};
    for (const k of RUNTIME_CONFIG_KEYS) {
      if (raw[k] !== undefined) out[k] = k === 'amdFallbackModels' && Array.isArray(raw[k]) ? [...raw[k]] : raw[k];
    }
    // 兼容旧 runtime.json 里的 isNetworking 键 → 内部统一 chatglmNetworking
    if (out.chatglmNetworking === undefined && raw.isNetworking !== undefined) out.chatglmNetworking = raw.isNetworking;
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}

/** 系统事件识别（戳一戳/拍一拍等）：返回 {kind, content} 或 null */
export function detectSystemEvent(eventType, event = {}, botName = 'XCAI', botUserId = null) {
  const type = String(eventType || '');
  const msgType = String(event.type || '').toLowerCase();
  const meta = event.metadata || {};
  const content = String(event.content || '').trim();
  const isPoke = /poke|nudge/i.test(type) || /poke|nudge/i.test(msgType)
    || /戳了戳|拍了拍|poked/i.test(content)
    || /^(poke|nudge)$/i.test(String(meta.event || meta.subtype || meta.type || ''));
  if (!isPoke) return null;
  const actor = String(event.sender_display_name || event.sender?.nickname || event.user_name || `用户${event.user_id ?? event.sender_id ?? '?'}`);
  // 判断是否针对机器人：内容提到机器人名字 / target 是机器人 userId / 没有明确对象
  const targetId = event.target_id ?? event.target_user_id ?? meta.target_id ?? event.target?.id ?? null;
  const mentionsMe = (botName && content.includes(botName))
    || (botUserId != null && targetId != null && Number(targetId) === Number(botUserId));
  const explicitOther = !mentionsMe && targetId != null && botUserId != null && Number(targetId) !== Number(botUserId);
  const action = /拍了拍/.test(content) ? '拍了拍' : '戳了戳';
  const detail = mentionsMe ? `${actor} ${action}你。` : explicitOther ? `${actor} ${action}了别的群友（不是针对你，通常不用理会）。` : `${actor} ${action}你。`;
  return {
    kind: 'poke',
    content: `<系统事件>${detail}这是系统互动提醒，不是群友发的聊天消息。按你的性格自然回应（回戳/表情/调侃都行），不想理就输出【SILENCE】；别提"系统事件"。</系统事件>`,
  };
}

/**
 * Session —— 对应一个群聊 clone。
 * 完整复刻 AI/main.js 主循环：攒消息 -> ai.问 -> 切分 :[> -> 工具 -> 再问 -> 发送/沉默
 */
export class Session {
  constructor(conversationId, backend, bot) {
    this.id = conversationId;
    this.backend = backend;
    this.bot = bot;
    // 每条日志带上群 id，多个群并发时能分清是谁在说话
    this.log = bot.log?.child ? bot.log.child(`群${conversationId}`) : bot.log;
    this.pending = [];      // 待处理消息（Scratch: 数据 + 有新消息）
    this.processing = false;
    // 控制台接管：暂停自动回复（消息照常进 pending，界面可见；手动恢复后一起补处理）
    this.paused = bot?.getGroupSettings?.(conversationId).paused === true;
    // 最近发出的消息 id（供 :[>recall 撤回「刚发的那条」用）
    this.lastSentIds = [];
    this.messageCount = 0;
    this.createdAt = new Date().toISOString();
    this.initialized = false;
    this.greeted = false;   // 入群只打一次招呼
    // 自主续发链路：count=连发条数，startedAt=链路起始时间，recent=最近几条（用于查复读）
    this.chain = { count: 0, startedAt: 0, recent: [] };
    // 安全拦截兜底：guardAt=上次兜底时间（冷却用），guardIndex=话术轮换下标
    this.guardAt = 0;
    this.guardIndex = -1;
    // 本轮在回谁的消息（<quote/> 和 <at/> 自动补 id 用）
    this.replyTo = null;
    // 消息缓存：id → { id, senderName, userId, preview }，用于引用补全 sender_name/preview 与引用内容解析
    this._msgCache = new Map();
    this._msgCacheLimit = 200;
    // 限流：冷却期间不打接口，消息攒着，等恢复了整批补喂
    this._rateLimitedUntil = 0;
    this._retryTimer = null;
    this._noticeAt = 0;
    // 限流退避（每个会话独立，互不阻塞）：_rlCount=连续限流次数，
    // _outageNotified=本次断流周期是否已提示过群里（一次断流只提示一次，不刷屏）
    this._rlCount = 0;
    this._outageNotified = false;
    this._offlineNotices = [];
    this._downtimeCount = 0;
    // 消息合并窗口（见 enqueue）：同一波消息攒齐后再统一交给模型
    this._batchTimer = null;
    this._batchStartedAt = 0;
    this._batchWaiters = [];
    // 节流模式（每群独立）：activeUntil=活跃期到点时间戳（0/过期 = 节流模式）；recentHuman=窗口内真人消息时间戳
    this._throttle = { activeUntil: 0, recentHuman: [], lastBotAt: 0 };
    // 运行期观测（控制台用）
    this.processingSince = 0;
    this.lastLatencyMs = 0;
    this.lastSuccessAt = 0;
    this.lastError = '';
    this.lastErrorAt = 0;
    this.lastModelUsed = backend?.model || backend?.config?.model || '';
    this.lastProvider = backend?.provider || '';
    this.lastFallback = false;
    this.rateLimitCount = 0;
    this._fallbackActive = false;
    this._fallbackEverUsed = false;
    this.fallbackCount = 0;
    this._lastFallback = null;
    // 粘性降级窗口（毫秒时间戳）：降级成功后到点之前，该会话直接走降级模型，不再先撞繁忙的主模型
    this._preferFallbackUntil = 0;
    // 首轮注入给模型的未读历史里最大的消息 id（本轮 ask 成功后并入本群已读游标）
    this._seenHistoryMaxId = 0;
    this.tokens = { prompt: 0, completion: 0, reasoning: 0, total: 0 };
    this.lastTokens = null;
  }

  /** 释放会话定时器（清群数据/切模型时调用，避免残留定时器继续跑） */
  dispose() {
    clearTimeout(this._batchTimer);
    clearTimeout(this._retryTimer);
    this._batchTimer = null;
    this._retryTimer = null;
    this.pending = [];
    this.processing = false;
    for (const w of this._batchWaiters.splice(0)) { try { w(); } catch { /* 忽略 */ } }
  }

  /** 把一条消息记入本群缓存（id → 发送者/摘要），只保留最近 200 条 */
  _cacheMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const id = Number(msg.id);
    if (!Number.isFinite(id) || id <= 0) return;
    const senderName = msg.sender_display_name || msg.sender?.nickname || (msg._echo ? (this.bot.config.name || 'XCAI') : `用户${msg.sender_id ?? '?'}`);
    let preview = '';
    try { preview = humanizeMessageContent(msg).replace(/\s+/g, ' ').trim(); } catch { preview = String(msg.content || '').trim(); }
    preview = preview.slice(0, 120);
    this._msgCache.delete(id);
    this._msgCache.set(id, { id, senderName, userId: msg.sender_id ?? null, preview });
    while (this._msgCache.size > (this._msgCacheLimit || 200)) this._msgCache.delete(this._msgCache.keys().next().value);
  }

  /** 按 id 拿缓存里的消息摘要（同步；供 <quote> 补全用） */
  _quoteInfo(id) {
    const n = Number(id);
    if (!Number.isFinite(n) || n <= 0) return null;
    return this._msgCache.get(n) || null;
  }

  _escapeAttr(v) {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\s+/g, ' ').trim();
  }

  /**
   * 把消息里的引用标签补全成 KukeChat 要的完整形态：
   *   <quote/> / <quote id="1001"/> → <quote id="1001" preview="原消息摘要" sender_name="原发送者"/>
   * 客户端只有 preview 非空才会渲染引用卡片；只写 id 时服务端会拿「当前回复正文」当 preview（引错内容）。
   */
  async _prefetchQuotes(text) {
    const raw = String(text ?? '');
    const re = /<quote\b([^>]*?)\/?>/gi;
    let m;
    while ((m = re.exec(raw))) {
      const attrs = m[1] || '';
      let id = /\bid="(\d+)"/i.exec(attrs)?.[1];
      if (!id && /^\s*$/.test(attrs)) id = this.replyTo?.messageId != null ? String(this.replyTo.messageId) : '';
      if (!id) continue;
      if (this._quoteInfo(id)) continue;
      try {
        const got = await this.bot.driver?.getMessageById?.(this.id, Number(id));
        if (got) this._cacheMessage(got);
      } catch { /* 拉不到就只带 id */ }
    }
  }

  /** 收到消息/历史时把引用目标补全：metadata.quote 只有 id 时从缓存/上游找原文 */
  async _enrichQuotes(batch) {
    for (const msg of (Array.isArray(batch) ? batch : [])) {
      if (!msg || typeof msg !== 'object') continue;
      if (Number(msg.id) > 0) this._cacheMessage(msg);
      const meta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
      const q = meta?.quote;
      if (!q || typeof q !== 'object') continue;
      const qid = Number(q.message_id ?? q.messageId ?? q.id);
      if (!Number.isFinite(qid) || qid <= 0) continue;
      const hasPreview = Boolean(String(q.preview ?? q.content ?? q.text ?? '').trim());
      if (hasPreview) continue;
      let hit = this._quoteInfo(qid);
      if (!hit) {
        try {
          const got = await this.bot.driver?.getMessageById?.(this.id, qid);
          if (got) { this._cacheMessage(got); hit = this._quoteInfo(qid); }
        } catch { /* 忽略 */ }
      }
      if (hit) {
        msg.metadata = {
          ...meta,
          quote: {
            ...q,
            message_id: qid,
            sender_name: q.sender_name || hit.senderName,
            preview: q.preview || hit.preview,
          },
        };
      }
    }
  }

  /** 累加 token 用量（仅 AMD 等 OpenAI 兼容接口能拿到 usage） */
  _addUsage(usage) {
    if (!usage || typeof usage !== 'object') return;
    const t = this.tokens || (this.tokens = { prompt: 0, completion: 0, reasoning: 0, total: 0 });
    t.prompt += Number(usage.promptTokens || 0) || 0;
    t.completion += Number(usage.completionTokens || 0) || 0;
    t.reasoning += Number(usage.reasoningTokens || 0) || 0;
    t.total += Number(usage.totalTokens || 0) || 0;
    if (usage.promptTokens || usage.completionTokens || usage.totalTokens) this.lastTokens = { ...usage };
  }

  /** 日志/控制台用的提供方标签（AMD 带模型名） */
  _providerTag() {
    const p = this.backend?.provider || 'chatglm';
    const base = providerLabel(p);
    return p === 'amd' ? `${base} ${this.backend?.model || ''}`.trim() : base;
  }

  /** 最近一次回复实际用的模型标签（降级回复显示降级模型，别把 GLM 的回复记成 DeepSeek 的耗时/字数） */
  _lastReplyTag() {
    if (!this.lastFallback) return this._providerTag();
    const m = this.lastModelUsed || '';
    return `降级 ${providerLabel(this.lastProvider || 'amd')}${m ? ` ${m}` : ''}`;
  }

  /**
   * 翻最近聊天记录（给 :[>history 工具用）。
   * 走 GET /messages 的分页能力，拉完后用和入站相同的规则转成可读文本。
   */
  async getRecentMessages(n = 15) {
    try {
      const msgs = await this.bot.driver?.getMessages?.(this.id, Math.min(50, Math.max(1, n)));
      if (!Array.isArray(msgs)) return [];
      const myId = this.bot.driver?.botUserId;
      // created_at 是 UTC ISO 串，直接 slice 会显示成 13:31（实际 21:31），模型会被搞糊涂——转本地时区
      let fmtTime;
      try {
        fmtTime = new Intl.DateTimeFormat('zh-CN', { timeZone: this.bot.config.timezone, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
      } catch { fmtTime = null; }
      return msgs
        .filter((m) => !m.recalled_at)
        .map((m) => {
          const name = m.sender_display_name || m.sender?.nickname || `用户${m.sender_id}`;
          const isMe = Number(m.sender_id) === Number(myId);
          const body = humanizeMessageContent(m);
          let t = String(m.created_at || '').slice(11, 19);
          if (fmtTime && m.created_at) {
            try { t = fmtTime.format(new Date(m.created_at)); } catch { /* 保持原样 */ }
          }
          // #id 给 react 用；(#用户id) 给 user/avatar/ccw 等查人工具用
          const sid = m.sender_id ?? m.sender?.id ?? null;
          const who = !isMe && sid != null ? `${name}(#${sid})` : (isMe ? this.bot.config.name : name);
          // 群等级跟在发送者后面（不贴在消息末尾）：`#id 时间 昵称(#ID)[群等级:Lv.X]：内容`
          const lvTag = isMe ? '' : senderLevelTag(m);
          return `#${m.id} ${t} ${who}${lvTag}：${body}`;
        });
    } catch (e) {
      this.log.warn(`翻聊天记录失败: ${e.message}`);
      return [];
    }
  }

  /** 当前思考强度（fast / deep / max） */
  thinkingLevel() {
    return this.backend?.thinking || normalizeThinkingLevel(this.bot.config.thinking) || 'fast';
  }

  /**
   * 模型通过 :[>thinking 调整**自己**的思考强度。
   * 只改本群后端；按群落盘；群友完全看不到（工具结果只回给模型，推理过程也不进群）。
   */
  async setThinking(input) {
    const before = this.thinkingLevel();
    const level = this.backend?.setThinking?.(input) || '';
    if (!level) return { ok: false, before, level: '' };
    if (level === before) return { ok: true, before, level, unchanged: true };

    this.bot.state.sessions = this.bot.state.sessions || {};
    this.bot.state.sessions[this.id] = {
      ...(this.bot.state.sessions[this.id] || {}),
      thinking: level,
    };
    // 同时写进每群设置（控制台设置/重置会话记忆都不丢）
    this.bot.state.groupSettings = this.bot.state.groupSettings || {};
    this.bot.state.groupSettings[this.id] = {
      ...(this.bot.state.groupSettings[this.id] || {}),
      thinking: level,
      updatedAt: new Date().toISOString(),
    };
    this.log.info(`思考强度 ${before} → ${level}（仅本群；推理过程不会发到群里）`);
    try { await this.bot.saveState(); } catch {}
    return { ok: true, before, level };
  }

  /** 节流/活跃配置（每群独立读取全局配置） */
  _throttleCfg() {
    const c = this.bot.config || {};
    return {
      enabled: !(c.throttleEnabled === false || c.throttleEnabled === 'false'),
      idleMs: Math.max(0, Number(c.throttleIdleMs ?? 367000)),
      windowMs: Math.max(0, Number(c.throttleBurstWindowMs ?? 60000)),
      burstCount: Math.max(1, Number(c.throttleBurstCount ?? 2)),
      followupWindowMs: Math.max(0, Number(c.throttleFollowupWindowMs ?? 1800000)),
    };
  }

  /** 群里刚发出了一条机器人消息：记下时间，供节流模式判断「群友是不是在接我的话」 */
  _noteBotMessage() {
    const t = this._throttle || (this._throttle = { activeUntil: 0, recentHuman: [], lastBotAt: 0 });
    t.lastBotAt = Date.now();
  }

  /** 消息里有没有叫到机器人（XCAI / 自定义名字，大小写不敏感；或 <at id="机器人用户ID"/>） */
  _mentionsMe(event) {
    const raw = `${event?.content ?? ''} ${event?.title ?? ''}`;
    const text = raw.toLowerCase();
    const names = new Set(['xcai', String(this.bot.config.name || '').trim().toLowerCase()].filter(Boolean));
    for (const n of names) if (n && text.includes(n)) return true;
    const botId = this.bot.driver?.botUserId;
    if (botId != null && new RegExp(`<at[^>]*\\bid=["']?${Number(botId)}\\b`).test(raw)) return true;
    return false;
  }

  /**
   * 节流闸门（每群独立状态）：返回 true = 放行去处理；false = 留在 pending 里先攒着。
   * 规则：低活跃群默认节流；1 分钟内累计 ≥burstCount 条真人消息，或消息里有 XCAI 等字样，
   * 或直接交互（进群/戳一戳/按钮/控制台模拟），或群里最近一条消息是机器人自己发的且不超过
   * followupWindowMs（默认 30 分钟，像群友在接 XCAI 的话）才响应；响应后进入活跃期，
   * 活跃期内正常处理，连续 idleMs（默认 6 分 7 秒 = 367000ms）没有真人消息就自动回到节流模式。
   */
  _throttleGate(event) {
    const now = Date.now();
    const t = this._throttle || (this._throttle = { activeUntil: 0, recentHuman: [], lastBotAt: 0 });
    const cfg = this._throttleCfg();
    // 静默提示（点赞/回应/撤回等）：只攒着，跟着下一次真正的响应一起给模型，不单独触发请求
    if (event._silentNotice) return false;
    // 直接交互/系统事件（进群、戳一戳、按钮交互、控制台注入）：不节流，放行并打开活跃期
    if (event._systemEvent || event._interaction || event._consoleInject) {
      t.activeUntil = Math.max(Number(t.activeUntil) || 0, now + cfg.idleMs);
      return true;
    }
    if (!cfg.enabled) return true;
    // 记录真人消息时间（只保留窗口内的）
    const win = cfg.windowMs > 0 ? cfg.windowMs : 60000;
    t.recentHuman = (Array.isArray(t.recentHuman) ? t.recentHuman : []).filter((ts) => now - ts <= win);
    t.recentHuman.push(now);
    // 「群里最近一条消息是 XCAI 发的」：这条真人消息一到就算断开了上一句，先看再清
    const lastBotAt = Number(t.lastBotAt) || 0;
    t.lastBotAt = 0;
    const followup = cfg.followupWindowMs > 0 && lastBotAt > 0 && now - lastBotAt <= cfg.followupWindowMs;
    const active = Number(t.activeUntil) > now;
    const mentioned = this._mentionsMe(event);
    const burst = t.recentHuman.length >= cfg.burstCount;
    if (active) {
      t.activeUntil = now + cfg.idleMs;
      return true;
    }
    if (mentioned || burst || followup) {
      t.activeUntil = now + cfg.idleMs;
      const why = mentioned
        ? '消息里叫到了我'
        : followup
          ? `上一条是我发的（${Math.round((now - lastBotAt) / 1000)}s 前，群友在接话）`
          : `1 分钟内已攒够 ${t.recentHuman.length} 条`;
      this.log.info(`节流模式 → 响应：${why}（进入活跃期 ${Math.round(cfg.idleMs / 1000)}s）`);
      return true;
    }
    this.log.info(`节流模式：消息先攒着（最近 ${Math.round(win / 1000)}s 内 ${t.recentHuman.length}/${cfg.burstCount} 条，没叫我也没够频率；已攒 ${this.pending.length} 条）`);
    return false;
  }

  /** 当前是否处于节流模式（给控制台/日志/测试看） */
  inThrottleMode() {
    return Number(this._throttle?.activeUntil || 0) <= Date.now();
  }

  /** 每条群消息都交给模型（由提示词决定说不说、说完要不要自己再补一条） */
  async enqueue(event) {
    if (event && !event._silentNotice && !event._systemEvent && Number(event.id) > 0) this._cacheMessage(event);
    if (!event._echo) {
      // 真人说话 → 自主续发链路重新计数
      this.chain = { count: 0, startedAt: 0, recent: [] };
    }
    this.pending.push(event);
    // 节流长期累积保护：最多留 60 条，超了先丢最旧的真人消息（保留系统提示/回声）
    while (this.pending.length > 60) {
      const idx = this.pending.findIndex((m) => !m._echo && !m._systemEvent && !m._silentNotice);
      if (idx < 0) break;
      this.pending.splice(idx, 1);
    }
    // 只把真实消息 id 记进 lastIds（点赞/撤回等静默提示和回声的合成 id 不覆盖它）
    const evNumId = Number(event?.id);
    if (Number.isFinite(evNumId) && evNumId > 0 && !event._silentNotice && !event._systemEvent) {
      const prevLast = Number(this.bot.state.lastIds[this.id]) || 0;
      if (evNumId > prevLast) this.bot.state.lastIds[this.id] = evNumId;
    }
    // 控制台「接管/暂停」中：只收不处理，恢复后统一补
    if (this.paused) {
      this.log.debug(`会话已暂停（控制台接管），新消息挂起（pending=${this.pending.length}）`);
      return;
    }
    // 节流模式（每群独立）：没触发条件就先攒着，不发请求
    if (!event._echo && !this._throttleGate(event)) return;

    // 防抖合批：每收到一条消息就等 batchMs（默认 2s）看有没有新消息——有新消息就重新计时，
    // 一直判断到安静了才把这一串消息按原格式（每条 `#id 昵称：内容`）一起交给模型。
    // 防饿死：整批最多等 batchMaxWaitMs（默认 30s，0 = 不限），刷屏也一定会开口。
    const wait = Number(this.bot.config.batchMs) || 0;
    if (wait > 0 && !this.processing) {
      const now = Date.now();
      if (!this._batchStartedAt) this._batchStartedAt = now;
      const maxWait = Math.max(0, Number(this.bot.config.batchMaxWaitMs) || 0);
      const remain = maxWait > 0
        ? Math.max(0, Math.min(wait, this._batchStartedAt + maxWait - now))
        : wait;
      clearTimeout(this._batchTimer);
      const flushed = new Promise((resolve) => { this._batchWaiters.push(resolve); });
      this._batchTimer = setTimeout(async () => {
        this._batchTimer = null;
        this._batchStartedAt = 0;
        const waiters = this._batchWaiters.splice(0);
        try { await this.processPending(); } finally { for (const w of waiters) w(); }
      }, remain);
      return flushed;
    }

    // Scratch 主循环是 while(true) 轮询；这里用 Promise 串行触发，保证同一时刻只处理一批
    if (!this.processing) await this.processPending();
  }

  /**
   * 发一条消息，并把这条消息作为 `XCAI：…` 回声回灌给模型，让它自己决定：
   * 话还没说完就继续说下一句（像真人连发几条），说完了就输出 【SILENCE】。
   *
   * 代码只做护栏，不做"该不该继续"的判断：
   *  - 连续条数上限 echoLimit（默认 6，可配 100 之类）
   *  - 链路总时长上限 echoWindowMs（默认 90s），防止无限刷
   *  - 重复内容检测（见 processPending），模型复读自己就立刻停
   */
  async _send(rawText, { echo = true } = {}) {
    // 出站统一清洗：去掉【turn0search6】这类引用角标和"查了，"这种机械开头。
    // 清洗后的文本才是群友看到的，也应该作为回声回灌（让模型对齐真实观感）。
    const cleaned = cleanOutgoingText(rawText);
    if (!cleaned) return;
    // 模型自己说"这轮说完了"→ 发完就收工，不再排回声（每次说完省一次请求）
    const wantDone = DONE_TOKEN.test(cleaned);
    DONE_TOKEN.lastIndex = 0;
    const text = wantDone ? cleaned.replace(DONE_TOKEN, '').trim() : cleaned;
    const looksOpen = /[？?：:…]\s*$/.test(text); // 问句/话说半截 → 后面还有，别关门
    // 默认不听模型的：它几乎每句都加 <done/>，会把回声接力整条掐掉（实测）。
    // 收尾节奏归框架管；真想让模型提前收工，设 XCAI_ALLOW_DONE=true。
    const done = Boolean(this.bot.config.allowModelDone) && wantDone && !looksOpen;
    if (wantDone && !done) this.log.info('忽略模型自带的 <done/>（收尾由框架决定，仍回声续接）');

    // 引用标签里只有 id 时，先把被引用消息查进缓存，下面 _decorate 才能补 preview/sender_name
    await this._prefetchQuotes(text);
    // 先按 <msg/> 拆"气泡"（模型一次回复里想连发几条），再按人拆 @。
    // 两种拆分都只是在**本地多发几条消息**，不额外花请求；回声仍然只回一条整段话。
    const bubbles = splitBubbleParts(text);
    const delay = Number(this.bot.config.multiMsgDelayMs) || 0;
    let sentCount = 0;
    let totalWait = 0;
    const sentTexts = []; // 真正发出去的文本（<now/> 已替换），回声按它回灌
    for (const bubble of bubbles) {
      // 气泡之间可以带时间（`<msg 1000/>`）：模型要"一秒后说哈哈哈"就靠这个，
      // 一条回复里就把节奏排好，不用一轮一轮回头问它。
      // 总等待也有上限：别让模型写一串 <msg 30000/> 把这条链路挂好几分钟
      let wait = bubble.waitMs ?? (sentCount > 0 ? delay : 0);
      if (totalWait + wait > MAX_TOTAL_WAIT) {
        this.log.warn(`气泡总等待超过 ${MAX_TOTAL_WAIT / 1000}s，后面的按 0 处理`);
        wait = 0;
      }
      if (sentCount > 0 && wait > 0) {
        totalWait += wait;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, wait));
      }

      // 「一个个分别 @、换行隔开」：Kuke 客户端会把 <at> 前后的空白全部吃掉
      // （实测 "@a@b@c" 粘成一行，插空格、插 \n 都没用），所以真的"分行"只能一条一个人。
      const mentions = this._splitMentions(bubble.text);
      for (let i = 0; i < mentions.length; i += 1) {
        if (i > 0 && delay > 0) await new Promise((r) => setTimeout(r, delay));
        // <now/> 在**发出去的这一刻**替换：每条气泡的时间都是真实时间，不用一轮轮查
        // 每个气泡都按段落去句尾句号（<msg/> 拆出的每条同样是独立一段）
        const finalText = stripParagraphEndingPeriods(renderNowTokens(mentions[i], this.bot.config.timezone));
        // 侦测"凭记忆写的钟点"（HH:MM(:SS)）：模型该用 <now/> 而没用时，日志里直接点名
        if (/\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/.test(finalText) && !mentions[i].includes('<now')) {
          this.log.warn(`疑似编造时间（该用 <now/>）：${preview(finalText, 80)}`);
        }
        // 模型输出里的 Markdown 图片 ![](url) 不能原样发群（客户端不解析）：
        // 按顺序拆成「文字段 / 图片段」，图片走 下载→上传→正规图片消息（或表情包）。
        const segments = parseMarkdownImageSegments(finalText);
        for (const seg of segments) {
          if (seg.type === 'text') {
            const piece = seg.text.trim();
            if (!piece) continue;
            try {
              // eslint-disable-next-line no-await-in-loop
              const res = await this.bot.driver.sendMessage(this.id, this._decorate(piece));
              this._rememberSent(res, piece);
              sentTexts.push(piece);
              sentCount += 1;
            } catch (e) {
              this.log.warn(`第 ${sentCount + 1} 条发送失败，跳过继续：${String(e.message).slice(0, 100)}`);
            }
            continue;
          }
          // 图片段
          try {
            if (typeof this.bot.driver.sendImageFromUrl !== 'function') throw new Error('当前驱动不支持发图');
            // eslint-disable-next-line no-await-in-loop
            const res = await this.bot.driver.sendImageFromUrl(this.id, seg.url);
            this._rememberSent(res);
            sentTexts.push(seg.alt ? `[图片:${seg.alt}]` : '[图片]');
            sentCount += 1;
          } catch (e) {
            this.log.warn(`Markdown 图片发送失败（${shorten(seg.url, 50)}）: ${e.message}`);
            const fallback = '（图片没发出来，链接可能失效了）';
            try {
              // eslint-disable-next-line no-await-in-loop
              const res = await this.bot.driver.sendMessage(this.id, fallback);
              this._rememberSent(res, fallback);
              sentTexts.push(fallback);
              sentCount += 1;
            } catch (e2) {
              this.log.warn(`图片失败提示也发不出去: ${e2.message}`);
            }
          }
        }
      }
    }
    if (sentCount === 0) return;
    // 群里最新一条已变成我发的：节流模式下群友接着说话会被当作在回我（30 分钟内）
    this._noteBotMessage();
    // 回声按"整段话"回灌：多条气泡之间用换行表示，模型看得出自己刚连发了几条。
    // 用真正发出去的文本（<now/> 已换成真实时间），下一轮模型才不会跟自己写的不一致。
    const spoken = sentTexts.join('\n');
    if (bubbles.length > 1) {
      this.log.info(`一次回复拆成 ${sentCount} 条气泡（1 次请求，省下 ${sentCount - 1} 次来回）`);
    } else if (sentCount > 1) {
      this.log.info(`按人拆成 ${sentCount} 条分别 @（Kuke 不保留 @ 之间的换行）`);
    }
    this.messageCount += sentCount;

    if (done) {
      this.chain = { count: 0, startedAt: 0, recent: [] };
      this.log.info('模型标记 <done/>：这轮说完了，跳过回声（省 1 次请求）');
      return spoken;
    }

    // 工具循环的中间正文（lead）不排回声：echo=false 直接返回。
    // 以前每段 lead 都排了一条回声，一轮工具循环能攒出 5 条回声一起补发（真机日志：
    // "提交 5 条（真人 0 / 回声 5）"）。现在只有最终回复才排回声，且每次回声算 1 条链。
    if (!echo) return spoken;

    const limit = Number(this.bot.config.echoLimit) || 6;
    const windowMs = Number(this.bot.config.echoWindowMs) || 0; // 0 = 不限
    const recentKey = normalizeForCompare(spoken);
    if (this.chain.recent.includes(recentKey)) {
      this.log.info('与上一条重复，停止续发');
      this.chain.count = 0;
      return spoken;
    }
    if (this.chain.count === 0) this.chain.startedAt = Date.now();
    // chain.count = 自上次真人消息以来"已连续发出的条数"（只统计 echo 候选的最终回复，
    // 工具循环里的中间 lead 正文不算）。达到上限就停，不再排下一条回声。
    this.chain.count += 1;
    this.chain.recent.push(recentKey);
    if (this.chain.recent.length > 3) this.chain.recent.shift();
    if (this.chain.count >= limit) {
      this.log.info(`连续发言 ${this.chain.count} 条已达上限 ${limit}，停止自主续发`);
      return spoken;
    }
    if (windowMs > 0 && this.chain.startedAt && Date.now() - this.chain.startedAt > windowMs) {
      this.log.info(`自主续发已持续 ${Math.round((Date.now() - this.chain.startedAt) / 1000)}s，超时停止`);
      return spoken;
    }

    this.pending.push({
      id: `echo-${this.chain.count}-${Date.now()}`,
      conversation_id: this.id,
      sender_display_name: this.bot.config.name,
      content: spoken,
      metadata: {},
      _echo: true,
    });
    return spoken;
  }

  /** 记下刚发出的消息 id（API 返回 {id} 或 {message:{id}}），供撤回/回应归属/调试用 */
  _rememberSent(res, text = '') {
    const id = res?.id ?? res?.message?.id ?? res?.data?.id ?? null;
    if (id == null) return;
    this.lastSentIds.push(id);
    if (this.lastSentIds.length > 10) this.lastSentIds.shift();
    if (text) {
      const nid = Number(id);
      if (Number.isFinite(nid) && nid > 0) {
        this._msgCache.delete(nid);
        this._msgCache.set(nid, {
          id: nid, senderName: this.bot.config.name || 'XCAI', userId: this.bot.driver?.botUserId ?? null,
          preview: String(text).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120),
        });
        while (this._msgCache.size > (this._msgCacheLimit || 200)) this._msgCache.delete(this._msgCache.keys().next().value);
      }
    }
    // 记一份「消息 id → 文本摘要」：群友给这条消息点赞/回应时，模型能知道点的是自己说的哪句话
    if (text) {
      if (!this._sentTextById) this._sentTextById = new Map();
      this._sentTextById.set(String(id), String(text).replace(/\s+/g, ' ').slice(0, 60));
      while (this._sentTextById.size > 40) this._sentTextById.delete(this._sentTextById.keys().next().value);
    }
  }

  /**
   * 「一个个分别 @」→ 拆成多条消息，一条一个。
   * Kuke 客户端会把 `<at>` 前后的空白（空格、\n）全部吃掉：一行里放几个 @，
   * 渲染出来就是 "@a@b@c" 粘在一起（实测，插空格/换行都无效）。
   * 所以真要分行，只能说一条一个人——这也是用户说"分别@"时的字面意思。
   *
   * 只处理"消息开头就是点名列表"这种形态（模型实际就是这个形态）；
   * 别的写法原样发，免得把正文拆乱。
   */
  _splitMentions(text) {
    const s = String(text ?? '');
    const tokenRe = /\s*(<at(?:_all)?\b[^>]*\/>)/gi;
    let idx = 0;
    const seq = [];
    for (;;) {
      tokenRe.lastIndex = idx;
      const m = tokenRe.exec(s);
      if (!m || m.index !== idx) break;
      seq.push(m[1]);
      idx = tokenRe.lastIndex;
    }
    if (seq.length < 2) return [s];

    const rest = s.slice(idx).trim();
    const parts = [...seq];
    if (rest) {
      // 短尾句跟着最后一个 @ 走（"@小明 你看看"），长正文单独一条
      if (rest.length <= 30) parts[parts.length - 1] = `${parts[parts.length - 1]} ${rest}`;
      else parts.push(rest);
    }
    return parts;
  }

  /**
   *   <quote/>  → <quote id="刚回复的那条消息"/>
   *   <at/>     → <at id="刚说话的那个人"/>
   * 这样模型不需要（也不可能）知道 message_id / user_id。
   */
  _decorate(text) {
    let s = String(text ?? '');
    const t = this.replyTo;
    const buildQuote = (idRaw, existingAttrs = '') => {
      const id = idRaw != null && idRaw !== '' ? idRaw : (t?.messageId ?? null);
      if (id == null || id === '') return '';
      const info = this._quoteInfo(id);
      const pvAttr = /\bpreview="([^"]*)"/i.exec(existingAttrs)?.[1];
      const snAttr = /\bsender_name="([^"]*)"/i.exec(existingAttrs)?.[1];
      const preview = pvAttr || this._escapeAttr(info?.preview || '').slice(0, 80);
      const senderName = snAttr || this._escapeAttr(info?.senderName || (String(id) === String(t?.messageId) ? (t?.name || '') : '')).slice(0, 40);
      const attrs = [`id="${this._escapeAttr(id)}"`];
      if (senderName) attrs.push(`sender_name="${senderName}"`);
      if (preview) attrs.push(`preview="${preview}"`);
      return `<quote ${attrs.join(' ')}/>`;
    };
    // 无 id 的 <quote/> 引当前回复的那条；带 id 的按指定消息引（先查缓存补 preview/sender_name）
    s = s.replace(/<quote\b([^>]*?)\/?>(?:\s*<\/quote>)?/gi, (m, attrs = '') => {
      const id = /\bid="(\d+)"/i.exec(attrs)?.[1];
      return buildQuote(id || null, attrs);
    });
    if (t?.userId != null && t.userId !== '') {
      s = s.replace(/<at\s*\/?>/gi, `<at id="${t.userId}"/>`);
    }
    // @ 完后面紧跟文字会粘成一坨（"@小明就这样"），中间补一个空格；后面是标点就不补
    s = s.replace(/<at\b[^>]*\/>/gi, (m, off, all) => {
      const next = all.slice(off + m.length, off + m.length + 1);
      return next && !/[\s，。！？；：、,.!?;:]/.test(next) ? `${m} ` : m;
    });
    // 连续多个 @ 挤在同一行（用户要求"换行隔开"时模型仍会这么写）→ 每个单独一行
    s = s.replace(/(<at\b[^>]*\/>)[ \t]+(?=<at\b)/gi, '$1\n');
    return s;
  }

  /**
   * 入群事件：只发一条 `<系统事件>` 事实（谁进了哪个群），
   * 具体要不要打招呼、说什么，由 assets/系统提示词.txt 里的 <system_event> 规则决定。
   */
  async greet(groupTitle) {
    if (this.greeted) return;
    this.greeted = true;
    try {
      await this._ensureInitialized();
      const event = `${this.bot.config.name} 被拉进了群聊${groupTitle ? `「${groupTitle}」` : ''}`;
      const answer = String(await this.backend.ask(event, { systemEvent: true }) || '').trim();
      if (answer && answer !== SILENCE) {
        await this._send(answer);
        this.log.info(`入群招呼已发 · ${preview(answer, 160)}`);
      } else {
        this.log.info('入群后模型选择沉默');
      }
      await this.bot.saveState();
      // 入群招呼只发这一条：把回声丢掉，否则下一轮真人消息会把"自己刚打的招呼"再喂回模型，
      // 容易再补一句（历史上出现过入群双回复）。
      this.pending = this.pending.filter((m) => !m._echo);
      this.chain = { count: 0, startedAt: 0, recent: [] };
    } catch (e) {
      const msg = String(e.message || e);
      if (/10061|\b429\b|请求过于频繁/.test(msg)) {
        this.greeted = false;
        this._rlCount += 1;
        const cool = this._backoffCooldownMs();
        this._rateLimitedUntil = Date.now() + cool;
        this.log.warn(`入群招呼被限流（第 ${this._rlCount} 次），${Math.round(cool / 1000)}s 后重试`);
        const timer = setTimeout(() => this.greet(groupTitle), cool);
        timer.unref?.();
      } else {
        this.log.error('入群打招呼失败:', msg);
      }
    }
  }

  async _ensureInitialized() {
    if (this.initialized) return;
    // 事件可能并发到达（bot.installed 与 message.created 挨着来），用同一个 promise 去重
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      await this.backend.initialize(this.bot.systemPrompt);
      // 群基本信息（群名/公告/人数/进群方式）：让模型知道自己在哪个群、这里有什么规矩。
      // 加 4 秒上限：这条只是锦上添花，不能因为它慢而拖住第一条回复。
      try {
        const p = this.bot.driver?.getConversationContext?.(this.id) ?? null;
        const ctx = p
          ? await Promise.race([p, new Promise((r) => { setTimeout(() => r(null), 4000).unref?.(); })])
          : null;
        if (ctx) {
          this.backend.setGroupContext?.(ctx);
          this.bot.groups?.updateFromContext?.(this.id, ctx);
        }
      } catch {}
      // 只在这里拉一次历史：只注入「模型还没见过」的消息（id > 本群游标 lastSeenMessageId），
      // 清空记忆/重启/换模型后不会把旧记录整段补回来；已经在 pending 队列里的消息不重复放进历史。
      try {
        const rawHistory = await this.bot.driver?.getMessages?.(this.id, this.bot.config.historyLimit);
        if (Array.isArray(rawHistory) && rawHistory.length) {
          const cursor = this.bot.getMessageCursor?.(this.id) || 0;
          const pendingIds = new Set(this.pending.map((m) => String(m?.id ?? '')));
          // 清空记忆/重启：只补模型没见过的消息；**切模型**：新模型需要最近聊天背景（否则对之前聊的一无所知），
          // 不受游标限制（但仍排除正在 pending 里的，避免同一条说两遍）
          const switching = Boolean(this.backend?.config?.switchFrom);
          const history = rawHistory.filter((m) => {
            const id = Number(m?.id);
            if (Number.isFinite(id) && id > 0) {
              if (!switching && id <= cursor) return false;
              if (pendingIds.has(String(m.id))) return false;
            }
            return true;
          });
          if (history.length) {
            for (const hm of history) { if (Number(hm?.id) > 0) this._cacheMessage(hm); }
            this.backend.setHistoryFromMessages(history);
            this._seenHistoryMaxId = history.reduce((mx, m) => {
              const n = Number(m?.id);
              return Number.isFinite(n) && n > mx ? n : mx;
            }, 0);
          }
        }
      } catch {}
      // 群资料（真实群名/头像/人数）落进 state：控制台无需再等 driver 就能展示
      try {
        const prof = this.bot.groups?.get?.(this.id);
        if (prof?.title || prof?.avatarUrl) {
          const saved = this.bot.state?.sessions?.[this.id] || (this.bot.state.sessions[this.id] = {});
          if (prof.title) saved.title = prof.title;
          if (prof.avatarUrl) saved.avatarUrl = prof.avatarUrl;
          if (prof.memberCount) saved.memberCount = prof.memberCount;
        }
      } catch {}
      // 本群机器人角色（管理员工具门禁 + 每轮状态提示）：最多等 3 秒，查不到不拖首条回复
      try {
        const pr = this.bot.refreshSessionRole?.(this.id) ?? null;
        if (pr) await Promise.race([pr, new Promise((r) => { setTimeout(r, 3000).unref?.(); })]);
      } catch {}
      this.initialized = true;
    })();
    return this._initPromise;
  }

  /** 是否属于"已知不是管理员"：是则直接拦下管理工具，不去打接口 */
  _adminDenied() {
    const role = this.bot._roles?.get(String(this.id)) || 'unknown';
    return role === 'member';
  }

  /** 限流冷却基础时长（ms） */
  _cooldownMs() {
    return Number(this.bot.config.rateLimitCooldownMs) || 60000;
  }

  /**
   * 指数退避冷却：60s → 2m → 4m → 8m → 16m → 封顶 30m（实测 GLM 限流常持续约 1 小时）。
   * 连续限流次数每个会话独立计数（不阻塞其它会话），主模型成功一次即清零。
   */
  _backoffCooldownMs() {
    const base = this._cooldownMs();
    const max = Math.max(base, Number(this.bot.config.rateLimitMaxCooldownMs) || 1800000);
    const n = Math.max(0, this._rlCount - 1);
    return Math.min(max, Math.round(base * (2 ** Math.min(n, 10))));
  }

  /** 主模型成功一次：退避与"本次断流已提示"一起清零 */
  _resetRateLimitState() {
    this._rlCount = 0;
    this._outageNotified = false;
  }

  /** 冷却结束后自动再来一次；重复调用只会留一个定时器 */
  _scheduleRetry(delay) {
    if (this._retryTimer) return;
    const wait = Math.max(50, Number.isFinite(delay) ? delay : (this._rateLimitedUntil - Date.now()));
    this.log.info(`限流冷却中，${Math.ceil(wait / 1000)}s 后自动继续（期间消息都会补上）`);
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this.processPending();
    }, wait);
    this._retryTimer.unref?.();
  }

  /**
   * 限流时在群里说一声（真人口吻，不暴露"接口/限流"），
   * 并把这句话记下来——恢复后告诉模型"这期间你在群里说过这句"，避免它上下文断裂。
   */
  async _notifyRateLimited() {
    // 一次"限流断流周期"里只提示一次：以前按冷却时长去重，60s 冷却 = 每分钟刷一条，
    // 1 小时限流能刷 60 条。现在用 _outageNotified 管整个周期，主模型成功才复位。
    if (this._outageNotified) {
      this.log.debug('本次限流周期已提示过，不重复刷屏');
      return;
    }
    this._outageNotified = true;
    this._noticeAt = Date.now();
    const lines = loadRateLimitLines();
    const line = lines[Math.floor(Math.random() * lines.length)] || lines[0];
    // 加个前缀标识，群里一眼能认出这是"机器人缓一下"的插播，不是正常回复
    const marked = `⏳ ${line}`;
    try {
      await this.bot.driver.sendMessage(this.id, marked);
      this._noteBotMessage();
      this._offlineNotices.push(line);
      this.log.warn(`已在群里提示限流："${line}"`);
    } catch (e) {
      this.log.warn('限流提示发送失败:', e.message);
    }
  }

  /**
   * 模型这一轮确实看到了 batch → 把本群已读游标推进到最大消息 id（含首轮注入的未读历史）。
   * 回声/系统事件没有真实消息 id，不参与游标；失败重试的批次在成功那一轮才推进。
   */
  _markSeen(batch = []) {
    let maxId = Number(this._seenHistoryMaxId) || 0;
    for (const m of batch) {
      if (!m || m._echo || m._systemEvent) continue;
      const n = Number(m?.id);
      if (Number.isFinite(n) && n > maxId) maxId = n;
    }
    this._seenHistoryMaxId = 0;
    if (maxId > 0) this.bot.setMessageCursor?.(this.id, maxId);
  }

  /** pending 里有没有需要真正触发的条目（只有点赞/撤回等静默提示时不该单独发请求） */
  _hasActionablePending() {
    return this.pending.some((m) => !m._silentNotice);
  }

  /** 主循环的一次迭代 */
  async processPending() {
    if (this.paused || this.processing || this.pending.length === 0) return;
    // 纯静默提示（点赞/回应/撤回等）不单独烧请求：留在 pending 里，等下一次真正的消息一起带过去
    if (!this._hasActionablePending()) return;
    // 限流冷却期内先不打接口：消息留在 pending，冷却结束由 _scheduleRetry 统一补
    if (this._rateLimitedUntil > Date.now()) {
      this._scheduleRetry();
      return;
    }
    this.processing = true;
    this.processingSince = Date.now();
    let batch = [];
    try {
      await this._ensureInitialized();

      // 1) 攒消息：Scratch 的 repeat(有新消息) 把数据数组拼成 "用户名：内容\n\n"
      batch = this.pending.splice(0);
      // 引用消息补全 + 缓存这一批（模型要能看到群友这句话引用的是哪条消息的原话）
      try { await this._enrichQuotes(batch); } catch { /* 引用补全失败不影响回复 */ }
      // 这一批里有没有真人消息？只有回声/系统事件时，空回复=说完了，不能兜底凑话
      const hasRealMessage = batch.some((m) => !m._echo && !m._systemEvent);
      // 记下"这一轮在跟谁、回哪条"：模型写 <quote/> / <at/> 时自动补 id（系统事件不算发言人）
      const lastReal = [...batch].reverse().find((m) => !m._echo && !m._systemEvent);
      if (lastReal) {
        this.replyTo = {
          messageId: lastReal.id,
          userId: lastReal.sender_id,
          name: lastReal.sender_display_name,
        };
      }
      let question = '';
      for (const msg of batch) {
        // 系统事件本身就是 <系统事件>…</系统事件> 包好的，不能再拼成"用户名：内容"
        if (msg._systemEvent) {
          const body = String(msg.content || '').trim();
          question += `${body.startsWith('<系统事件>') ? body : `<系统事件>${body}</系统事件>`}\n\n`;
          continue;
        }
        const name = msg.sender_display_name || msg.sender?.nickname || '?';
        // #消息id 给 :[>react 用；(#用户id) 给 :[>user / :[>avatar / :[>ccw / :[>mute 等查人/管理工具用——
        // 以前只给昵称，模型想查资料/发头像时不知道用户 ID，只能瞎试工具。
        const sid = msg.sender_id ?? msg.sender?.id ?? null;
        const isMe = sid != null && this.bot.driver?.botUserId != null && Number(sid) === Number(this.bot.driver.botUserId);
        const who = !msg._echo && !isMe && sid != null && sid !== '' ? `${name}(#${sid})` : name;
        // 群等级紧跟在发送者后面（不放消息末尾，避免和正文/表情回应混成一团）
        const lvTag = !msg._echo && !isMe ? senderLevelTag(msg) : '';
        question += `#${msg.id} ${who}${lvTag}：${humanizeMessageContent(msg)}\n\n`;
      }
      const echoCount = batch.filter((m) => m._echo).length;
      this.log.info(
        `→ 提交 ${batch.length} 条（真人 ${batch.length - echoCount} / 回声 ${echoCount}）`
        + ` ${question.trim().length} 字 · 思考 ${this.thinkingLevel()} · ${preview(question, 100)}`,
      );

      // 2) 调 AI（Scratch: ai.问 %s %s，第一次不更新世界）
      //    群里发了图 → 先把图下载下来传到 chatglm 换 file_id，GLM 就能直接看图
      const imageUrls = this._collectImageUrls(batch);
      let images = [];
      if (imageUrls.length) {
        this.log.info(`本批带 ${imageUrls.length} 个图片地址: ${imageUrls.map((i) => shorten(i.url, 60)).join(' , ')}`);
        images = await this._prepareImages(imageUrls);
      }
      // 图片已经真正塞进请求里了，就把文字里的裸链接去掉——
      // 否则模型会把 URL 当正文，回一句"我打不开链接/你这儿只有文字"。
      if (images.length) {
        question = question.replace(/\[(图片|表情包): [^\]]+\]/g, '[$1]');
      }
      // 限流恢复后的第一轮：把"断线期间"的事实补给它（群友看到过我们发的提示，模型也得知道）
      let offlinePrefix = '';
      if (this._offlineNotices.length) {
        const notices = this._offlineNotices.splice(0);
        offlinePrefix = `<断线补记>\n`
          + `刚才你有一段时间没能正常回复，群友看到你在群里说了：${notices.map((n) => `“${n}”`).join('、')}。\n`
          + `下面这些是那段时间积压的消息，按时间顺序一起回应；不要重复那句提示，也不要解释"刚才卡了/没看到"。\n`
          + `</断线补记>\n\n`;
        this.log.info(`补喂：${this._downtimeCount} 条积压消息 + 断线期间的提示（${notices.length} 句）`);
        this._downtimeCount = 0;
      }

      let t0 = Date.now();
      let answer = await this._ask(offlinePrefix + question, false, { images });
      // 模型真的看到了这一批（含首轮注入的未读历史）→ 推进本群 lastSeenMessageId 游标
      this._markSeen(batch);
      // 模型偶尔泄漏原生 function-call 文本（DSML/XML/JSON，如 <｜DSML｜invoke name="avatar">…）：
      // 统一转成 :[> 工具标记交给正常工具链路，绝不让这种乱码原样发到群里
      const native = convertNativeToolCalls(answer);
      if (native.converted || native.calls.length) {
        if (native.calls.length) this.log.info(`接住原生工具调用文本 → ${native.calls.map((x) => x.slice(0, 40)).join(' | ')}`);
        if (native.text) this.log.info(`原生调用之外还有正文：${preview(native.text, 80)}`);
        answer = native.calls.length ? `${native.text ? `${native.text}\n` : ''}${native.calls.join('\n')}` : native.text;
      }
      this._rateLimitedUntil = 0; // 成功一次就解除冷却
      this._resetRateLimitState(); // 退避计数 + 断流提示标记一并清零
      this.log.info(`← ${this._lastReplyTag()} ${((Date.now() - t0) / 1000).toFixed(1)}s · ${String(answer).length} 字 · ${preview(answer, 140)}`);

      // 3) 工具调用循环（按出现顺序交错处理：文字立刻发群、工具执行、再续问）
      //    模型可能写「先说一句 → 工具 → 再说一句 → 工具 → 再说」：
      //    每一段文字都在它出现的位置发出去（不在群里暴露工具调用/结果），
      //    全部工具结果连同已发文字一起喂回模型继续；模型后续文字同样按这个流程处理。
      let rounds = 0;
      let lastFailedCmd = '';
      const turnSpoken = []; // 这一轮里已经发到群里的文字（给模型续问做回声，不进 dialog 原始工具标记）
      const maxRounds = Math.max(0, Number(this.bot.config.maxToolRounds) || 0);
      while (rounds < maxRounds) {
        const blocks = parseReplyBlocks(answer);
        this.log.debug('回复分块:', JSON.stringify(blocks.map((b) => (b.type === 'tool' ? `:[>${b.name}${b.arg}` : b.text))));
        const hasTool = blocks.some((b) => b.type === 'tool');
        if (!hasTool) break;

        const parts = [];
        let stopped = false;
        for (const block of blocks) {
          if (block.type === 'text') {
            const txt = String(block.text || '').trim();
            if (!txt || txt === SILENCE || txt === '【SILENCE】') continue;
            // 同一轮里重复的文字不重复发
            const norm = normalizeForCompare(txt);
            if (norm && turnSpoken.some((x) => normalizeForCompare(x) === norm)) continue;
            const spoken = await this._send(txt, { echo: false });
            if (spoken) {
              turnSpoken.push(spoken);
              this.log.info(`✓ 工具间隙发出 ${spoken.length} 字 · ${preview(spoken, 120)}`);
              parts.push({ type: 'text', spoken });
            }
            continue;
          }

          const toolName = block.name || '?';
          const rawArg = block.arg || '';
          let execCmd = sanitizeToolCall(`${toolName}${rawArg}`);
          let result = '';
          const toolStart = Date.now();

          // thinking 是旋钮工具：参数只取档位，结果只回给模型，不单独发内容（后面粘的正文已被解析成独立文字块）
          if (toolName.toLowerCase() === 'thinking') {
            const level = normalizeThinkingLevel(rawArg.trim().split(/\s+/)[0] || '');
            if (!level) {
              result = 'Error: thinking 需要 fast/deep/max 之一（如 :[>thinkingdeep）';
              execCmd = `:[>thinking${rawArg}`;
            } else {
              this.setThinking(level);
              this.log.info(`⚙ thinking → ${level}`);
              result = `思考强度已设为 ${level}（只回给你，群友看不到；不要提这个工具）`;
              execCmd = `:[>thinking${level}`;
            }
          } else {
            this.log.info(`⚙ 工具 ${toolName}${rawArg.trim() ? ` 参数=${preview(rawArg, 60)}` : ''}`);
            result = await this.bot.toolRunner.run(execCmd, {
              conversationId: this.id,
              botUserId: this.bot.driver?.botUserId,
              botName: this.bot.config.name,
              setThinking: (level) => this.setThinking(level),
              getHistory: (n) => this.getRecentMessages(n),
              getMessages: (limit, opts) => this.bot.driver?.getMessages?.(this.id, limit, opts),
              getMessage: (mid) => this.bot.driver?.getMessageById?.(this.id, mid),
              quoteMessage: async (messageId, content) => {
                const id = messageId ?? this.replyTo?.messageId;
                if (id == null) return '（没有可引用的消息：需要给消息ID）';
                if (typeof this.bot.driver?.sendMessage !== 'function') return '（当前驱动不支持发消息）';
                const info = this._quoteInfo(id);
                const pv = this._escapeAttr(info?.preview || '').slice(0, 80);
                const sn = this._escapeAttr(info?.senderName || '').slice(0, 40);
                const attrs = [`id="${this._escapeAttr(id)}"`, ...(sn ? [`sender_name="${sn}"`] : []), ...(pv ? [`preview="${pv}"`] : [])].join(' ');
                const text = String(content || '').trim();
                const out = await this.bot.driver.sendMessage(this.id, `<quote ${attrs}/> ${text}`);
                this._rememberSent(out, text);
                this._noteBotMessage();
                return `已引用消息 #${id} 并发出：${text}`;
              },
              toggleReaction: (messageId, emoji) => this.bot.driver?.toggleReaction?.(this.id, messageId, emoji),
              deleteReaction: (messageId, emoji) => this.bot.driver?.deleteReaction?.(this.id, messageId, emoji),
              sendImageFromUrl: (url) => this.bot.driver?.sendImageFromUrl?.(this.id, url),
              sendStickerFromUrl: (url) => this.bot.driver?.sendStickerFromUrl?.(this.id, url),
              updateComponent: (messageId, componentId, patch) => this.bot.driver?.updateComponent?.(this.id, messageId, componentId, patch),
              recallMessage: async (messageId) => {
                const id = messageId ?? this.lastSentIds[this.lastSentIds.length - 1];
                if (id == null) return '（没有可撤回的消息）';
                if (typeof this.bot.driver?.recallMessage !== 'function') return '（当前驱动不支持撤回）';
                await this.bot.driver.recallMessage(this.id, id);
                return `已撤回消息 #${id}`;
              },
              getUser: (userId) => this.bot.driver?.getUser?.(userId),
              listGroupFiles: (opts) => this.bot.driver?.listGroupFiles?.(this.id, opts),
              communityApi: (method, p, opts) => this.bot.driver?.communityApi?.(method, p, opts),
              muteMember: async (userId, opts) => {
                if (this._adminDenied()) return ADMIN_DENIED;
                return this.bot.driver?.muteMember?.(this.id, userId, opts);
              },
              kickMember: async (userId) => {
                if (this._adminDenied()) return ADMIN_DENIED;
                return this.bot.driver?.removeMember?.(this.id, userId);
              },
              listJoinRequests: async () => {
                if (this._adminDenied()) return ADMIN_DENIED;
                return this.bot.driver?.getJoinRequests?.(this.id, { pendingOnly: true });
              },
              reviewJoinRequest: async (requestId, approved) => {
                if (this._adminDenied()) return ADMIN_DENIED;
                return this.bot.driver?.reviewJoinRequest?.(requestId, approved);
              },
            });
            this.log.info(`⚙ 结果 ${toolName} ${Date.now() - toolStart}ms · ${preview(result, 160)}`);
          }

          // 同一个工具、同样的错误连续来两次 → 模型卡死了，别再拿请求去撞墙
          if (/^<未定义的工具|^Error:/.test(String(result).trim())) {
            if (execCmd === lastFailedCmd) {
              this.log.warn(`工具 ${toolName} 连续失败两次，停止重试（避免一直烧请求），本轮到这里`);
              stopped = true;
              break;
            }
            lastFailedCmd = execCmd;
          } else {
            lastFailedCmd = '';
          }

          parts.push({ type: 'tool', cmd: execCmd, name: toolName, result: String(result) });
        }

        if (stopped) { answer = SILENCE; break; }
        if (!parts.some((p) => p.type === 'tool')) { answer = SILENCE; break; }

        // 把对话里上一轮的 assistant 原文（含 :[> 工具标记）换成群友实际看到的文字，避免 AMD 上下文被工具语法污染
        if (!this.lastFallback) {
          try { this.backend.replaceLastAssistant?.(turnSpoken.join('\n')); } catch { /* 忽略 */ }
        }

        const ctxLines = [
          '<工具结果>',
          '下面是你刚才用工具拿到的结果，以及你在群里已经说过的话。',
          '注意：工具调用和这些结果只有你自己能看到，不会发到群里；群友只看得到你发出的消息。已经发出去的不要再重复。',
        ];
        for (const p of parts) {
          if (p.type === 'text') ctxLines.push(`你已发到群里：${p.spoken}`);
          else {
            if (isUnknownToolResult(p.result)) {
              this.log.warn('模型调用了未定义的工具，已把完整工具清单重新发一遍');
              ctxLines.push([
                `（系统）${p.result}`,
                '你写的那条不是有效工具调用。工具名必须与下面清单完全一致，不能自己发明，也不要在工具名后面加 JSON/括号参数。',
                '如果这件事本来不需要工具，就直接用自然语言回答，不要输出任何 :[> 标记。',
                '',
                '完整工具清单：',
                this.bot.toolDefinitions,
                '',
                `错误详情：${p.result}`,
              ].join('\n'));
            } else {
              ctxLines.push(`工具：${p.cmd}\n结果：${p.result}`);
            }
          }
        }
        ctxLines.push('</工具结果>');
        ctxLines.push('');
        ctxLines.push('接着以你的身份自然回应：像真人在群里说话一样，直接说结论；不要提"工具/查询/搜索结果/系统返回"，不要复述工具结果里的 JSON 或列表格式。');
        const toolContext = ctxLines.join('\n');
        t0 = Date.now();
        answer = await this._ask(toolContext, true);
        this.log.info(`← ${this._lastReplyTag()} 续问 ${((Date.now() - t0) / 1000).toFixed(1)}s · ${String(answer).length} 字 · ${preview(answer, 120)}`);
        rounds += 1;
      }
      if (rounds >= maxRounds && maxRounds > 0) {
        this.log.warn(`工具调用达到上限 ${maxRounds}，停止本轮`);
      }

      // 4) 最终回复。
      //    【SILENCE】→ 正常沉默；空回复/模板道歉 → 只有在"确实有新真人消息"时才兜底。
      //    回声轮（我们自己刚说的话）拿到空正文，就是模型不想接着说，属于正常收尾，
      //    如果这时也去兜底，就会出现"机器人自言自语"（真实踩过这个坑）。
      let finalText = answer.trim();
      // 工具循环被打断（连续失败/达到上限）后，残留的工具调用标记绝不能发到群里
      // （真实事故：ccw 连错两次停止重试后，":[>ccw" 原样发到了群聊）
      const strippedTools = finalText.replace(/:\[>[a-zA-Z0-9_]*(?:\s|[^\s:]|$)[^\n]*/g, '').trim();
      // 上面这条会把工具名后同一行的参数一并清掉；若清完一行只剩工具标记，等于删掉该行
      if (strippedTools !== finalText) {
        this.log.warn(`最终回复含残留工具标记，已剔除后发送（${finalText.length} → ${strippedTools.length} 字）`);
        finalText = strippedTools;
      }
      const blocked = isGuardRefusal(finalText);
      if (!finalText || blocked) {
        if (!hasRealMessage) {
          finalText = '';
          this.log.debug('回声轮没有正文，视为说完了');
        } else {
          this.log.info(finalText
            ? `回复是平台安全模板（${finalText.slice(0, 40)}…），改用自然反应`
            : '模型返回空回复，尝试补救');
          finalText = (await this._recoverGuard()).trim();
        }
      }
      const isDuplicate = finalText
        && this.chain.recent.includes(normalizeForCompare(finalText)); // 复读自己 → 当作说完了
      if (finalText && finalText !== SILENCE && !isDuplicate) {
        // 日志打清洗后的正文（不然会看到 <done/>/<msg/> 这些不该发出去的标记）
        const sentText = await this._send(finalText);
        if (sentText) {
          this.log.info(`✓ 发出 ${sentText.length} 字 · ${preview(sentText, 220)}`);
          // 原始轮发的内容也记进 recent：不然回声轮把同一段话原样再说一遍
          // 不会被 isDuplicate 拦住（真实事故：同一句+同一张图在群里刷了两遍）
          this.chain.recent.push(normalizeForCompare(sentText));
          if (this.chain.recent.length > 3) this.chain.recent.shift();
        }
      } else if (isDuplicate) {
        this.chain.count = 0;
        this.log.info('与上一条重复，停止续发');
      } else {
        this.chain.count = 0;
        this.log.info('沉默（模型没给正文）');
      }
      await this.bot.saveState();
    } catch (e) {
      const msg = String(e.message || e);
      this.lastError = msg;
      this.lastErrorAt = Date.now();
      if (/10061|\b429\b|请求过于频繁|rate.?limit/i.test(msg)) {
        // 关键：这一批消息还没被模型看到 → 原样放回队列，恢复后一起补喂
        this.pending.unshift(...batch);
        this._downtimeCount += batch.filter((m) => !m._echo).length;
        this._rlCount += 1;
        this.rateLimitCount += 1;
        const cool = this._backoffCooldownMs();
        this._rateLimitedUntil = Date.now() + cool;
        this.log.warn(`${this._providerTag()} 限流（第 ${this._rlCount} 次）：${batch.length} 条消息已收回队列，${Math.round(cool / 1000)}s 后重试 · ${preview(msg, 100)}`);
        // 收回去的如果全是自己的回声续发，没必要在群里喊"缓一下"——
        // 真人不会为自己没说完的话向群里道歉；等冷却结束静默补发即可。
        const hasRealMsg = this.pending.some((m) => !m._echo);
        if (hasRealMsg) {
          await this._notifyRateLimited();
        } else {
          this.log.info('收回的都是回声续发，静默冷却（不群内提示）');
          // 纯续发也不用等满退避：几秒后补上就行，别让第二句气泡迟到一分钟
          this._rateLimitedUntil = Date.now() + Math.min(cool, 8000);
        }
        this._scheduleRetry();
      } else if (this.backend?.provider === 'chatglm' && /4016|40102|40103|token/i.test(msg)) {
        this.log.error(`GLM 凭证失效，需要重新导入 refresh_token：${preview(msg, 160)}`);
      } else if (this.backend?.provider === 'amd' && (e.code === 'auth' || /鉴权失败|HTTP 40[13]/.test(msg))) {
        this.log.error(`AMD GPU Cloud 鉴权失败（检查 XCAI_AMD_API_KEY）：${preview(msg, 160)}`);
      } else {
        this.log.error('处理消息出错:', e.stack || msg);
      }
    } finally {
      this.processing = false;
      this.processingSince = 0;
      // 处理期间若又来了新消息，继续处理（Scratch 主循环下一帧会看到）；
      // 但限流冷却期内不能立刻重试，否则只会一串 429 打过去。
      if (this.pending.length && this._hasActionablePending()) {
        if (this._rateLimitedUntil > Date.now()) this._scheduleRetry();
        else await this.processPending();
      }
    }
  }

  async _ask(text, skipWorldUpdate, options = {}) {
    // GLM/千问/元宝会话自带上下文；AMD 由后端维护 dialog；skipWorldUpdate 仅为兼容原调用签名
    const b = this.backend;
    const provider = b?.provider || 'chatglm';
    const model = this.bot._backendModel(b) || '';
    const t0 = Date.now();
    const fb = this.bot.fallbackFor?.(provider, model) || this.bot.fallback;
    // 粘性降级窗口：刚降级成功过 → 窗口内直接走降级模型，不再每轮先撞一次繁忙的主模型
    // （实测 DeepSeek at capacity 时每轮都白等几十秒才报 429，连工具续问也要再等一遍）
    const sticky = Boolean(fb?.available) && this._preferFallbackUntil > t0;
    if (sticky) {
      return this._fallbackTurn(text, skipWorldUpdate, options, { provider, model, cause: null });
    }
    try {
      const reply = await b.ask(text, options);
      const latencyMs = Date.now() - t0;
      const usage = b?.client?.lastUsage || null;
      this.lastLatencyMs = latencyMs;
      this.lastSuccessAt = Date.now();
      this.lastError = '';
      this.lastProvider = provider;
      this.lastModelUsed = b.lastModelUsed || model;
      this.lastFallback = false;
      this._preferFallbackUntil = 0; // 主模型恢复正常 → 结束粘性窗口
      this._addUsage(usage);
      this.bot._recordModelStat(provider, model, { ok: true, latencyMs, usage });
      this.bot._emitEvent('model.ok', {
        sessionId: this.id, provider, model, latencyMs,
        tokens: usage?.totalTokens || 0,
      });
      return reply;
    } catch (e) {
      const emsg = String(e.message || e);
      const code = e?.code || '';
      const rateLimited = code === 'rate_limit' || RATE_LIMIT_RE.test(emsg);
      this.lastError = emsg;
      this.lastErrorAt = Date.now();
      this.bot._recordModelStat(provider, model, {
        ok: false, latencyMs: Date.now() - t0, rateLimited, error: emsg,
      });
      this.bot._emitEvent('model.error', {
        sessionId: this.id, provider, model, code, rateLimited, error: emsg.slice(0, 300),
      });
      // 主模型异常 → 用 AMD API 模型（默认 GLM-5.3-Flash）自动降级顶一轮；网页通道仅可手动选，绝不进自动降级
      const mainDown = provider === 'amd'
        ? (['rate_limit', 'capacity', 'auth', 'timeout', 'network', 'server', 'circuit_open'].includes(code)
          || rateLimited || /鉴权失败|HTTP 40[13]/.test(emsg))
        : (provider === 'qianwen-web' || provider === 'yuanbao-web')
          ? true
          : (rateLimited || /鉴权失败|HTTP 401|4016|40102|40103/.test(emsg));
      if (!fb?.available || !mainDown) throw e;
      return this._fallbackTurn(text, skipWorldUpdate, options, { provider, model, cause: e });
    }
  }

  /**
   * 自动降级一轮：主模型异常（或粘性窗口内）改用 AMD API 模型（默认 GLM-5.3-Flash）顶替回复。
   * 降级成功后开一段粘性窗口（amdFallbackStickyMs）：窗口内该会话直接走降级模型，
   * 不再每轮先撞一次繁忙的主模型；主模型恢复后窗口到期自然切回。
   */
  async _fallbackTurn(text, skipWorldUpdate, options, { provider, model, cause = null }) {
    const b = this.backend;
    const fb = this.bot.fallbackFor?.(provider, model) || this.bot.fallback;
    const emsg = cause ? String(cause.message || cause) : '';
    if (!fb?.available) {
      if (cause) throw cause;
      this._preferFallbackUntil = 0;
      const err = new Error('降级通道不可用（HTTP 429）');
      err.code = 'rate_limit';
      throw err;
    }
    this.log.warn(cause
      ? `主模型异常（${preview(emsg, 80)}），降级到 AMD ${fb.models.join('→')} 顶一轮`
      : `主模型繁忙窗口内（还剩 ${Math.max(0, Math.ceil((this._preferFallbackUntil - Date.now()) / 1000))}s），直接走降级 AMD ${fb.models.join('→')}`);
    let history = [];
    try {
      history = await this.getRecentMessages(20);
      // AMD 主模型清空记忆后，降级通道补的最近群聊也不能把已清掉的旧记录又带回来：
      // 只保留 id > 本群游标 的消息（主模型是网页通道时降级没有别的上下文，保持原样）
      if (provider === 'amd') {
        const cursor = this.bot.getMessageCursor?.(this.id) || 0;
        // 首轮/刚切模型时 pendingHistory 里的消息即使 ≤ 游标也要保留（新模型的聊天背景）
        const firstIds = new Set((b.pendingHistory || []).map((m) => String(m?.id ?? '')).filter(Boolean));
        if (cursor > 0) {
          history = history.filter((line) => {
            const m = String(line).match(/^#(\d+)\s/);
            if (!m) return true;
            return Number(m[1]) > cursor || firstIds.has(m[1]);
          });
        }
      }
    } catch { /* 拿不到历史就裸奔 */ }
    // 降级目标固定是 AMD：提示词按 AMD 的能力画像重算（无自带联网、支持视觉）
    const desc = providerDescriptor('amd');
    const caps = {
      vision: desc.vision, builtinNetworking: desc.builtinNetworking,
      stateful: desc.stateful, autoFallback: desc.autoFallback,
    };
    const ft0 = Date.now();
    this._fallbackActive = true;
    try {
      // 主轮（真人消息在队列）必须回应；回声轮保持 SILENCE 规则
      const messages = provider === 'amd'
        // 主模型本身就是 AMD（无状态对话）：沿用它的完整上下文（设定 + 对话历史）
        ? b.composeFallbackMessages(text, {
          history: [...(b.dialog || []).map((m) => `${m.role === 'assistant' ? (this.bot.config.name || 'XCAI') : '群友'}：${m.content}`), ...history],
          allowSilence: skipWorldUpdate, capabilities: caps,
        })
        : b.composeFallbackMessages(text, {
          history, allowSilence: skipWorldUpdate, capabilities: caps,
        });
      const reply = await fb.chat(messages, {
        images: options.images || [],
        thinking: b?.thinking,
      });
      const fbLatency = Date.now() - ft0;
      const fbModel = fb.lastModelUsed || fb.models[0];
      this._fallbackActive = false;
      this._fallbackEverUsed = true;
      this.lastFallback = true;
      this.lastProvider = 'amd';
      this.lastModelUsed = fbModel;
      this.lastSuccessAt = Date.now();
      this.lastLatencyMs = fbLatency;
      this.fallbackCount += 1;
      // 开粘性窗口：窗口内该群直接走降级模型（主模型恢复后窗口到期自然回到主模型）
      const stickyMs = Math.max(0, Number(this.bot.config.amdFallbackStickyMs ?? 90000) || 0);
      this._preferFallbackUntil = stickyMs ? Date.now() + stickyMs : 0;
      const reason = cause ? emsg.slice(0, 200) : '主模型繁忙（粘性降级窗口）';
      this._lastFallback = {
        at: Date.now(), from: `${provider}|${model}`, to: `amd|${fbModel}`, reason,
      };
      this.bot._fallbackCount += 1;
      this.bot._lastFallback = { sessionId: this.id, ...this._lastFallback };
      this._addUsage(fb.lastUsage);
      this.bot._recordModelStat('amd', fbModel, {
        ok: true, latencyMs: fbLatency, fallback: true, usage: fb.lastUsage,
      });
      this.bot._emitEvent('fallback', {
        sessionId: this.id, from: `${provider}|${model}`, to: `amd|${fbModel}`,
        latencyMs: fbLatency, reason,
      });
      // 记下这条回复来自降级模型：控制台聊天记录里标「降级回答」
      const fbList = this.bot._fallbackReplies.get(String(this.id)) || [];
      fbList.push({ at: Date.now(), model: fbModel, text: preview(reply, 120) });
      if (fbList.length > 20) fbList.shift();
      this.bot._fallbackReplies.set(String(this.id), fbList);
      // 记下来，下一轮主模型恢复时把这段语境补回去（防失忆）；工具调用/沉默不算回答，后端会跳过
      if (typeof b.noteFallbackExchange === 'function') b.noteFallbackExchange(text, reply);
      return reply;
    } catch (fbErr) {
      this._fallbackActive = false;
      const fbModel = fb.lastModelUsed || fb.models[0];
      this.bot._recordModelStat('amd', fbModel, {
        ok: false, latencyMs: Date.now() - ft0, fallback: true,
        rateLimited: fbErr?.code === 'rate_limit', error: fbErr?.message || String(fbErr),
      });
      this.bot._emitEvent('fallback.error', {
        sessionId: this.id, model: fbModel, error: String(fbErr?.message || fbErr).slice(0, 300),
      });
      this.log.warn(`降级也失败（${preview(String(fbErr?.message || fbErr), 80)}），转原有冷却流程`);
      if (cause) throw cause; // 主模型本轮的错误优先（走原有冷却/退避）
      // 粘性窗口内降级也失败：关掉窗口，抛一个能被冷却流程识别的错误（消息收回队列，不丢）
      this._preferFallbackUntil = 0;
      const err = new Error(`主模型繁忙（HTTP 429），降级模型也失败：${fbErr?.message || fbErr}`);
      err.code = 'rate_limit';
      throw err;
    }
  }

  /**
   * 从这一批消息里找出所有图片。
   *
   * KukeChat 的 `message.created` 里图片**不一定**在 content 里：实测「一句文字 + 一张图」
   * 会拆成两条事件，图片那条 type=image、content 常为空，真正的地址在 metadata 里，
   * 字段名各家实现不一样（url / file_url / image.url / attachments[].url …）。
   * 所以这里做三件事：
   *   1) 解析 content 里的 `<img src>`、Markdown `![](...)`、裸图片链接
   *   2) 递归扫描 metadata（以及可能挂图片的字段），按"键名/类型像图片"收集 URL
   *   3) 相对路径按 Kuke API 地址补全
   *
   * @returns {Array<{url:string, thumb:string, from:string}>}
   */
  _collectImageUrls(batch) {
    const found = new Map(); // url -> {url, thumb, from}
    const base = this.bot.config.kukeApiBase;
    const add = (raw, thumb = '', from = '') => {
      if (!raw || typeof raw !== 'string') return;
      const url = resolveUrl(raw, base);
      if (!url || found.has(url)) return;
      found.set(url, { url, thumb: resolveUrl(thumb, base) || '', from });
    };

    for (const m of batch) {
      const content = String(m.content || '');
      const type = String(m.type || '').toLowerCase();

      // 1) content 里的各种图片写法
      let matched = false;
      for (const mt of content.matchAll(/<(?:img|image|sticker)\b[^>]*?\b(?:src|url)="([^"]+)"/gi)) {
        add(mt[1], '', 'content-tag');
        matched = true;
      }
      for (const mt of content.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)) {
        add(mt[1], '', 'content-md');
        matched = true;
      }
      if (!matched && !content.trim().includes(' ') && isImageUrl(content.trim())) {
        add(content.trim(), '', 'content-url');
        matched = true;
      }
      // type=image 且 content 直接是地址：Kuke 的存储路径常常没有扩展名（/api/v1/uploads/xxx），
      // 只靠后缀判断会漏，这里按类型兜住。
      if (!matched && type === 'image') {
        const naked = content.trim();
        if (/^(https?:\/\/|\/)\S+$/i.test(naked)) {
          add(naked, '', 'content-url');
          matched = true;
        }
      }

      // 2) 递归挖 metadata / attachments 等
      const holders = [m.metadata, m.attachments, m.images, m.image, m.media, m.file,
        m.extra, m.payload, m.data].filter(Boolean);
      for (const holder of holders) {
        for (const hit of scanMediaNodes(holder, type)) add(hit.url, hit.thumb, 'metadata');
      }

      // 3) 一眼看不出图片、但类型就是 image：至少把原始字段留到日志里，方便定位字段名
      if (type === 'image' && !matched && !found.size) {
        this.log.warn(`type=image 但没找到图片地址，原始字段: ${JSON.stringify({ content, metadata: m.metadata }).slice(0, 500)}`);
      }
    }
    return [...found.values()].slice(0, 4); // 一次最多带 4 张，避免请求体过大
  }

  /**
   * 下载群里的图片并准备给当前后端：
   *  - GLM：上传到 chatglm 换成 file_id（GLM 只认先上传得到的 file_id，直接给 URL 会被静默忽略）
   *  - 千问国内版：直接把 {buffer, mime, name} 交给 QianwenBackend，客户端以 data URL 内联发送
   *    （实测 data URL 走 image/url 卡片可被模型看到，省掉千问 OSS 上传/签名）
   *  - 元宝：把公网直链 {url, mime} 交给 YuanbaoBackend，放进 multimedia（元宝服务端自行抓取）
   *
   * Kuke 自己的存储地址需要 Bot 鉴权，裸 fetch 会 401/403 → 带 Authorization。
   */
  async _prepareImages(items) {
    const out = [];
    const prov = this.backend?.provider || 'chatglm';
    const forQianwen = prov === 'qianwen-web';
    const forYuanbao = prov === 'yuanbao-web';
    const forAmd = prov === 'amd';
    const forGlm = prov === 'chatglm';
    for (const item of items) {
      const url = typeof item === 'string' ? item : item.url;
      const thumb = typeof item === 'string' ? '' : item.thumb;
      const candidates = [url, thumb].filter(Boolean);
      let buf = null;
      let used = '';
      let mime = '';
      for (const candidate of candidates) {
        try {
          if (isPrivateUrl(candidate) && !candidate.startsWith(String(this.bot.config.kukeApiBase || 'https://chat-api.kuke.ink'))) {
            this.log.warn(`拒绝下载内网地址图片: ${shorten(candidate)}`);
            continue;
          }
          const res = await fetch(candidate, {
            headers: this._mediaHeaders(candidate),
            signal: AbortSignal.timeout(15000),
          });
          if (!res.ok) {
            this.log.warn(`图片下载失败 ${res.status}: ${shorten(candidate)}`);
            continue;
          }
          buf = Buffer.from(await res.arrayBuffer());
          used = candidate;
          mime = String(res.headers.get('content-type') || '');
          break;
        } catch (e) {
          this.log.warn(`图片下载出错 (${shorten(candidate)}): ${e.message}`);
        }
      }
      if (!buf) continue;
      if (buf.length > 8 * 1024 * 1024) {
        this.log.warn(`图片过大跳过（${(buf.length / 1024 / 1024).toFixed(1)}MB）`);
        continue;
      }
      const baseMime = mime.split(';')[0].trim().toLowerCase();
      if (baseMime && !baseMime.startsWith('image/') && baseMime !== 'application/octet-stream') {
        // 常见于鉴权失败时返回的登录页/错误页，别把它当图片传给模型
        this.log.warn(`下载到的不是图片（${baseMime}）：${shorten(used)}`);
        continue;
      }
      try {
        let name = (() => {
          try {
            return decodeURIComponent(new URL(used).pathname.split('/').pop() || '');
          } catch {
            return '';
          }
        })();
        // Kuke 的图片地址经常没有扩展名，chatglm 上传按文件名猜类型 → 用 content-type 补上
        if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
          const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }[
            mime.split(';')[0].trim().toLowerCase()
          ] || '.png';
          name = `${name || 'image'}${ext}`;
        }
        const imgMime = baseMime.startsWith('image/')
          ? baseMime
          : ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' }[
            (name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || ''
          ] || 'image/png');
        if (forYuanbao) {
          // 元宝：把公网直链交给 YuanbaoWebClient 放进 multimedia
          out.push({ url: used, mime: imgMime, name });
          this.log.info(`图片已备好（元宝 multimedia）: ${name}（${(buf.length / 1024).toFixed(0)}KB, ${shorten(used)}）`);
          continue;
        }
        if (forQianwen || forAmd) {
          // 千问国内版 / AMD 视觉：保留原始字节，由客户端内联成 data URL（image_url）
          out.push({ buffer: buf, mime: imgMime, name, url: used });
          this.log.info(`图片已备好（${forAmd ? 'AMD 视觉内联' : '千问国内版内联'}）: ${name}（${(buf.length / 1024).toFixed(0)}KB, ${shorten(used)}）`);
          continue;
        }
        if (forGlm && this.bot.client) {
          const up = await this.bot.client.uploadFile(buf, name);
          if (up?.file_id) {
            out.push(up);
            this.log.info(`图片已上传 chatglm: ${up.file_id}（${(buf.length / 1024).toFixed(0)}KB, ${shorten(used)}）`);
          } else {
            this.log.warn(`图片上传未返回 file_id: ${JSON.stringify(up).slice(0, 200)}`);
          }
          continue;
        }
        // 其它无视觉通道：标记不支持，后端会提示模型「看不了图，别装看见」
        out.push({ unsupported: true, url: used, mime: imgMime, name });
      } catch (e) {
        this.log.warn('图片准备失败:', e.message);
      }
    }
    this.log.info(`本批带图 ${out.length}/${items.length} 张`);
    return out;
  }

  /** 下载群图片时的请求头：Kuke 域名带 Bot Key，其它带上 UA/Referer 防防盗链 */
  _mediaHeaders(url) {
    const headers = { 'User-Agent': 'Mozilla/5.0 (XCAI bot)' };
    try {
      const host = new URL(url).hostname;
      const apiHost = new URL(this.bot.config.kukeApiBase || 'https://chat-api.kuke.ink').hostname;
      if (host === apiHost || host === 'kuke.ink' || host.endsWith('.kuke.ink')) {
        if (this.bot.config.botKey) headers.Authorization = `Bot ${this.bot.config.botKey}`;
      }
      headers.Referer = `https://${host}/`;
    } catch {}
    return headers;
  }

  /**
   * 模型没有正常输出时的补救（空回复 / 被平台安全策略换成模板道歉）。
   *
   * 思路和真人一致：被人提了莫名其妙的要求，不会突然"掉线不说话"，而是随口怼一句或岔开。
   * 所以先让模型自己重说一遍（告诉它"刚才那条没发出去"这个事实），
   * 还不行才用 assets/兜底回复.txt 里的一句真人话带过。同一会话有冷却，避免刷屏。
   *
   * @returns {Promise<string>} 要发出去的话；'' 表示仍不发言（冷却中或无话术）
   */
  async _recoverGuard() {
    const now = Date.now();
    const cooldown = Number(this.bot.config.guardCooldownMs) || 0;
    if (cooldown > 0 && this.guardAt && now - this.guardAt < cooldown) {
      this.log.debug(`安全兜底冷却中（${Math.round((now - this.guardAt) / 1000)}s / ${Math.round(cooldown / 1000)}s）`);
      return '';
    }
    this.guardAt = now;

    if (this.bot.config.guardRewrite !== false) {
      const notice =
        '（系统提示）你上一条回复没有出现在群里：它要么是空的，要么被平台换成了"非常抱歉 / 无法提供"这类模板道歉。'
        + '现在用你自己的话，一句话回应刚才那个人——拒绝、打岔、调侃都行，别照搬模板，别自称 AI、别解释规则。'
        + '实在不想接就只输出【SILENCE】。';
      try {
        const retry = String(await this._ask(notice, true) || '').trim();
        if (retry && retry !== SILENCE && !isGuardRefusal(retry)) {
          this.log.info('安全拦截后模型自行改写:', retry);
          return retry;
        }
      } catch (e) {
        this.log.debug('安全拦截改写失败:', e.message);
      }
    }

    const lines = this.bot.fallbackLines || [];
    if (!lines.length) return '';
    this.guardIndex = (this.guardIndex + 1) % lines.length; // 轮换，避免每次一模一样
    const line = lines[this.guardIndex];
    this.log.info('安全拦截兜底:', line);
    return line;
  }
}

/** 归一化文本，用于"是不是在复读自己"的比较（去空白/标点/大小写） */
export function normalizeForCompare(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .slice(0, 200);
}

/**
 * 清洗模型给出的工具调用参数。
 * 实测模型会在工具调用后面补 【SILENCE】、或者把它想象中的"结果：…"也写进去，
 * 这些都会变成 Python 语法错误，必须剥掉。
 */
/** 工具执行器对未知工具的统一返回，形如 `<未定义的工具“:[>xxx”>` */
export function isUnknownToolResult(result) {
  return /^<未定义的工具/.test(String(result ?? '').trim());
}

export function sanitizeToolCall(raw) {
  let s = String(raw ?? '');
  s = s.split('【SILENCE】')[0];                         // 去掉沉默标记及其后内容
  // 模型会把"说完了/分条"标记也写进工具参数（实测 :[>thinkingmax<done/> 连错 3 轮）
  s = s.replace(DONE_TOKEN, '').replace(BUBBLE_BREAK, ' ');
  s = s.replace(/```[a-zA-Z]*\s*\n?/g, '').replace(/```/g, ''); // 去掉代码围栏
  s = s
    .split('\n')
    // 去掉模型脑补的"结果：/工具：/response:/output:"这类行（中英文都见过）
    .filter((line) => !/^\s*(结果|工具|输出|response|output|result)\s*[:：]/i.test(line))
    .filter((line) => !/^\s*(response|output|result)\s*$/i.test(line))
    .join('\n');
  return `:[>${s.trim()}`;
}

/**
 * 判断一条 message.created 是不是平台系统提示（如"cin 添加了机器人 XCAI"）。
 * 这类消息不能当普通聊天丢给 GLM，否则入群会被处理两遍。
 */
export function isSystemNotice(content) {
  return /(添加了机器人|移除了机器人|移出.*机器人|加入了群聊|退出了群聊|撤回了一条消息)/.test(String(content || ''));
}

/**
 * 把一段文本按 Markdown 图片 `![alt](url)` 拆成有序片段：
 * [{type:'text', text}, {type:'image', url, alt}, ...]。用于出站把图片转成真正的图片消息。
 */
export function parseMarkdownImageSegments(text) {
  const s = String(text ?? '');
  const re = /!\[([^\]]*)\]\(\s*(https?:\/\/[^)\s]+)\s*\)/gi;
  const out = [];
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    const before = s.slice(last, m.index);
    if (before.trim()) out.push({ type: 'text', text: before });
    out.push({ type: 'image', url: m[2], alt: m[1] || '' });
    last = re.lastIndex;
  }
  const tail = s.slice(last);
  if (tail.trim()) out.push({ type: 'text', text: tail });
  if (!out.length && s.trim()) out.push({ type: 'text', text: s });
  return out;
}

/**
 * 按 ":[>" 切分模型回复，模拟 Scratch: strmani.split(reply, ":[>")
 * 返回 ["前置正文", "工具1", "工具2", ...]（每个工具块到下一个 :[> 前）
 */
export function splitByToolMarker(text) {
  if (!text) return [''];
  const parts = String(text).split(':[' + '>'); // 避免源码里出现标记影响解析
  return parts.map((p) => p.trimEnd());
}


/** 从字符串开头取最多 n 个“参数词”（支持引号包住空格；引号不剥，交给工具自己清） */
function takeArgTokens(str, n) {
  let s = String(str ?? '').replace(/^\s+/, '');
  let taken = '';
  for (let i = 0; i < n; i += 1) {
    if (!s) break;
    const q = s[0];
    if (q === '"' || q === "'" || q === '“' || q === '「') {
      const close = q === '“' ? '”' : q === '「' ? '」' : q;
      const end = s.indexOf(close, 1);
      const tok = end > 0 ? s.slice(0, end + 1) : s.split(/\s/)[0];
      taken += (taken ? ' ' : '') + tok;
      s = end > 0 ? s.slice(end + 1) : s.slice(tok.length);
    } else {
      const m = s.match(/^(\S+)/);
      if (!m) break;
      taken += (taken ? ' ' : '') + m[1];
      s = s.slice(m[0].length);
    }
    s = s.replace(/^\s+/, '');
  }
  return { taken, rest: s };
}

/** 解析 search 类型后面的关键词：只吃关键词本身，后面接的“我看看/等我搜完”留给文字块 */
function splitSearchLine(str) {
  let s = String(str ?? '').replace(/^\s+/, '');
  const typeRe = /^(聊天记录|账号等级|站公告|作品评论|作品详情|推荐作者|动态详情|排行榜|创作者|大佬|机器人|作品|群表情|用户|成员|群|消息|动态|话题|组队|学生|帖子|表情|星球|热词|社区|上下文|精华|公告|任务|收藏|礼物|商品|签到|文件)[:：\s]*/;
  const tm = s.match(typeRe);
  const prefix = tm ? tm[0] : '';
  const type = tm ? tm[1] : '';
  s = tm ? s.slice(tm[0].length) : s;
  if (!s) return { arg: prefix.trimEnd(), rest: '' };
  // 作品作者:昵称 / 作者:昵称 / 精选 / 潜力：整个关键词部分作为一个参数（带空格的昵称用引号）
  if (/^(?:作品)?作者[:：]/.test(s)) {
    const head = s.match(/^(?:作品)?作者[:：]\s*/)[0];
    const { taken, rest } = takeArgTokens(s.slice(head.length), 1);
    return { arg: `${prefix}${head}${taken}`, rest };
  }
  const first = s.match(/^(\S+)/)?.[1] || '';
  if (/^(?:精选|潜力|优秀|新作)$/.test(first)) return { arg: `${prefix}${first}`, rest: s.slice(first.length).trimStart() };
  // 消息搜索常用多 token：`图片: 关键词 @643` / `@643 关键词` / `头像 @643`
  let count = 1;
  if (type === '消息') {
    if (/^(?:图片|图|表情|语音|链接|文本)[:：]?$/.test(first)) count += 1; // 类别前缀后还要关键词
    // 再加一个 @发送者 参数
    const { taken: t1, rest: r1 } = takeArgTokens(s, count);
    let arg = `${prefix}${t1}`;
    let rest = r1;
    for (let k = 0; k < 2; k += 1) {
      const at = rest.match(/^[@＠]\S+/);
      if (!at) break;
      // 如果开头已经是 @发送者 且后面还有非 @ 词，把它当关键词也吃进来
      arg += ` ${at[0]}`;
      rest = rest.slice(at[0].length).trimStart();
      // 只有「@发送者 关键词」这种 @ 开头的写法才把后面第一词当关键词；
      // 「关键词 @发送者」时 @ 后面的词是正文（如 `头像 @643 等我搜完`）
      if (k === 0 && /^[@＠]/.test(first)) {
        const kw = rest.match(/^(\S+)/);
        if (kw && !/^[@＠]/.test(kw[1])) { arg += ` ${kw[1]}`; rest = rest.slice(kw[1].length).trimStart(); }
      }
    }
    return { arg, rest };
  }
  const { taken, rest } = takeArgTokens(s, 1);
  return { arg: `${prefix}${taken}`, rest };
}

/**
 * 把模型回复拆成有序块：文字块和工具块交错。
 * 关键点：
 *  - 工具参数只吃该工具需要的 token（或一行），后面紧跟的正文/解释不会再被吞进参数；
 *  - 文字块保留原顺序，调用方按顺序先发文字 → 执行工具 → 再发下一段文字；
 *  - 支持同一行多个工具、带空格的 search 关键词（引号）、`:[>thinkingdeep` 黏连写法。
 * @returns {Array<{type:'text',text:string}|{type:'tool',name:string,arg:string}>}
 */
export function parseReplyBlocks(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  if (!raw.trim()) return [];
  const blocks = [];
  const re = /:\[>/g;
  const marks = [];
  let m;
  while ((m = re.exec(raw))) marks.push(m.index);
  if (!marks.length) return [{ type: 'text', text: raw.trim() }];
  const pushText = (t) => { const x = String(t ?? '').replace(/^\n+|\n+$/g, '').trim(); if (x) blocks.push({ type: 'text', text: x }); };
  pushText(raw.slice(0, marks[0]));
  for (let i = 0; i < marks.length; i += 1) {
    const from = marks[i] + 3; // skip :[>
    const to = i + 1 < marks.length ? marks[i + 1] : raw.length;
    const segment = raw.slice(from, to);
    // 先按已知工具名最长前缀匹配（模型常把工具名和参数连写成 :[>sendImagehttps://... / :[>react1573643）
    const KNOWN = ['getOnlineUsers', 'sendSticker', 'groupInfo', 'sendImage', 'runPython', 'thinking', 'getTime', 'message', 'unreact', 'members', 'history', 'stickers', 'search', 'quote', 'recall', 'review', 'avatar', 'files', 'mute', 'user', 'kick', 'edit', 'react', 'ccw'];
    const hit = KNOWN.find((n) => segment.toLowerCase().startsWith(n.toLowerCase()));
    let name = '';
    let after = '';
    if (hit) {
      name = hit;
      after = segment.slice(hit.length);
    } else {
      const nm = segment.match(/^([A-Za-z]+)/);
      if (!nm) { pushText(raw.slice(marks[i], to)); continue; }
      name = nm[1];
      after = segment.slice(nm[1].length);
    }
    // `:[>thinkingdeep` 黏连写法 → 工具名 thinking，参数 deep
    if (/^thinking(fast|deep|max)$/i.test(name)) {
      after = name.slice(8) + after;
      name = 'thinking';
    }
    const nl = after.indexOf('\n');
    const firstLine = nl >= 0 ? after.slice(0, nl) : after;
    const tailLines = nl >= 0 ? after.slice(nl + 1) : '';
    const lower = name.toLowerCase();
    let arg = '';
    let restText = '';
    if (lower === 'runpython') {
      arg = after;
    } else if (lower === 'search') {
      const r = splitSearchLine(firstLine);
      arg = r.arg;
      restText = [r.rest, tailLines].filter((x) => String(x || '').trim() !== '').join('\n');
    } else if (lower === 'quote' || lower === 'edit') {
      arg = firstLine;
      restText = tailLines;
    } else if (['gettime', 'groupinfo', 'getonlineusers', 'members'].includes(lower)) {
      restText = [firstLine, tailLines].filter((x) => String(x || '').trim() !== '').join('\n');
    } else {
      const n = ['react', 'unreact', 'mute', 'review'].includes(lower) ? 2 : (['recall', 'history', 'user', 'avatar', 'ccw', 'files', 'stickers', 'sendimage', 'sendsticker', 'thinking', 'message', 'kick'].includes(lower) ? 1 : 1);
      const r = takeArgTokens(firstLine, n);
      // 工具名自带的连写（如 :[>react1573643👍）没有空格时，takeArgTokens 会整个当一个 token；
      // react 正常写法是「ID 表情」有空格的，交给工具自己解析
      arg = r.taken;
      restText = [r.rest, tailLines].filter((x) => String(x || '').trim() !== '').join('\n');
    }
    arg = String(arg ?? '').replace(/\s+$/, '');
    blocks.push({ type: 'tool', name, arg });
    if (restText) pushText(restText);
  }
  return blocks;
}
