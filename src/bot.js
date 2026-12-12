import { loadConfig, loadSystemPrompt, loadToolDefinitions, promptFingerprint, loadFallbackLines, loadPromoText, loadRateLimitLines } from './config.js';
import { createBackend, GLMBackend, normalizeThinkingLevel } from './ai.js';
import { OpenAICompatClient } from './openai-compat.js';
import { createToolRunner } from './tools.js';
import { createLogger, preview, shortId } from './logger.js';
import { isGuardRefusal, humanizeMessageContent, cleanOutgoingText } from './format.js';

const RATE_LIMIT_RE = /10061|\b429\b|请求过于频繁/;
const SILENCE = '【SILENCE】';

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
]);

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
    // 所有群会话共享一个 GLM 客户端（同一凭证池，避免每群各自 refresh）
    this.client = GLMBackend.createClient(this.config);
    this.state = { lastIds: {}, sessions: {} };
    this.toolRunner = createToolRunner({
      getOnlineUsers: () => this.driver?.getOnlineUsers?.() ?? '[]',
      getGroupInfo: (cid) => this.driver?.getConversationContext?.(cid) ?? null,
      getMembers: (cid) => this.driver?.getMembers?.(cid) ?? [],
      runPythonTimeout: 2000,
      timezone: this.config.timezone,
    });
    // 主对话限流降级通道（可选）：任意 OpenAI 兼容服务商（DeepSeek/豆包方舟/智谱…），
    // 配 XCAI_FALLBACK_BASE + XCAI_FALLBACK_KEY 才启用
    this.fallback = this.config.fallbackKey && this.config.fallbackBase
      ? new OpenAICompatClient({
        apiKey: this.config.fallbackKey,
        base: this.config.fallbackBase,
        models: this.config.fallbackModels,
        timeout: Number(this.config.fallbackTimeout) || 20000,
        fetchImpl: this.config.fetchImpl,
        log: (...a) => this.log.warn('[降级]', ...a),
      })
      : null;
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
  }

  /** 每个群一个独立 Session；重启后按状态文件续接同一个 GLM 会话 */
  getSession(conversationId) {
    if (!this.sessions.has(conversationId)) {
      const saved = this.state?.sessions?.[conversationId] || {};
      // 有 id 就续接——**不要**因为提示词改过就丢掉会话（那等于每次改设定都清空记忆）。
      // 提示词变了只影响"要不要补发一份新设定"，会话本身继续用。
      const resumeId = saved.glmConversationId || '';
      const promptChanged = Boolean(resumeId && saved.promptHash && saved.promptHash !== this.promptHash);
      const think = saved.thinking || this.config.thinking;
      this.log.info(
        `群 ${conversationId} ⇄ GLM ${resumeId ? shortId(resumeId) : '（新建）'}`
        + ` · 模型 ${this.config.model} · 思考 ${think}`
        + (promptChanged ? ' · 提示词已更新，下轮补发设定' : '')
        + (resumeId ? '' : ' · 首轮会注入完整设定'),
      );
      // 传副本：避免后端降级时改到全局配置
      const backend = createBackend(
        { ...this.config, thinking: think, resumeConversationId: resumeId, promptChanged },
        (...a) => this.log.info(`群 ${conversationId}`, ...a),
      );
      backend.setClient(this.client);
      const s = new Session(conversationId, backend, this);
      this.sessions.set(conversationId, s);
      return s;
    }
    this.log.debug(`复用已加载的群会话 ${conversationId}`);
    return this.sessions.get(conversationId);
  }

  /** 缓存：conversationId -> 是否群聊（title 非空）。个人会话不建 GLM 会话 */
  async _isGroupChat(conversationId) {
    if (this._groupCache === undefined) this._groupCache = new Map();
    if (this._groupCache.has(conversationId)) return this._groupCache.get(conversationId);
    let title = '';
    try { title = await this.driver?.getGroupTitle?.(conversationId) ?? ''; } catch {}
    const isGroup = Boolean(title);
    this._groupCache.set(conversationId, isGroup);
    return isGroup;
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

    this.log.group(`事件 ${eventType} · 会话 ${conversationId}`);

    // 自己发的消息被回推时忽略（避免自问自答）
    if (event.sender_id != null && this.driver?.botUserId != null
      && Number(event.sender_id) === Number(this.driver.botUserId)) {
      this.log.debug('忽略机器人自己的消息');
      this.log.groupEnd();
      return;
    }

    if (eventType === 'bot.removed' || eventType === 'group.member.removed') {
      this.sessions.delete(conversationId);
      this._groupCache?.delete(conversationId);
      this.log.info(`机器人被移出会话 ${conversationId}，已卸载会话状态`);
      this.log.groupEnd();
      return;
    }

    // 消息被撤回：自己刚发的被撤了就别接着自我续发了（否则对着空气连发）
    if (eventType === 'message.recalled' || eventType === 'message.deleted') {
      const session = this.sessions.get(conversationId);
      const byBot = event.sender_id != null && this.driver?.botUserId != null
        && Number(event.sender_id) === Number(this.driver.botUserId);
      this.log.info(`消息被撤回${byBot ? '（自己发的，停止续发）' : ''}`);
      if (session && byBot) {
        session.pending = session.pending.filter((m) => !m._echo);
        session.chain = { count: 0, startedAt: 0, recent: [] };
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

    // 群聊：安装/被邀请入群事件 → 主动打招呼；消息事件 → 交给 GLM
    if (INSTALL_EVENTS.has(eventType)) {
      await this._greetGroup(conversationId, event.conversation?.title || event.title || event.group_name || '');
      this.log.groupEnd();
      return;
    }
    // 群友进群：服务端推 group.member.joined——包装成系统事件，让模型自己决定要不要打招呼
    if (eventType === 'group.member.joined') {
      // 事件只有 user_id，昵称查一下用户资料（查不到就用 id 占位）
      let who = `用户${event.user_id ?? '?'}`;
      if (event.user_id != null) {
        try {
          const u = await this.driver?.getUser?.(event.user_id);
          who = u?.user?.nickname || u?.user?.username || u?.nickname || who;
        } catch { /* 查不到就占位 */ }
      }
      const session = this.getSession(conversationId);
      await session.enqueue({
        id: `joined-${event.user_id ?? Date.now()}-${Date.now()}`,
        conversation_id: conversationId,
        sender_display_name: who,
        content: `<系统事件>${who} 刚刚加入了本群。可以像真人一样打个招呼（一句话就够），也可以选择不说（输出 【SILENCE】）。别提"系统事件"。</系统事件>`,
        metadata: {},
        _interaction: true,
      });
      this.log.info(`群友进群 ${who}(#${event.user_id ?? '?'})，已交给模型决定是否打招呼`);
      this.log.groupEnd();
      return;
    }
    // 表情回应/角色变动/禁言变动：记日志即可——每次点赞都喂模型会烧请求还容易话痨
    if (eventType === 'message.reaction.updated' || eventType === 'group.member.role_updated'
      || eventType === 'group.member.mute_updated' || eventType === 'group.member.left') {
      this.log.info(`群事件 ${eventType} · ${preview(JSON.stringify(event), 140)}`);
      this.log.groupEnd();
      return;
    }

    // 按钮交互：群友点了机器人消息里的按钮/链接，把"谁点了什么"当作系统事件交给模型
    if (eventType === 'message.interaction') {      const session = this.getSession(conversationId);
      const label = String(event.label || event.action_id || event.component_id || '?').slice(0, 80);
      const who = String(event.user_name || `用户${event.user_id ?? '?'}`);
      const verb = event.action === 'input' ? '通过按钮填写了' : '点击了';
      const value = event.value ? `，按钮携带的值是「${String(event.value).slice(0, 120)}」` : '';
      await session.enqueue({
        id: `interaction-${event.message_id ?? Date.now()}-${Date.now()}`,
        conversation_id: conversationId,
        sender_display_name: who,
        content: `<系统事件>${who} ${verb}你发的按钮「${label}」${value}。自然地回应这件事，别提"系统事件"三个字。</系统事件>`,
        metadata: {},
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
      this.state = JSON.parse(text);
    } catch { /* 首次运行无状态文件 */ }
  }

  async saveState() {
    try {
      const { writeFile, mkdir } = await import('node:fs/promises');
      const { dirname } = await import('node:path');
      // 注意：要先继承已落盘的 sessions，再覆盖内存里的。
      // 否则"进程刚起、某个群还没建 Session，但私聊宣传先触发了一次 saveState"时，
      // 会把其它群已保存的 glmConversationId 全冲掉（重启就变成新会话）。
      const sessions = { ...(this.state.sessions || {}) };
      for (const [id, s] of this.sessions) {
        sessions[id] = {
          ...(sessions[id] || {}),
          messageCount: s.messageCount,
          createdAt: s.createdAt,
          promptHash: this.promptHash,
          // 关键：记住 GLM 会话 id，重启后继续用同一个会话
          glmConversationId: s.backend?.conversationId || '',
          // 每个群自己的思考强度（模型可通过 :[>thinking 调整）
          thinking: s.backend?.thinking || '',
        };
      }
      const state = {
        lastIds: this.state.lastIds || {},
        // 私聊宣传已发记录：重启后不再重发
        welcomed: this.state.welcomed || {},
        promptHash: this.promptHash,
        sessions,
        updatedAt: new Date().toISOString(),
      };
      // 目录可能还不存在（首次运行 / 新容器），必须先建
      await mkdir(dirname(this.config.stateFile), { recursive: true });
      await writeFile(this.config.stateFile, JSON.stringify(state, null, 2), 'utf8');
    } catch (e) {
      this.log.warn('保存状态失败:', e.message);
    }
  }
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
    // 限流：冷却期间不打接口，消息攒着，等恢复了整批补喂
    this._rateLimitedUntil = 0;
    this._retryTimer = null;
    this._noticeAt = 0;
    this._offlineNotices = [];
    this._downtimeCount = 0;
    // 消息合并窗口（见 enqueue）：同一波消息攒齐后再统一交给模型
    this._batchTimer = null;
    this._batchStartedAt = 0;
    this._batchWaiters = [];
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
          // 带 #id：react 工具点表情要用它
          return `#${m.id} ${t} ${isMe ? this.bot.config.name : name}：${body}`;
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
    this.log.info(`思考强度 ${before} → ${level}（仅本群；推理过程不会发到群里）`);
    try { await this.bot.saveState(); } catch {}
    return { ok: true, before, level };
  }

  /** 每条群消息都交给模型（由提示词决定说不说、说完要不要自己再补一条） */
  async enqueue(event) {
    if (!event._echo) {
      // 真人说话 → 自主续发链路重新计数
      this.chain = { count: 0, startedAt: 0, recent: [] };
    }
    this.pending.push(event);
    this.bot.state.lastIds[this.id] = event.id;

    // 「一句话 + 一张图」在 Kuke 是两条独立事件（文字一条、type=image 一条），
    // 而且几乎同时到。如果第一条就立刻开跑，图片那条只能落在下一轮，
    // 模型就会说"图没收到"（真实踩过）。所以等一小会儿，把同一波消息并成一轮。
    const wait = Number(this.bot.config.batchMs) || 0;
    if (wait > 0 && !this.processing) {
      const now = Date.now();
      if (!this._batchStartedAt) this._batchStartedAt = now;
      // 防饿死：同一波最多等 3 个窗口，之后再怎么来也先处理
      const remain = Math.max(0, Math.min(wait, this._batchStartedAt + wait * 3 - now));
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
  async _send(rawText) {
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
        const finalText = renderNowTokens(mentions[i], this.bot.config.timezone);
        // 侦测"凭记忆写的钟点"（HH:MM(:SS)）：模型该用 <now/> 而没用时，日志里直接点名
        if (/\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/.test(finalText) && !mentions[i].includes('<now')) {
          this.log.warn(`疑似编造时间（该用 <now/>）：${preview(finalText, 80)}`);
        }
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.bot.driver.sendMessage(this.id, this._decorate(finalText));
          sentTexts.push(finalText);
          sentCount += 1;
        } catch (e) {
          // 一条发失败不能把整串气泡都带走（真机上就因为一次 fetch failed 丢了后面所有消息）
          this.log.warn(`第 ${sentCount + 1} 条发送失败，跳过继续：${String(e.message).slice(0, 100)}`);
        }
      }
    }
    if (sentCount === 0) return;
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

    const limit = Number(this.bot.config.echoLimit) || 6;
    const windowMs = Number(this.bot.config.echoWindowMs) || 0; // 0 = 不限

    if (this.chain.count === 0) this.chain.startedAt = Date.now();
    this.chain.count += 1;
    this.chain.recent.push(normalizeForCompare(spoken));
    if (this.chain.recent.length > 3) this.chain.recent.shift();

    if (this.chain.count >= limit) {
      this.log.info(`连续发言 ${this.chain.count} 条已达上限 ${limit}，停止自主续发`);
      return;
    }
    if (windowMs > 0 && this.chain.startedAt && Date.now() - this.chain.startedAt > windowMs) {
      this.log.info(`自主续发已持续 ${Math.round((Date.now() - this.chain.startedAt) / 1000)}s，超时停止`);
      return;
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
    if (t?.messageId) s = s.replace(/<quote\s*\/?>/gi, `<quote id="${t.messageId}"/>`);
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
        this._rateLimitedUntil = Date.now() + this._cooldownMs();
        this.log.warn(`入群招呼被限流，${Math.round(this._cooldownMs() / 1000)}s 后重试`);
        const timer = setTimeout(() => this.greet(groupTitle), this._cooldownMs());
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
        if (ctx) this.backend.setGroupContext?.(ctx);
      } catch {}
      // 只在这里拉一次历史：GLM 首轮随系统提示词一起发，之后由 GLM 会话自己维护上下文
      try {
        const history = await this.bot.driver?.getMessages?.(this.id, this.bot.config.historyLimit);
        if (Array.isArray(history) && history.length) this.backend.setHistoryFromMessages(history);
      } catch {}
      this.initialized = true;
    })();
    return this._initPromise;
  }

  /** 限流冷却时长（ms） */
  _cooldownMs() {
    return Number(this.bot.config.rateLimitCooldownMs) || 60000;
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
    const now = Date.now();
    if (this._noticeAt && now - this._noticeAt < this._cooldownMs()) {
      this.log.debug('限流提示冷却中，本次不重复发');
      return;
    }
    this._noticeAt = now;
    const lines = loadRateLimitLines();
    const line = lines[Math.floor(Math.random() * lines.length)] || lines[0];
    // 加个前缀标识，群里一眼能认出这是"机器人缓一下"的插播，不是正常回复
    const marked = `⏳ ${line}`;
    try {
      await this.bot.driver.sendMessage(this.id, marked);
      this._offlineNotices.push(line);
      this.log.warn(`已在群里提示限流："${line}"`);
    } catch (e) {
      this.log.warn('限流提示发送失败:', e.message);
    }
  }

  /** 主循环的一次迭代 */
  async processPending() {
    if (this.processing || this.pending.length === 0) return;
    // 限流冷却期内先不打接口：消息留在 pending，冷却结束由 _scheduleRetry 统一补
    if (this._rateLimitedUntil > Date.now()) {
      this._scheduleRetry();
      return;
    }
    this.processing = true;
    let batch = [];
    try {
      await this._ensureInitialized();

      // 1) 攒消息：Scratch 的 repeat(有新消息) 把数据数组拼成 "用户名：内容\n\n"
      batch = this.pending.splice(0);
      // 这一批里有没有真人消息？只有回声（自己刚说的话）时，空回复=说完了，不能兜底凑话
      const hasRealMessage = batch.some((m) => !m._echo);
      // 记下"这一轮在跟谁、回哪条"：模型写 <quote/> / <at/> 时自动补 id
      const lastReal = [...batch].reverse().find((m) => !m._echo);
      if (lastReal) {
        this.replyTo = {
          messageId: lastReal.id,
          userId: lastReal.sender_id,
          name: lastReal.sender_display_name,
        };
      }
      let question = '';
      for (const msg of batch) {
        const name = msg.sender_display_name || msg.sender?.nickname || '?';
        question += `${name}：${humanizeMessageContent(msg)}\n\n`;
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
      this._rateLimitedUntil = 0; // 成功一次就解除冷却
      this.log.info(`← GLM ${((Date.now() - t0) / 1000).toFixed(1)}s · ${String(answer).length} 字 · ${preview(answer, 140)}`);

      // 3) 工具调用循环（Scratch: repeatUntil(size(分词) < 2)）
      // 原版每轮开头先判断分词长度：<2 时整个循环体都不执行，最终回复只发一次。
      let rounds = 0;
      let lastFailedCmd = '';
      while (rounds < this.bot.config.maxToolRounds) {
        const segments = splitByToolMarker(answer);
        this.log.debug('回复分词:', JSON.stringify(segments));
        if (segments.length < 2) break;

        // 3a) 标记前的正文先发出去（Scratch: 分词[1] != "" -> botSendMessage）
        const lead = segments[0];
        if (lead && lead.trim() && lead.trim() !== SILENCE) {
          await this._send(lead.trim());
        }

        // 3b) 执行工具：Scratch 里 call["ai.调用工具"](`:[>${分词[1]}`) 会重新拼回 ":[>" 前缀
        // 模型常在工具调用后面补一句 【SILENCE】 或把"结果："也写进来，必须先清洗
        const toolCmd = sanitizeToolCall(segments[1]);

        const toolName = toolCmd.replace(/^:\[>/, '').split(/[\s{[(]/)[0] || '?';
        const toolArg = toolCmd.replace(/^:\[>/, '').slice(toolName.length);

        // thinking 是"旋钮"工具，模型爱把正文写在工具后面（实测：
        // ":[>thinkingdeep 算完了，最大公约数是 3。辗转相除…"）——那段正文会被当成
        // 工具参数吞掉，续问后模型又 SILENCE，答案整条发不出去。这里把档位拆出来，
        // 剩下的当回复正文直接进发送流程，还省掉一次续问请求。
        if (/^thinking(fast|deep|max)?$/.test(toolName)) {
          const m = toolArg.match(/^\s*(fast|deep|max)\b/i);
          const level = (m?.[1] || toolName.match(/(fast|deep|max)$/)?.[1] || '').toLowerCase();
          const rest = (m ? toolArg.slice(m[0].length) : toolArg).trim();
          if (level) {
            this.setThinking(level);
            this.log.info(`⚙ thinking → ${level}${rest ? ' · 附带正文' : ''}`);
          }
          if (rest && rest !== SILENCE) {
            answer = rest; // 正文已在手，直接进最终回复流程
            break;
          }
          if (!level) {
            // 没档位也没正文：让模型重说（正常工具回填路径）
            answer = await this._ask(`工具：${toolCmd}\n结果：Error: thinking 需要 fast/deep/max 之一（如 :[>thinkingdeep）\n\n`, true);
            rounds += 1;
            continue;
          }
          // 有档位没正文：调档完成，问模型接下来说什么
          answer = await this._ask(`工具：${toolCmd}\n结果：思考强度已设为 ${level}\n\n`, true);
          rounds += 1;
          continue;
        }

        this.log.info(`⚙ 工具 ${toolName}${toolArg.trim() ? ` 参数=${preview(toolArg, 60)}` : ''}`);
        const toolStart = Date.now();
        const result = await this.bot.toolRunner.run(toolCmd, {
          conversationId: this.id,
          botUserId: this.bot.driver?.botUserId,
          botName: this.bot.config.name,
          setThinking: (level) => this.setThinking(level),
          getHistory: (n) => this.getRecentMessages(n),
          toggleReaction: (messageId, emoji) => this.bot.driver?.toggleReaction?.(this.id, messageId, emoji),
          sendImageFromUrl: (url) => this.bot.driver?.sendImageFromUrl?.(this.id, url),
          getUser: (userId) => this.bot.driver?.getUser?.(userId),
          muteMember: (userId, opts) => this.bot.driver?.muteMember?.(this.id, userId, opts),
          kickMember: (userId) => this.bot.driver?.removeMember?.(this.id, userId),
          listJoinRequests: () => this.bot.driver?.getJoinRequests?.(this.id, { pendingOnly: true }),
          reviewJoinRequest: (requestId, approved) => this.bot.driver?.reviewJoinRequest?.(requestId, approved),
        });
        this.log.info(`⚙ 结果 ${toolName} ${Date.now() - toolStart}ms · ${preview(result, 160)}`);

        // 同一个工具、同样的错误连续来两次 → 模型卡死了，别再拿请求去撞墙
        // （实测 :[>thinkingmax<done/> 连错 3 轮，白白烧掉 3 次请求）
        if (/^<未定义的工具|^Error:/.test(String(result).trim())) {
          if (toolCmd === lastFailedCmd) {
            this.log.warn(`工具 ${toolName} 连续失败两次，停止重试（避免一直烧请求），本轮到这里`);
            break;
          }
          lastFailedCmd = toolCmd;
        } else {
          lastFailedCmd = '';
        }

        // 工具名不存在（模型自己编了 retrieve/search/JSON 参数之类）：
        // 明确告诉它"未定义"，同时把完整工具清单再发一遍——它照着自己记的发明语法，
        // 只回一句"未定义"往往还会接着瞎猜。
        let toolContext = `工具：${toolCmd}\n结果：${result}\n\n`;
        if (isUnknownToolResult(result)) {
          this.log.warn('模型调用了未定义的工具，已把完整工具清单重新发一遍');
          toolContext = [
            `（系统）${result}`,
            '你写的那条不是有效工具调用。工具名必须与下面清单完全一致，不能自己发明，也不要在工具名后面加 JSON/括号参数。',
            '如果这件事本来不需要工具，就直接用自然语言回答，不要输出任何 :[> 标记。',
            '',
            '完整工具清单：',
            this.bot.toolDefinitions,
            '',
            `错误详情：${String(result)}`,
            '',
          ].join('\n');
        }
        t0 = Date.now();
        answer = await this._ask(toolContext, true);
        this.log.info(`← GLM 续问 ${((Date.now() - t0) / 1000).toFixed(1)}s · ${String(answer).length} 字 · ${preview(answer, 120)}`);
        rounds += 1;
      }
      if (rounds >= this.bot.config.maxToolRounds) {
        this.log.warn(`工具调用达到上限 ${this.bot.config.maxToolRounds}，停止本轮`);
      }

      // 4) 最终回复。
      //    【SILENCE】→ 正常沉默；空回复/模板道歉 → 只有在"确实有新真人消息"时才兜底。
      //    回声轮（我们自己刚说的话）拿到空正文，就是模型不想接着说，属于正常收尾，
      //    如果这时也去兜底，就会出现"机器人自言自语"（真实踩过这个坑）。
      let finalText = answer.trim();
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
        if (sentText) this.log.info(`✓ 发出 ${sentText.length} 字 · ${preview(sentText, 220)}`);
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
      if (/10061|\b429\b|请求过于频繁/.test(msg)) {
        // 关键：这一批消息还没被模型看到 → 原样放回队列，恢复后一起补喂
        this.pending.unshift(...batch);
        this._downtimeCount += batch.filter((m) => !m._echo).length;
        this._rateLimitedUntil = Date.now() + this._cooldownMs();
        this.log.warn(`chatglm 限流：${batch.length} 条消息已收回队列，${Math.round(this._cooldownMs() / 1000)}s 后重试 · ${preview(msg, 100)}`);
        // 收回去的如果全是自己的回声续发，没必要在群里喊"缓一下"——
        // 真人不会为自己没说完的话向群里道歉；等冷却结束静默补发即可。
        const hasRealMsg = this.pending.some((m) => !m._echo);
        if (hasRealMsg) {
          await this._notifyRateLimited();
        } else {
          this.log.info('收回的都是回声续发，静默冷却（不群内提示）');
          // 纯续发也不用等满 60s：几秒后补上就行，别让第二句气泡迟到一分钟
          this._rateLimitedUntil = Date.now() + Math.min(this._cooldownMs(), 8000);
        }
        this._scheduleRetry();
      } else if (/4016|40102|40103|token/i.test(msg)) {
        this.log.error(`GLM 凭证失效，需要重新导入 refresh_token：${preview(msg, 160)}`);
      } else {
        this.log.error('处理消息出错:', e.stack || msg);
      }
    } finally {
      this.processing = false;
      // 处理期间若又来了新消息，继续处理（Scratch 主循环下一帧会看到）；
      // 但限流冷却期内不能立刻重试，否则只会一串 429 打过去。
      if (this.pending.length) {
        if (this._rateLimitedUntil > Date.now()) this._scheduleRetry();
        else await this.processPending();
      }
    }
  }

  async _ask(text, skipWorldUpdate, options = {}) {
    // GLM 会话自带上下文，不再每轮重新注入群聊历史（skipWorldUpdate 仅保留以兼容原调用签名）
    try {
      return await this.backend.ask(text, options);
    } catch (e) {
      // 主对话限流（429/10061）→ 有降级通道就用免费模型顶一轮，群里无感知；
      // 降级也失败则把原错误抛回去，走原有的"收回队列 + 冷却补喂"流程（不丢消息）。
      const fb = this.bot.fallback;
      if (fb?.available && RATE_LIMIT_RE.test(String(e.message || e))) {
        this.log.warn(`主模型限流（${preview(String(e.message), 80)}），降级到备用通道 ${fb.models.join('→')} 顶一轮`);
        let history = [];
        try { history = await this.getRecentMessages(20); } catch { /* 拿不到历史就裸奔 */ }
        try {
          const t0 = Date.now();
          // 主轮（真人消息在队列）必须回应；回声轮保持 SILENCE 规则
          const reply = await fb.chat(this.backend.composeFallbackMessages(text, { history, allowSilence: skipWorldUpdate }));
          this.log.info(`← 降级 ${fb.lastModelUsed || fb.models[0]} ${((Date.now() - t0) / 1000).toFixed(1)}s · ${String(reply).length} 字 · ${preview(reply, 100)}`);
          // 记下来，下一轮主模型恢复时把这段语境补回去（防失忆）
          this.backend.noteFallbackExchange(text, reply);
          return reply;
        } catch (fbErr) {
          this.log.warn(`降级也失败（${preview(String(fbErr.message), 80)}），转原有冷却流程`);
          throw e;
        }
      }
      throw e;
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
   * 下载群里的图片并上传到 chatglm，换成 GLM 能吃的 file_id。
   * GLM 只认「先上传得到的 file_id」，直接给 URL 会被静默忽略（已实测）。
   *
   * Kuke 自己的存储地址需要 Bot 鉴权，裸 fetch 会 401/403 → 带 Authorization。
   */
  async _prepareImages(items) {
    const out = [];
    for (const item of items) {
      const url = typeof item === 'string' ? item : item.url;
      const thumb = typeof item === 'string' ? '' : item.thumb;
      const candidates = [url, thumb].filter(Boolean);
      let buf = null;
      let used = '';
      let mime = '';
      for (const candidate of candidates) {
        try {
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
        // 常见于鉴权失败时返回的登录页/错误页，别把它当图片传给 GLM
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
        const up = await this.bot.client.uploadFile(buf, name);
        if (up?.file_id) {
          out.push(up);
          this.log.info(`图片已上传 chatglm: ${up.file_id}（${(buf.length / 1024).toFixed(0)}KB, ${shorten(used)}）`);
        } else {
          this.log.warn(`图片上传未返回 file_id: ${JSON.stringify(up).slice(0, 200)}`);
        }
      } catch (e) {
        this.log.warn('图片上传 chatglm 失败:', e.message);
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
      if (host === apiHost || host.endsWith('kuke.ink')) {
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
 * 按 ":[>" 切分模型回复，模拟 Scratch: strmani.split(reply, ":[>")
 * 返回 ["前置正文", "工具1", "工具2", ...]（每个工具块到下一个 :[> 前）
 */
export function splitByToolMarker(text) {
  if (!text) return [''];
  const parts = String(text).split(':[' + '>'); // 避免源码里出现标记影响解析
  return parts.map((p) => p.trimEnd());
}
