/**
 * 本地运行期控制台（零外部依赖：node:http + 原生 HTML/CSS/JS 静态资源）。
 *
 * 功能：
 *  - 密码登录（XCAI_CONSOLE_PASSWORD，未配置则启动时随机生成并打印在日志）
 *  - 概览：运行状态 KPI、AMD 模型健康（DeepSeek-V4.1-Flash 默认 / GLM-5.3-Flash 自动降级）、
 *    共享限流器快照、事件流（SSE）
 *  - 群聊：真实群名/头像、每群运行态（空闲/思考中/排队/限流/降级/异常/暂停）、消息记录、
 *    暂停自动回复（人工接管）、手动以机器人身份发消息、模拟群友消息、解除限流、清空记忆、
 *    按群切换模型/思考档位（ModelPicker，网页通道仅手动）
 *  - 配置：由 config-schema.js 驱动渲染、校验与热保存（白名单字段落盘 .state/runtime.json），
 *    环境/凭证只读且密钥脱敏
 *  - 日志：最近日志 + SSE 实时流；state 导出/导入 + 与云端（Render）同步端点 POST /api/state/sync
 *
 * 静态 UI 是单文件 src/console-ui/index.html（源码在 console-web/，改完运行其中的 npm run build），由本文件直接托管。
 * 默认只监听 127.0.0.1。要让 Render 连进来需设 XCAI_CONSOLE_HOST=0.0.0.0 并用隧道/反代暴露，
 * 同时配置 XCAI_STATE_SYNC_TOKEN（同步端点只认这个 token 或控制台登录态）。
 */
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recentLogs, subscribeLogs, preview } from './logger.js';
import { mergeStates } from './statesync.js';
import { humanizeMessageContent } from './format.js';
import {
  AMD_CATALOG, AMD_DEFAULT_MODEL, AMD_FALLBACK_CHAIN, AMD_DEFAULT_BASE,
  PROVIDERS, PROVIDER_IDS, providerLabel, providerDescriptor, normalizeProviderId,
  isAutoFallbackProvider, isWebProvider,
} from './providers.js';
import { buildConfigView, validateEditablePatch, maskSecret } from './config-schema.js';
import { migrateState } from './state-migrate.js';
import { OpenAICompatClient } from './openai-compat.js';
import { qianwenModelLabel } from './qianwen-web.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, 'console-ui');
const COOKIE = 'xcai_console';
const BODY_LIMIT = 6 * 1024 * 1024; // 6MB：够导入整个 state

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const value = part.slice(i + 1).trim();
    // 坏的 %xx 编码会让 decodeURIComponent 抛错（别的站点种的 Cookie 也会带过来），按原样保留
    try { out[part.slice(0, i).trim()] = decodeURIComponent(value); }
    catch { out[part.slice(0, i).trim()] = value; }
  }
  return out;
}

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); }
      catch { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function mainModelLabel(bot) {
  const c = bot.config || {};
  const prov = normalizeProviderId(bot.mainProvider || c.mainProvider, { fallback: 'amd' });
  if (prov === 'amd') return String(c.model || AMD_DEFAULT_MODEL);
  if (prov === 'chatglm') return String(c.chatglmModel || PROVIDERS.chatglm.defaultModel);
  if (prov === 'qianwen-web') return qianwenModelLabel(c.qianwenModel);
  if (prov === 'yuanbao-web') return 'DeepSeek 思考模式';
  return String(c.model || AMD_DEFAULT_MODEL);
}

function modelDescription(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('deepseek')) return 'DeepSeek-V4.1-Flash：默认主模型，响应快、综合最稳，支持视觉与思考档位';
  if (m.includes('glm')) return 'GLM-5.3-Flash：同 Key 自动降级模型，速度快、支持视觉与思考档位';
  return 'AMD GPU Cloud 自定义模型';
}

/** 聚合所有模型的调用统计（概览 KPI 用） */
function aggregateStats(stats = {}) {
  const sum = {
    calls: 0, ok: 0, errors: 0, rateLimits: 0, fallbacks: 0,
    totalTokens: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0,
    totalLatencyMs: 0, avgLatencyMs: 0, successRate: null, lastLatencyMs: 0,
  };
  for (const st of Object.values(stats)) {
    sum.calls += st.calls || 0;
    sum.ok += st.ok || 0;
    sum.errors += st.errors || 0;
    sum.rateLimits += st.rateLimits || 0;
    sum.fallbacks += st.fallbacks || 0;
    sum.totalTokens += st.totalTokens || 0;
    sum.promptTokens += st.promptTokens || 0;
    sum.completionTokens += st.completionTokens || 0;
    sum.reasoningTokens += st.reasoningTokens || 0;
    sum.totalLatencyMs += st.totalLatencyMs || 0;
    if ((st.lastSuccessAt || 0) >= 0) sum.lastLatencyMs = Math.max(sum.lastLatencyMs, st.lastLatencyMs || 0);
  }
  const done = sum.ok + sum.errors;
  sum.avgLatencyMs = done ? Math.round(sum.totalLatencyMs / done) : 0;
  sum.successRate = done ? Math.round((sum.ok / done) * 100) : null;
  return sum;
}

export function createConsoleServer({ bot, config = bot.config, logger = bot.log } = {}) {
  const generated = !config.consolePassword;
  const password = String(config.consolePassword || randomBytes(5).toString('hex'));
  const tokens = new Map(); // token -> expiresAt
  const attempts = new Map(); // ip -> { n, resetAt }
  const sseStreams = new Set(); // 打开的 SSE 连接（close 时统一断开）
  let server = null;
  let port = 0;

  const log = (level, msg) => logger?.[level]?.(msg);

  function isAuthed(req) {
    const token = parseCookies(req)[COOKIE];
    if (!token) return false;
    const exp = tokens.get(token) || 0;
    if (exp < Date.now()) { tokens.delete(token); return false; }
    return true;
  }

  function syncTokenOk(req) {
    const given = req.headers['x-sync-token']
      || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!given) return false;
    if (config.stateSyncToken) return safeEqual(given, config.stateSyncToken);
    // 没配 syncToken 时：只有已登录控制台的请求能同步
    return isAuthed(req);
  }

  function configView() {
    return buildConfigView(bot, { generated });
  }

  function sessionIds() {
    const ids = new Set([
      ...bot.sessions.keys(),
      ...Object.keys(bot.state?.sessions || {}),
      ...Object.keys(bot.state?.groupSettings || {}),
    ]);
    return [...ids].map(String).sort((a, b) => (Number(a) || 0) - (Number(b) || 0) || a.localeCompare(b));
  }

  /** 「平台|模型」槽位列表（来自 state.platformSessions，给控制台展示每个模型各自的会话/对话历史） */
  function platformSlots(id) {
    const saved = bot.state?.sessions?.[id] || {};
    const ps = saved.platformSessions && typeof saved.platformSessions === 'object' ? saved.platformSessions : {};
    const out = {};
    for (const [key, slot] of Object.entries(ps)) {
      if (!slot || typeof slot !== 'object') continue;
      out[key] = {
        provider: slot.provider || key.split('|')[0] || '',
        model: slot.model || key.split('|')[1] || '',
        sessionId: slot.sessionId || '',
        parentReqId: slot.parentReqId || '',
        conversationId: slot.conversationId || '',
        dialogCount: Array.isArray(slot.dialog) ? slot.dialog.length : 0,
        updatedAt: slot.updatedAt || '',
      };
    }
    return out;
  }

  function sessionRuntime(s, id) {
    if (typeof bot.getSessionRuntime === 'function') {
      try { return bot.getSessionRuntime(s || { id }); } catch { /* 回退最小快照 */ }
    }
    return {
      state: s?.paused ? 'paused' : s?.processing ? 'thinking' : (s?.pending?.length ? 'queued' : 'idle'),
      pending: s?.pending?.length || 0, paused: Boolean(s?.paused), processing: Boolean(s?.processing),
      processingSince: 0, rateLimitedUntil: 0, rateLimitCount: 0, lastLatencyMs: 0, lastSuccessAt: 0,
      lastError: '', lastErrorAt: 0, lastProvider: s?.backend?.provider || '', lastModelUsed: '',
      lastFallback: false, fallbackActive: false, fallbackCount: 0, lastFallbackInfo: null,
      tokens: { prompt: 0, completion: 0, reasoning: 0, total: 0 }, lastTokens: null,
    };
  }

  function sessionSummary(id) {
    const cid = String(id);
    const s = bot.sessions.get(cid);
    const saved = bot.state?.sessions?.[cid] || {};
    const gs = bot.getGroupSettings?.(cid) || { enabled: true, provider: 'auto', model: '', thinking: '' };
    const eff = bot.resolveGroupConfig?.(cid) || {
      provider: normalizeProviderId(bot.mainProvider, { fallback: 'amd' }),
      model: mainModelLabel(bot), thinking: bot.config?.thinking || 'fast',
    };
    const activeProv = normalizeProviderId(s?.backend?.provider || saved.aiProvider || eff.provider || bot.mainProvider, { fallback: 'amd' });
    const activeModel = s
      ? (bot._backendModel?.(s.backend) || eff.model || '')
      : (eff.model || saved.aiModel || '');
    const liveDialog = typeof s?.backend?.exportDialog === 'function' ? s.backend.exportDialog().length : 0;
    const slots = platformSlots(cid);
    const activeKey = `${activeProv}|${activeModel}`;
    const runtime = sessionRuntime(s, cid);
    const profile = bot.groups?.get?.(cid) || {};
    const title = profile.title || saved.title || '';
    const avatarUrl = profile.avatarUrl || saved.avatarUrl || '';
    const conversationId = activeProv === 'amd' ? ''
      : (s?.backend?.conversationId
        || (activeProv === 'qianwen-web' ? saved.qianwenSessionId
          : activeProv === 'yuanbao-web' ? saved.yuanbaoConversationId : saved.glmConversationId) || '');
    const fbReplies = bot._fallbackReplies?.get?.(cid) || [];
    return {
      id: cid,
      loaded: Boolean(s),
      enabled: gs.enabled,
      paused: Boolean(s?.paused),
      processing: Boolean(s?.processing),
      pending: runtime.pending,
      pendingItems: (s?.pending || []).slice(-20).map((p) => ({
        sender: p.sender_display_name || p.sender?.nickname || '?',
        content: preview(humanizeMessageContent(p), 200),
        echo: Boolean(p._echo),
        system: Boolean(p._systemEvent),
      })),
      thinking: eff.thinking || s?.thinkingLevel?.() || gs.thinking || saved.thinking || bot.config.thinking || 'fast',
      role: bot._roles?.get(cid) || 'unknown',
      provider: activeProv,
      providerLabel: providerLabel(activeProv),
      model: activeModel,
      isGroup: profile.isGroup !== false,
      title,
      avatarUrl,
      description: profile.description || '',
      memberCount: profile.memberCount || Number(saved.memberCount) || 0,
      // 会话可用性（机器人被移出群/群被解散/被禁用时的失败计数、冷却与原因；正常时为 null）
      link: profile.link || null,
      conversationUnavailable: Boolean(profile.link?.unavailable),
      conversationId,
      glmId: s?.backend?.conversationId || saved.glmConversationId || saved.qianwenSessionId || saved.yuanbaoConversationId || '',
      dialogCount: liveDialog || (slots[activeKey]?.dialogCount ?? 0),
      platformSlots: slots,
      settings: { enabled: gs.enabled, provider: gs.provider, model: gs.model, thinking: gs.thinking },
      effective: {
        provider: normalizeProviderId(eff.provider || activeProv, { fallback: 'amd' }),
        model: eff.model || activeModel,
        thinking: eff.thinking || '',
      },
      runtime,
      state: runtime.state,
      rateLimitedUntil: runtime.rateLimitedUntil,
      rlCount: s?._rlCount || 0,
      chainCount: s?.chain?.count || 0,
      messageCount: s?.messageCount ?? saved.messageCount ?? 0,
      welcomed: Boolean(bot._welcomed?.has(cid) || bot.state?.welcomed?.[cid]),
      fallbackReplies: fbReplies.map((x) => ({ ...x })),
    };
  }

  /** 统一模型目录（ModelPicker 用）：AMD 双模型 + 网页通道（仅手动）+ 跟随全局 */
  function modelCatalog() {
    const c = bot.config || {};
    const mainProv = normalizeProviderId(bot.mainProvider || c.mainProvider, { fallback: 'amd' });
    const amdModel = String(c.model || AMD_DEFAULT_MODEL);
    const fbConfigured = (Array.isArray(c.amdFallbackModels) && c.amdFallbackModels.length)
      ? c.amdFallbackModels : [...AMD_FALLBACK_CHAIN];
    const out = [];

    out.push({
      key: 'auto|',
      provider: 'auto',
      model: '',
      label: `跟随全局 · ${providerLabel(mainProv, true)} ${mainModelLabel(bot)}`,
      shortLabel: '跟随全局',
      group: 'auto',
      groupLabel: '全局默认',
      tags: ['默认'],
      ready: true,
      disabled: false,
      disabledReason: '',
      role: 'default',
      kind: 'default',
      autoFallback: false,
      vision: true,
      description: '跟随配置页里的全局主通道与主模型；修改全局模型后该群自动切换',
    });

    // AMD 模型：目录为 GLM-5.3-Flash（默认主模型）+ DeepSeek-V4.1-Flash / Hy4.1-flash（自动降级链）；
    // 若配置里写了目录外的 AMD 模型也一并展示（避免当前选择不可见）
    const amdEntries = [...AMD_CATALOG];
    for (const m of [amdModel, ...fbConfigured]) {
      if (m && !amdEntries.includes(m)) amdEntries.push(m);
    }
    for (const m of amdEntries) {
      const isMain = m === amdModel;
      const isFb = !isMain && (fbConfigured.includes(m) || AMD_FALLBACK_CHAIN.includes(m));
      const tags = [];
      if (isMain) tags.push('默认');
      if (isFb) tags.push('自动降级');
      tags.push('视觉', '思考');
      if (!bot.amdReady) tags.push('需配置 Key');
      out.push({
        key: `amd|${m}`,
        provider: 'amd',
        model: m,
        label: `AMD · ${m}`,
        shortLabel: m,
        group: 'amd',
        groupLabel: 'AMD GPU Cloud',
        tags,
        ready: Boolean(bot.amdReady),
        disabled: !bot.amdReady,
        disabledReason: bot.amdReady ? '' : '未配置 XCAI_AMD_API_KEY',
        role: isMain ? 'default' : isFb ? 'fallback' : 'manual',
        kind: 'api',
        autoFallback: isFb,
        vision: true,
        description: modelDescription(m),
      });
    }

    // 网页通道：只在控制台按群手动选择，绝不参与自动降级
    const glmModel = String(c.chatglmModel || PROVIDERS.chatglm.defaultModel);
    out.push({
      key: `chatglm|${glmModel}`,
      provider: 'chatglm',
      model: glmModel,
      label: `GLM 网页版 · ${glmModel}`,
      shortLabel: 'GLM 网页版',
      group: 'web',
      groupLabel: '网页通道（仅手动）',
      tags: ['仅手动', '视觉', ...(c.chatglmNetworking !== false ? ['联网'] : []), ...(bot.chatglmReady ? [] : ['需配置 Key'])],
      ready: Boolean(bot.chatglmReady),
      disabled: !bot.chatglmReady,
      disabledReason: bot.chatglmReady ? '' : '未配置 CHATGLM_REFRESH_TOKEN',
      role: 'manual',
      kind: 'web',
      autoFallback: false,
      vision: true,
      description: 'chatglm.cn 网页版通道：自带联网搜索（按配置开关），有凭证池与对话会话',
    });

    out.push({
      key: 'qianwen-web|tongyi-qwen38-flash-model',
      provider: 'qianwen-web',
      model: 'tongyi-qwen38-flash-model',
      label: '千问国内版 · Qwen3.8-Flash',
      shortLabel: '千问',
      group: 'web',
      groupLabel: '网页通道（仅手动）',
      tags: ['仅手动', '视觉', ...(bot.qianwenReady ? [] : ['需配置 Key'])],
      ready: Boolean(bot.qianwenReady),
      disabled: !bot.qianwenReady,
      disabledReason: bot.qianwenReady ? '' : '未登录千问：npm run qianwen:login',
      role: 'manual',
      kind: 'web',
      autoFallback: false,
      vision: true,
      description: 'qianwen.com 国内版：Cookie + XSRF 鉴权，仅支持控制台按群手动选择',
    });

    const ybModel = String(c.yuanbaoChatModelId || 'deep_seek');
    out.push({
      key: `yuanbao-web|${ybModel}`,
      provider: 'yuanbao-web',
      model: ybModel,
      label: '腾讯元宝 · DeepSeek 思考',
      shortLabel: '元宝',
      group: 'web',
      groupLabel: '网页通道（仅手动）',
      tags: ['仅手动', '视觉', '思考', ...(bot.yuanbaoReady ? [] : ['需配置 Key'])],
      ready: Boolean(bot.yuanbaoReady),
      disabled: !bot.yuanbaoReady,
      disabledReason: bot.yuanbaoReady ? '' : '未登录元宝：npm run yuanbao:login',
      role: 'manual',
      kind: 'web',
      autoFallback: false,
      vision: true,
      description: 'yuanbao.tencent.com：DeepSeek 思考模式，仅支持控制台按群手动选择',
    });

    return out;
  }

  function limiterSnapshot() {
    try { return bot.amdLimiter?.snapshot?.() || null; } catch { return null; }
  }

  function modelsPayload() {
    const c = bot.config || {};
    const mainProv = normalizeProviderId(bot.mainProvider || c.mainProvider, { fallback: 'amd' });
    return {
      ok: true,
      now: Date.now(),
      main: { provider: mainProv, model: mainModelLabel(bot), thinking: c.thinking || 'fast' },
      amdCatalog: [...AMD_CATALOG],
      models: modelCatalog(),
      providers: PROVIDER_IDS.map((id) => {
        const p = PROVIDERS[id];
        return {
          id: p.id, label: p.label, shortLabel: p.shortLabel, kind: p.kind,
          autoFallback: p.autoFallback, vision: p.vision, builtinNetworking: p.builtinNetworking,
          stateful: p.stateful, manualOnly: Boolean(p.manualOnly),
          defaultModel: p.defaultModel, models: [...p.models], fallbackModels: [...p.fallbackModels],
          keyEnv: p.keyEnv, keyHint: p.keyHint, baseEnv: p.baseEnv || '', defaultBase: p.defaultBase || '',
          ready: id === 'amd' ? Boolean(bot.amdReady)
            : id === 'chatglm' ? Boolean(bot.chatglmReady)
              : id === 'qianwen-web' ? Boolean(bot.qianwenReady)
                : id === 'yuanbao-web' ? Boolean(bot.yuanbaoReady) : false,
        };
      }),
      fallback: bot.fallback ? {
        enabled: true, available: Boolean(bot.fallback.available), provider: 'amd',
        models: [...bot.fallback.models], lastModelUsed: bot.fallback.lastModelUsed || '',
      } : {
        enabled: false, available: false, provider: 'amd',
        models: (Array.isArray(c.amdFallbackModels) ? c.amdFallbackModels : [...AMD_FALLBACK_CHAIN])
          .filter((m) => !(mainProv === 'amd' && m === (c.model || AMD_DEFAULT_MODEL))),
      },
      limiter: limiterSnapshot(),
    };
  }

  function statusPayload() {
    const d = bot.driver;
    const c = bot.config || {};
    const stateSessions = bot.state?.sessions || {};
    const ids = sessionIds();
    const sessions = ids.map(sessionSummary);
    // 群资料过期时后台惰性刷新（不阻塞状态接口；下次轮询就能看到真实群名/头像）
    if (bot.groups?.refreshMany && d) {
      try { bot.groups.refreshMany(ids, { concurrency: 2 }).catch(() => {}); } catch { /* 忽略 */ }
    }
    const mainProv = normalizeProviderId(bot.mainProvider || c.mainProvider, { fallback: 'amd' });
    const stats = bot.getModelStats?.() || {};
    const totals = aggregateStats(stats);
    const limiter = limiterSnapshot();
    const fbConfigured = (Array.isArray(c.amdFallbackModels) && c.amdFallbackModels.length)
      ? [...c.amdFallbackModels] : [...AMD_FALLBACK_CHAIN];
    const fb = bot.fallback ? {
      enabled: true,
      available: Boolean(bot.fallback.available),
      provider: 'amd',
      base: bot.fallback.base || '',
      models: [...(bot.fallback.models || [])],
      lastModelUsed: bot.fallback.lastModelUsed || '',
      disabledUntil: bot.fallback.disabledUntil || 0,
      count: bot._fallbackCount || 0,
      lastFallback: bot._lastFallback || null,
      pausedUntil: limiter?.pausedUntil || 0,
      pauseRemainingMs: limiter?.pauseRemainingMs || 0,
    } : {
      enabled: false,
      available: false,
      provider: 'amd',
      base: '',
      models: [],
      configuredModels: fbConfigured,
      lastModelUsed: '',
      disabledUntil: 0,
      count: bot._fallbackCount || 0,
      lastFallback: bot._lastFallback || null,
      pausedUntil: limiter?.pausedUntil || 0,
      pauseRemainingMs: limiter?.pauseRemainingMs || 0,
    };
    const activeStates = new Set(['thinking', 'queued', 'fallback', 'rate-limited']);
    const online = sessions.filter((s) => s.loaded).length;
    const busy = sessions.filter((s) => activeStates.has(s.runtime?.state)).length;
    const pausedCount = sessions.filter((s) => s.runtime?.state === 'paused' || s.paused).length;
    const startedAt = bot._startedAt || (Date.now() - Math.round(process.uptime() * 1000));
    const overview = {
      startedAt,
      uptimeSec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      main: { provider: mainProv, providerLabel: providerLabel(mainProv, true), model: mainModelLabel(bot), thinking: c.thinking || 'fast' },
      amd: {
        ready: Boolean(bot.amdReady), base: c.amdBase || AMD_DEFAULT_BASE,
        model: c.model || AMD_DEFAULT_MODEL, fallbackModels: fbConfigured,
        timeout: c.amdTimeout, concurrency: c.amdConcurrency, minIntervalMs: c.amdMinIntervalMs, maxRetries: c.amdMaxRetries,
      },
      fallback: { enabled: fb.enabled, available: fb.available, models: fb.models, count: fb.count, lastFallback: fb.lastFallback },
      sessions: { total: sessions.length, loaded: online, busy, paused: pausedCount },
      calls: totals,
      limiter,
      tokens: { total: totals.totalTokens, prompt: totals.promptTokens, completion: totals.completionTokens, reasoning: totals.reasoningTokens },
    };
    return {
      ok: true,
      schema: 2,
      name: c.name,
      uptime: Math.round(process.uptime()),
      now: Date.now(),
      driver: {
        type: d?.constructor?.name || 'none',
        botUserId: d?.botUserId ?? null,
        wsOpen: d?.ws ? d.ws.readyState === 1 : null,
        halted: Boolean(d?.halted),
        haltReason: d?.haltReason || '',
        reconnects: d?.reconnects ?? d?._reconnects ?? 0,
        authDead: Boolean(d?._authDead),
      },
      provider: mainProv,
      providerLabel: providerLabel(mainProv, true),
      model: mainModelLabel(bot),
      thinking: c.thinking || 'fast',
      overview,
      fallback: fb,
      limiter,
      modelStats: stats,
      models: modelCatalog(),
      modelCatalog: modelCatalog(), // 兼容旧字段
      sessions,
      events: typeof bot.getEvents === 'function' ? bot.getEvents(40) : [],
      state: {
        file: c.stateFile,
        schemaVersion: bot.state?.schemaVersion || 2,
        savedSessions: Object.keys(stateSessions).length,
        welcomedCount: Object.keys(bot.state?.welcomed || {}).length,
        updatedAt: bot.state?.updatedAt || '',
        syncEnabled: Boolean(bot._syncConfigured?.()),
        syncMode: bot.syncMode?.() || 'none',
        syncUrl: bot.syncMode?.() === 'github'
          ? (`GitHub Gist ${c.stateGhGist || '(首次推送自动创建)'}`)
          : (c.stateSyncUrl || ''),
        syncIntervalMs: c.stateSyncIntervalMs,
      },
      config: configView(),
      console: { passwordGenerated: generated },
    };
  }

  async function exportState() {
    try { await bot.saveState(); } catch { /* 写盘失败仍返回内存层 */ }
    try {
      const raw = JSON.parse(readFileSync(bot.config.stateFile, 'utf8'));
      return raw;
    } catch {
      return { ...(bot.state || {}) };
    }
  }

  function summaryOfState(st) {
    return {
      schemaVersion: st?.schemaVersion ?? null,
      sessions: Object.keys(st?.sessions || {}).length,
      welcomed: Object.keys(st?.welcomed || {}).length,
      lastIds: Object.keys(st?.lastIds || {}).length,
      groupSettings: Object.keys(st?.groupSettings || {}).length,
      updatedAt: st?.updatedAt || '',
    };
  }

  /** 某个消息是否是降级模型回复（_fallbackReplies 里时间相近 + 文本前缀吻合） */
  function fallbackFlagForMessage(cid, msg, isMe) {
    if (!isMe) return null;
    const list = bot._fallbackReplies?.get?.(String(cid));
    if (!Array.isArray(list) || !list.length) return null;
    const text = String(humanizeMessageContent(msg) || '').replace(/\s+/g, ' ').trim();
    const msgAt = msg.created_at ? Date.parse(msg.created_at) : 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const fb = list[i];
      if (!fb) continue;
      const fbText = String(fb.text || '').replace(/\s+/g, ' ').trim();
      const sameText = text && fbText && (text.startsWith(fbText.slice(0, 24)) || fbText.startsWith(text.slice(0, 24)));
      const closeTime = msgAt && fb.at ? Math.abs(msgAt - fb.at) <= 180000 : false;
      if (sameText || closeTime) return { model: fb.model || '', at: fb.at || 0 };
    }
    return null;
  }

  async function testProvider(id, body = {}) {
    const pid = normalizeProviderId(id, { fallback: '' });
    if (!pid) return { status: 400, payload: { ok: false, error: `未知提供方：${id}` } };
    if (pid === 'amd') {
      const c = bot.config || {};
      if (!bot.amdReady) {
        return { status: 200, payload: { ok: false, provider: 'amd', ready: false, error: '未配置 XCAI_AMD_API_KEY' } };
      }
      const model = String(body?.model || '').trim() || String(c.model || AMD_DEFAULT_MODEL);
      const client = new OpenAICompatClient({
        apiKey: c.amdApiKey,
        base: c.amdBase || AMD_DEFAULT_BASE,
        models: [model],
        timeout: Math.min(30000, Math.max(1000, Number(c.amdTimeout) || 120000)),
        maxRetries: 0,
        fetchImpl: c.fetchImpl,
        limiter: bot.amdLimiter,
        limiterKey: 'amd-test',
        name: 'AMD 测试',
        log: (...a) => log('info', ...a),
      });
      const t0 = Date.now();
      try {
        const reply = await client.chat([{ role: 'user', content: '只回复两个字：正常' }], {
          model, maxTokens: 48, thinking: 'fast',
        });
        const latencyMs = Date.now() - t0;
        log('info', `控制台测试 AMD ${model} 成功 · ${latencyMs}ms`);
        return {
          status: 200,
          payload: {
            ok: true, provider: 'amd', model, ready: true, latencyMs,
            reply: preview(String(reply || ''), 80), usage: client.lastUsage || null,
          },
        };
      } catch (e) {
        const latencyMs = Date.now() - t0;
        log('warn', `控制台测试 AMD ${model} 失败：${preview(String(e.message || e), 120)}`);
        return {
          status: 200,
          payload: {
            ok: false, provider: 'amd', model, ready: true, latencyMs,
            error: String(e.message || e), code: e.code || 'api',
            retryAfterMs: Number(e.retryAfterMs) || 0,
          },
        };
      }
    }
    // 网页通道：只做凭证就绪检查，不触发上游调用，也绝不回传密钥明文
    const c = bot.config || {};
    if (pid === 'chatglm') {
      const ready = Boolean(bot.chatglmReady);
      return {
        status: 200,
        payload: {
          ok: ready, provider: 'chatglm', ready, kind: 'web',
          note: ready
            ? `已配置 GLM 网页凭证（${c.chatglmModel || PROVIDERS.chatglm.defaultModel}，联网${c.chatglmNetworking !== false ? '开启' : '关闭'}）`
            : '未配置 CHATGLM_REFRESH_TOKEN / CHATGLM_COOKIE_STRING',
        },
      };
    }
    if (pid === 'qianwen-web') {
      const ready = Boolean(bot.qianwenReady);
      return {
        status: 200,
        payload: {
          ok: ready, provider: 'qianwen-web', ready, kind: 'web',
          note: ready ? `已配置千问国内版凭证（${qianwenModelLabel(c.qianwenModel)}）` : '未登录千问：运行 npm run qianwen:login',
        },
      };
    }
    if (pid === 'yuanbao-web') {
      const ready = Boolean(bot.yuanbaoReady);
      return {
        status: 200,
        payload: {
          ok: ready, provider: 'yuanbao-web', ready, kind: 'web',
          note: ready ? '已配置腾讯元宝凭证（DeepSeek 思考模式）' : '未登录元宝：运行 npm run yuanbao:login',
        },
      };
    }
    return { status: 400, payload: { ok: false, error: '自动降级不是独立提供方，只使用 AMD 模型' } };
  }

  async function handleLogin(req, res) {
    const ip = req.socket.remoteAddress || '?';
    const now = Date.now();
    const rec = attempts.get(ip);
    if (rec && rec.resetAt > now && rec.n >= 8) {
      return sendJson(res, 429, { ok: false, error: '密码错误次数过多，请 1 分钟后再试' });
    }
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
    if (!safeEqual(body.password, password)) {
      const next = rec && rec.resetAt > now ? { n: rec.n + 1, resetAt: rec.resetAt } : { n: 1, resetAt: now + 60000 };
      attempts.set(ip, next);
      log('warn', `控制台登录密码错误（${ip}）`);
      return sendJson(res, 401, { ok: false, error: '密码不对' });
    }
    attempts.delete(ip);
    const token = randomBytes(24).toString('hex');
    tokens.set(token, now + 7 * 24 * 3600 * 1000);
    // 只保留少量有效 token，避免无限增长
    if (tokens.size > 50) {
      for (const [t, exp] of tokens) if (exp < now || tokens.size > 50) tokens.delete(t);
    }
    log('info', `控制台登录成功（${ip}）`);
    return sendJson(res, 200, { ok: true }, {
      'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`,
    });
  }

  function openSse(req, res, initialLines = []) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    for (const line of initialLines) {
      try { res.write(line); } catch { /* 连接已断 */ }
    }
    const entry = {
      res,
      end() { try { res.end(); } catch { /* 忽略 */ } },
    };
    sseStreams.add(entry);
    const cleanup = () => {
      sseStreams.delete(entry);
      clearInterval(hb);
      unsub?.();
    };
    const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* 忽略 */ } }, 15000);
    hb.unref?.();
    let unsub = null;
    res.on('close', cleanup);
    req.on('close', () => { /* 由 res close 统一清理 */ });
    return {
      entry,
      send(obj) { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* 忽略 */ } },
      setUnsub(fn) { unsub = fn; },
      cleanup,
    };
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // ---- 无需登录的静态/登录端点 ----
    if (method === 'GET' && STATIC_FILES[pathname]) {
      const [file, type] = STATIC_FILES[pathname];
      try {
        const body = readFileSync(path.join(UI_DIR, file));
        res.writeHead(200, {
          'Content-Type': type,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(body);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('console ui asset missing');
      }
      return;
    }
    if (method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && pathname === '/api/login') return handleLogin(req, res);
    if (method === 'POST' && pathname === '/api/logout') {
      const token = parseCookies(req)[COOKIE];
      if (token) tokens.delete(token);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
    }

    // ---- 状态同步端点：认 sync token 或控制台登录态 ----
    if (pathname === '/api/state/sync') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      if (!syncTokenOk(req)) return sendJson(res, 401, { ok: false, error: '同步 token 无效' });
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
      const incoming = body?.state;
      if (!incoming || typeof incoming !== 'object') return sendJson(res, 400, { ok: false, error: '缺少 state' });
      const merged = mergeStates(bot.state || {}, incoming);
      bot.applyMergedState(merged, { save: false });
      try { await bot.saveState(); } catch { /* 落盘失败不影响内存 */ }
      log('info', `状态同步：与远端合并（本地会话 ${Object.keys(merged.sessions || {}).length} 个）`);
      return sendJson(res, 200, { ok: true, state: merged });
    }

    // ---- 以下都需要控制台登录 ----
    if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: '未登录' });

    if (method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, statusPayload());
    }

    if (method === 'GET' && pathname === '/api/models') {
      return sendJson(res, 200, modelsPayload());
    }

    if (method === 'GET' && pathname === '/api/events') {
      const limit = Number(url.searchParams.get('limit') || 100);
      const events = typeof bot.getEvents === 'function' ? bot.getEvents(limit) : [];
      return sendJson(res, 200, { ok: true, events });
    }

    if (method === 'GET' && pathname === '/api/events/stream') {
      const sse = openSse(req, res);
      const recent = typeof bot.getEvents === 'function' ? bot.getEvents(30) : [];
      for (const ev of recent) sse.send(ev);
      if (typeof bot.onEvent === 'function') {
        sse.setUnsub(bot.onEvent((ev) => sse.send(ev)));
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, { ok: true, ...configView() });
    }

    if (method === 'PATCH' && pathname === '/api/config') {
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : {};
      // 兼容旧字段名：isNetworking → chatglmNetworking
      if (raw.isNetworking !== undefined && raw.chatglmNetworking === undefined) {
        raw.chatglmNetworking = raw.isNetworking;
        delete raw.isNetworking;
      }
      const checked = validateEditablePatch(raw);
      if (!checked.ok) {
        return sendJson(res, 400, {
          ok: false,
          error: `配置校验失败：${Object.values(checked.errors)[0] || '非法值'}`,
          errors: checked.errors,
        });
      }
      try {
        const applied = await bot.applyRuntimeConfig(checked.patch);
        log('info', `控制台修改配置：${Object.keys(applied).join(', ') || '（无变更）'}`);
        return sendJson(res, 200, { ok: true, applied, ...configView(), status: statusPayload() });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
    }

    if (method === 'GET' && pathname === '/api/state/export') {
      const state = await exportState();
      return sendJson(res, 200, { ok: true, state, summary: summaryOfState(state) });
    }

    if (method === 'POST' && pathname === '/api/state/import') {
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
      const incoming = body?.state;
      if (!incoming || typeof incoming !== 'object') return sendJson(res, 400, { ok: false, error: '缺少 state 对象' });
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      const next = mode === 'replace'
        ? { ...migrateState(incoming), promptHash: bot.promptHash }
        : mergeStates(bot.state || {}, incoming);
      bot.applyMergedState(next, { save: false });
      await bot.saveState();
      log('info', `控制台导入 state（${mode}）：${JSON.stringify(summaryOfState(next))}`);
      return sendJson(res, 200, { ok: true, mode, summary: summaryOfState(next), state: next });
    }

    if (method === 'POST' && pathname === '/api/state/sync-now') {
      if (!bot._syncConfigured?.()) {
        return sendJson(res, 400, { ok: false, error: '未配置 state 同步（XCAI_STATE_SYNC_URL/TOKEN 或 XCAI_STATE_GH_TOKEN/GIST）' });
      }
      const merged = await bot.syncState('manual');
      if (!merged) return sendJson(res, 502, { ok: false, error: '同步失败（详见日志）' });
      return sendJson(res, 200, { ok: true, summary: summaryOfState(merged) });
    }

    if (method === 'POST' && pathname === '/api/driver/reconnect') {
      if (typeof bot.driver?.reconnect !== 'function') return sendJson(res, 400, { ok: false, error: '当前驱动不支持重连' });
      bot.driver.reconnect();
      return sendJson(res, 200, { ok: true });
    }

    // ---- 提供方测试：POST /api/providers/:id/test ----
    const pm = pathname.match(/^\/api\/providers\/([^/]+)\/test$/);
    if (pm && method === 'POST') {
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
      const { status, payload } = await testProvider(decodeURIComponent(pm[1]), body || {});
      return sendJson(res, status, payload);
    }

    if (method === 'GET' && pathname === '/api/logs') {
      const limit = Number(url.searchParams.get('limit') || 200);
      return sendJson(res, 200, { ok: true, logs: recentLogs(limit) });
    }

    if (method === 'GET' && pathname === '/api/logs/stream') {
      const sse = openSse(req, res);
      for (const e of recentLogs(120)) sse.send(e);
      sse.setUnsub(subscribeLogs((e) => sse.send(e)));
      return;
    }

    // ---- 会话操作 ----
    const m = pathname.match(/^\/api\/sessions\/([^/]+)\/(messages|info|send|inject|pause|reset|unlimit|thinking|settings|recheck)$/);
    if (m) {
      const cid = decodeURIComponent(m[1]);
      const action = m[2];

      if (action === 'info' && method === 'GET') {
        // 群资料 + 成员列表 + 运行期详情：给控制台右侧抽屉用
        let context = null;
        let members = [];
        let title = '';
        let avatarUrl = '';
        // 已被判定不可用（机器人被移出群/群已解散/被禁用，冷却中）的会话：不再请求上游，直接返回已有资料 + 原因
        const unavailableNow = Boolean(bot.driver?.isConversationUnavailable?.(cid) || bot.groups?.isUnavailableNow?.(cid));
        if (!unavailableNow) {
          try { context = await bot.driver?.getConversationContext?.(cid) ?? null; } catch { /* 忽略 */ }
          if (context) {
            try { bot.groups?.updateFromContext?.(cid, context); } catch { /* 忽略 */ }
          }
          try { title = context?.title || (await bot.driver?.getGroupTitle?.(cid)) || ''; } catch { /* 忽略 */ }
          try {
            if (!title && !avatarUrl && typeof bot.driver?.getConversation === 'function') {
              const raw = await bot.driver.getConversation(cid);
              avatarUrl = raw?.avatar_url || raw?.avatarUrl || raw?.avatar || raw?.icon || '';
            }
          } catch { /* 忽略 */ }
          try { members = (await bot.driver?.getMembers?.(cid)) || []; } catch { /* 忽略 */ }
        }
        const health = bot.driver?.getConversationHealth?.(cid) || null;
        if (title || avatarUrl || context) {
          try {
            bot.groups?.updateFromContext?.(cid, {
              ...(context || {}), title: title || context?.title || '', avatarUrl: avatarUrl || context?.avatarUrl || '',
              memberCount: context?.memberCount ?? context?.member_count,
            });
          } catch { /* 忽略 */ }
        }
        const profile = bot.groups?.get?.(cid) || {};
        title = profile.title || title;
        avatarUrl = profile.avatarUrl || avatarUrl;
        // 群资料（群名/头像/人数）写进 state.sessions，群资料文件丢失后仍能展示
        if (title || avatarUrl) {
          try {
            const saved = bot.state?.sessions?.[cid] || (bot.state.sessions[cid] = {});
            if (title) saved.title = title;
            if (avatarUrl) saved.avatarUrl = avatarUrl;
            if (profile.memberCount) saved.memberCount = profile.memberCount;
          } catch { /* 忽略 */ }
        }
        const meId = bot.driver?.botUserId;
        const norm = (Array.isArray(members) ? members : []).map((x) => {
          const u = x.user || x;
          const uid = u.id ?? u.user_id ?? x.user_id ?? x.id ?? null;
          return {
            id: uid,
            nickname: u.nickname || u.display_name || u.username || `用户${uid ?? '?'}`,
            username: u.username || '',
            role: String(x.role || x.role_code || '').toLowerCase(),
            title: x.title || x.sender_title || '',
            level: x.level ?? x.sender_level ?? null,
            isBot: Boolean(x.is_bot || u.is_bot || (meId != null && Number(uid) === Number(meId))),
            isMe: meId != null && Number(uid) === Number(meId),
            online: u.online ?? null,
            avatar: u.avatar_url || u.avatar || '',
          };
        });
        const summary = sessionSummary(cid);
        const link = summary.link || (health && (health.status !== 'active' || health.failCount || health.totalFailures)
          ? {
            status: health.status || 'active', unavailable: Boolean(bot.driver?.isConversationUnavailable?.(cid)),
            failCount: health.failCount || 0, totalFailures: health.totalFailures || 0,
            lastError: health.lastError || '', lastStatus: health.lastStatus || 0,
            lastCheckedAt: health.lastCheckedAt || 0, nextCheckAt: health.nextCheckAt || 0, cooldownMs: health.cooldownMs || 0,
          }
          : null);
        return sendJson(res, 200, {
          ok: true,
          id: cid,
          title: title || '',
          avatarUrl: avatarUrl || '',
          description: profile.description || context?.description || '',
          isGroup: profile.isGroup !== false,
          context: context || {},
          members: norm,
          memberCount: norm.length || profile.memberCount || context?.memberCount || summary.memberCount || 0,
          session: summary,
          runtime: summary.runtime,
          platformSlots: summary.platformSlots,
          fallbackReplies: summary.fallbackReplies,
          link,
          linkReason: link?.lastError || (unavailableNow ? health?.lastError || '机器人不在该会话或已被移出/禁用' : ''),
          conversationUnavailable: Boolean(link?.unavailable || unavailableNow),
        });
      }

      if (action === 'messages' && method === 'GET') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 40)));
        let msgs = [];
        try {
          if (typeof bot.driver?.getMessages === 'function') msgs = await bot.driver.getMessages(cid, limit);
        } catch (e) {
          return sendJson(res, 502, { ok: false, error: `拉消息失败: ${e.message}` });
        }
        const myId = bot.driver?.botUserId;
        const list = (Array.isArray(msgs) ? msgs : []).map((x) => {
          const isMe = myId != null && Number(x.sender_id ?? x.sender?.id) === Number(myId);
          const fb = fallbackFlagForMessage(cid, x, isMe);
          return {
            id: x.id,
            sender: x.sender_display_name || x.sender?.nickname || `用户${x.sender_id ?? '?'}`,
            sender_id: x.sender_id ?? x.sender?.id ?? null,
            sender_avatar: x.sender?.avatar_url || x.sender_avatar || x.sender?.avatar || x.avatar_url || '',
            isMe,
            fallback: Boolean(fb),
            fallbackModel: fb?.model || '',
            content: x._systemEvent ? String(x.content || '') : humanizeMessageContent(x),
            raw: x.type === 'image' ? String(x.content || '') : undefined,
            type: x.type || 'text',
            created_at: x.created_at || '',
            sender_title: x.sender_title || '',
            sender_level: x.sender_level ?? null,
            reactions: Array.isArray(x.reactions) ? x.reactions.map((r) => ({ emoji: r.emoji || r.reaction || r.name || '?', count: r.count ?? (Array.isArray(r.users) ? r.users.length : 1) })) : [],
            featured: Boolean(x.featured),
            recalled: Boolean(x.recalled_at),
          };
        });
        const s = bot.sessions.get(cid);
        return sendJson(res, 200, {
          ok: true,
          session: sessionSummary(cid),
          messages: list,
          pending: (s?.pending || []).map((p) => ({
            sender: p.sender_display_name || '?',
            content: preview(humanizeMessageContent(p), 300),
            echo: Boolean(p._echo),
            system: Boolean(p._systemEvent),
          })),
        });
      }

      if (!(method === 'POST' || (action === 'settings' && method === 'PATCH'))) {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      }
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }

      if (action === 'settings') {
        try {
          const out = await bot.setGroupSettings(cid, body || {});
          const eff = out.effective || {};
          log('info', `控制台修改群 ${cid} 设置：启用=${out.settings.enabled} 模型=${eff.provider}|${eff.model} 思考=${eff.thinking}`);
          return sendJson(res, 200, {
            ok: true,
            settings: out.settings,
            effective: eff,
            session: sessionSummary(cid),
            status: statusPayload(),
          });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e.message });
        }
      }

      if (action === 'send') {
        const content = String(body?.content ?? '');
        if (!content.trim()) return sendJson(res, 400, { ok: false, error: '内容为空' });
        if (content.length > 8000) return sendJson(res, 400, { ok: false, error: '内容过长（≤8000）' });
        try {
          await bot.driver.sendMessage(cid, content);
          // 人工代发也算“机器人说过话”：群友接话时节流模式能正常响应
          bot.sessions.get(cid)?._noteBotMessage?.();
          log('info', `控制台以机器人身份向群 ${cid} 发送：${preview(content, 80)}`);
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, 502, { ok: false, error: e.message });
        }
      }

      if (action === 'inject') {
        const kind = String(body?.kind || 'message').toLowerCase();
        if (kind !== 'message') {
          // 模拟系统事件：戳一戳 / 群友进群 / 按钮交互（走真实事件链路，验证模型对系统事件的反应）
          const name = String(body?.name || '测试群友').slice(0, 30);
          let evType = 'message.created';
          let ev = null;
          if (kind === 'poke' || kind === 'nudge') {
            evType = 'message.poke';
            ev = {
              conversation_id: cid, sender_id: 999999, sender_display_name: name,
              content: `${name} 戳了戳 ${bot.config.name}`, type: 'poke', target_id: bot.driver?.botUserId ?? null,
              created_at: new Date().toISOString(), metadata: {},
            };
          } else if (kind === 'joined') {
            evType = 'group.member.joined';
            ev = { conversation_id: cid, user_id: 999999, nickname: name };
          } else if (kind === 'interaction') {
            evType = 'message.interaction';
            ev = {
              conversation_id: cid, user_id: 999999, user_name: name,
              label: String(body?.label || '按钮').slice(0, 40), value: String(body?.value || '').slice(0, 120),
              action: 'input', message_id: Date.now(),
            };
          } else {
            return sendJson(res, 400, { ok: false, error: 'kind 只能是 message / poke / joined / interaction' });
          }
          log('info', `控制台注入模拟事件 ${evType} · 群${cid} · ${name}`);
          Promise.resolve(bot.handleEvent(evType, ev)).catch((e) => log('warn', `注入事件处理失败: ${e.message}`));
          return sendJson(res, 200, { ok: true });
        }
        const content = String(body?.content ?? '').trim();
        if (!content) return sendJson(res, 400, { ok: false, error: '内容为空' });
        const name = String(body?.name || '测试群友').slice(0, 30);
        const now = new Date();
        const event = {
          id: body?.id ?? `sim-${now.getTime()}`,
          conversation_id: cid,
          sender_id: 999999,
          sender_display_name: name,
          sender: { nickname: name, is_bot: false },
          content,
          type: body?.type || 'text',
          created_at: now.toISOString(),
          // 控制台模拟发言是人工测试：跳过低活跃群的节流闸门，保证即点即测
          _consoleInject: true,
        };
        log('info', `控制台注入模拟消息 · 群${cid} · ${name}：${preview(content, 80)}`);
        // 异步触发，不等 AI 回复（避免 HTTP 长时间挂起）
        Promise.resolve(bot.handleEvent('message.created', event)).catch((e) => log('warn', `注入消息处理失败: ${e.message}`));
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'pause') {
        const paused = body?.paused !== false;
        const s = await bot.setGroupPaused(cid, paused);
        log('info', `控制台${paused ? '暂停' : '恢复'}群 ${cid} 的自动回复`);
        if (!paused) {
          Promise.resolve(s.processPending()).catch((e) => log('warn', `恢复处理失败: ${e.message}`));
        }
        return sendJson(res, 200, { ok: true, paused, session: sessionSummary(cid) });
      }

      if (action === 'reset') {
        try {
          await bot.resetSessionMemory(cid);
          return sendJson(res, 200, { ok: true, session: sessionSummary(cid) });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: e.message });
        }
      }

      if (action === 'recheck') {
        // 重新检测被标记不可用（机器人被移出/群解散/被禁用）的会话：清掉冷却后立刻查一次
        try {
          bot.driver?.resetConversationHealth?.(cid);
          bot._groupCache?.delete?.(cid);
        } catch { /* 忽略 */ }
        try { await bot.groups?.refresh?.(cid, { force: true }); } catch { /* 忽略 */ }
        // 重查仍失败（只记到 1 次失败未达阈值）：人工重查就是要明确结论 → 直接确认不可用
        try {
          const h0 = bot.driver?.getConversationHealth?.(cid);
          if (h0 && h0.status === 'active' && (h0.failCount || 0) > 0) bot.driver?.escalateConversationFailure?.(cid);
        } catch { /* 忽略 */ }
        const summary = sessionSummary(cid);
        const stillBad = Boolean(summary.link && (summary.link.status !== 'active' || (summary.link.failCount || 0) > 0));
        log('info', `控制台重新检测群 ${cid}：${stillBad ? `仍不可用（${summary.link?.lastError || '无权限/不存在'}）` : '正常'}`);
        return sendJson(res, 200, { ok: true, session: summary, link: summary.link, conversationUnavailable: stillBad });
      }

      if (action === 'unlimit') {
        const s = bot.getSession(cid);
        s._rateLimitedUntil = 0;
        s._rlCount = 0;
        s.rateLimitCount = 0;
        s._outageNotified = false;
        clearTimeout(s._retryTimer);
        s._retryTimer = null;
        log('info', `控制台解除群 ${cid} 的限流冷却`);
        Promise.resolve(s.processPending()).catch((e) => log('warn', `解除限流后处理失败: ${e.message}`));
        return sendJson(res, 200, { ok: true, session: sessionSummary(cid) });
      }

      if (action === 'thinking') {
        const s = bot.getSession(cid);
        const r = await s.setThinking(body?.level);
        return sendJson(res, 200, { ok: true, result: r, session: sessionSummary(cid) });
      }
    }

    if (method === 'GET' && pathname === '/api/ping') return sendJson(res, 200, { ok: true });
    return sendJson(res, 404, { ok: false, error: 'not found' });
  }

  /**
   * 把控制台挂到别的 HTTP 服务上（云端只有一个公网端口时用）：
   * cli.js 会把它接到健康检查端口上，路径照旧（/、/api/...）。
   */
  async function handle(req, res) {
    try {
      await handleRequest(req, res);
    } catch (e) {
      log('error', `控制台请求出错: ${e.stack || e.message}`);
      try { if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message }); else res.end(); } catch {}
    }
  }

  const sockets = new Set();
  server = http.createServer((req, res) => { handle(req, res); });
  // SSE 是长连接，Node 默认可能等很久才关；记录所有连接，close 时统一收尾
  server.on('connection', (socket) => {
    socket.setNoDelay?.(true);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  function listen() {
    return new Promise((resolve, reject) => {
      const host = config.consoleHost || '127.0.0.1';
      const desired = Number(config.consolePort) || 0;
      server.once('error', reject);
      server.listen(desired, host, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : desired;
        resolve({ host, port });
      });
    });
  }

  function close() {
    return new Promise((resolve) => {
      for (const s of [...sseStreams]) {
        try { s.end(); } catch { /* 忽略 */ }
      }
      sseStreams.clear();
      if (!server) return resolve();
      try {
        // 先停收新连接，再把残留的 keep-alive / SSE 连接逐个结束，避免测试/退出时句柄悬空
        server.close(() => resolve());
        for (const sock of [...sockets]) {
          try { sock.end(); } catch { /* 忽略 */ }
          try { sock.destroy(); } catch { /* 忽略 */ }
        }
        sockets.clear();
      } catch { resolve(); }
      setTimeout(resolve, 300).unref?.();
    });
  }

  return { server, listen, close, handle, get port() { return port; }, password, generated };
}
