/**
 * 配置 schema（单一事实来源）：控制台「配置」页由这里驱动渲染、校验与保存。
 *
 * 字段分两类：
 *  - editable: 允许运行期热改，走 bot.applyRuntimeConfig（落盘 .state/runtime.json）
 *  - readonly: 只读环境/凭证信息，只展示（密钥只回传脱敏后的 last4 提示，绝不回传明文）
 */
import {
  AMD_CATALOG, AMD_DEFAULT_MODEL, AMD_FALLBACK_CHAIN, AMD_DEFAULT_BASE,
  PROVIDERS, PROVIDER_IDS, providerLabel, normalizeProviderId,
} from './providers.js';
import { qianwenModelLabel } from './qianwen-web.js';

export const CONFIG_SCHEMA_VERSION = 1;

export const THINKING_OPTIONS = [
  { value: 'fast', label: 'Fast', hint: '最低思考 · 最快响应（默认）' },
  { value: 'deep', label: 'Deep', hint: '深度思考 · 推理更强' },
  { value: 'max', label: 'Max', hint: '最强推理 · 最慢' },
];

/**
 * 可热改字段。
 * type: number | select | boolean | tags（tags = 字符串数组，如自动降级模型链）
 */
export const EDITABLE_FIELDS = [
  // ---- 模型与接入 ----
  {
    key: 'model', section: 'model', label: 'AMD 全局主模型', type: 'select',
    options: AMD_CATALOG.map((m) => ({ value: m, label: m })),
    default: AMD_DEFAULT_MODEL, source: 'XCAI_MODEL',
    help: '主提供方为 AMD 时使用的模型。GLM-5.3-Flash 响应快、当前默认；DeepSeek-V4.1-Flash 请求量大易繁忙；Hy4.1-flash 仅作最后兜底。',
  },
  {
    key: 'thinking', section: 'model', label: '默认思考档位', type: 'select',
    options: THINKING_OPTIONS.map(({ value, label, hint }) => ({ value, label: `${label} · ${hint}` })),
    default: 'fast', source: 'XCAI_THINKING',
    help: '没有单独设置思考档位的群跟随此值。模型也可以通过 :[>thinking 按群临时调整。',
  },
  {
    key: 'amdFallbackModels', section: 'model', label: '自动降级模型链', type: 'tags',
    suggestions: [...AMD_CATALOG], minItems: 1, maxItems: 6,
    default: [...AMD_FALLBACK_CHAIN], source: 'XCAI_AMD_FALLBACK_MODELS',
    help: '主模型限流/异常时按顺序顶上的 AMD API 模型（只允许 AMD 模型，网页通道不参与自动降级）。默认 DeepSeek-V4.1-Flash → Hy4.1-flash；与主模型同名的会被自动跳过。',
  },
  {
    key: 'amdFallbackStickyMs', section: 'model', label: '降级粘性窗口', type: 'number',
    unit: 'ms', min: 0, max: 600000, step: 5000, default: 90000, source: 'XCAI_AMD_FALLBACK_STICKY_MS',
    help: '降级成功后，该群接下来这段时间直接走降级模型，不再每轮先撞一次繁忙的主模型（0 = 关闭：每轮都先试主模型）。',
  },
  {
    key: 'amdTimeout', section: 'model', label: 'AMD 请求超时', type: 'number',
    unit: 'ms', min: 1000, max: 600000, step: 1000, default: 120000, source: 'XCAI_AMD_TIMEOUT',
    help: '单次 chat/completions 请求的最长等待时间。DeepSeek-V4.1-Flash 长回答可能需要 30s 以上，建议不低于 60000。',
  },
  {
    key: 'chatglmModel', section: 'model', label: 'GLM 网页版模型', type: 'text',
    default: 'glm-5.4', maxLength: 60, pattern: '^[A-Za-z0-9._-]+$', source: 'XCAI_CHATGLM_MODEL',
    help: '只在控制台把某个群手动切到「GLM 网页版」时使用（网页通道，不参与自动降级）。',
  },
  {
    key: 'chatglmNetworking', section: 'model', label: 'GLM 网页版联网搜索', type: 'boolean',
    default: true, source: 'XCAI_NETWORKING',
    help: '只对控制台手动选择「GLM 网页版」的群生效；AMD 通道没有自带联网，提示词会按能力自动切换口径。',
  },

  // ---- 限流与重试 ----
  {
    key: 'amdConcurrency', section: 'limits', label: 'AMD 最大并发', type: 'number',
    unit: '路', min: 1, max: 8, step: 1, default: 1, source: 'XCAI_AMD_CONCURRENCY',
    help: '同一个 AMD Key 同时最多跑几个请求。主模型与自动降级模型共享这个队列；默认 1（串行），调大容易触发 429。',
  },
  {
    key: 'amdMinIntervalMs', section: 'limits', label: 'AMD 请求最小间隔', type: 'number',
    unit: 'ms', min: 0, max: 60000, step: 50, default: 800, source: 'XCAI_AMD_MIN_INTERVAL_MS',
    help: '相邻两次 AMD 请求开始时间的最小间隔。免费额度对速率敏感，建议保留 500~1000ms。',
  },
  {
    key: 'amdMaxRetries', section: 'limits', label: 'AMD 失败重试次数', type: 'number',
    unit: '次', min: 0, max: 8, step: 1, default: 2, source: 'XCAI_AMD_MAX_RETRIES',
    help: '遇到 429/5xx/网络超时时的重试次数（带退避与抖动）。429 等待时间超过 5 秒时会交给自动降级或会话冷却。',
  },
  {
    key: 'rateLimitCooldownMs', section: 'limits', label: '网页通道冷却基数', type: 'number',
    unit: 'ms', min: 1000, max: 3600000, step: 1000, default: 60000, source: 'XCAI_RATE_LIMIT_COOLDOWN_MS',
    help: '网页通道（GLM 网页/千问/元宝）限流后的初始冷却时长，连续限流按指数退避。',
  },
  {
    key: 'rateLimitMaxCooldownMs', section: 'limits', label: '网页通道冷却上限', type: 'number',
    unit: 'ms', min: 1000, max: 86400000, step: 60000, default: 1800000, source: 'XCAI_RATE_LIMIT_MAX_COOLDOWN_MS',
    help: '指数退避封顶时长。冷却期间消息留在队列里，结束后整批补喂，不会丢消息。',
  },

  // ---- 群聊行为 ----
  {
    key: 'batchMs', section: 'reply', label: '消息防抖窗口（每条消息等待）', type: 'number',
    unit: 'ms', min: 0, max: 10000, step: 100, default: 2000, source: 'XCAI_BATCH_MS',
    help: '每收到一条消息就再等这么久，看有没有后续消息（有就重新计时），直到安静这么久才一起交给模型；0 = 关闭。',
  },
  {
    key: 'batchMaxWaitMs', section: 'reply', label: '防抖最长等待', type: 'number',
    unit: 'ms', min: 0, max: 120000, step: 1000, default: 30000, source: 'XCAI_BATCH_MAX_WAIT_MS',
    help: '一直有新消息时整批最多攒多久（防刷屏饿死）；0 = 不限（一直等到安静）。',
  },
  {
    key: 'multiMsgDelayMs', section: 'reply', label: '多条气泡间隔', type: 'number',
    unit: 'ms', min: 0, max: 10000, step: 50, default: 300, source: 'XCAI_MULTI_MSG_DELAY_MS',
    help: '模型用 <msg/> 连发多条时，气泡之间的停顿。0 = 立刻连发。',
  },
  {
    key: 'throttleEnabled', section: 'reply', label: '低活跃群节流模式', type: 'boolean',
    default: true, source: 'XCAI_THROTTLE',
    help: '冷清群默认节流：消息先攒着不发请求，1 分钟内够 2 条 / 消息里叫到 XCAI / 直接交互才响应；热闹起来后正常响，6 分 7 秒没消息回到节流。每个群独立计算。',
  },
  {
    key: 'throttleIdleMs', section: 'reply', label: '节流活跃期时长', type: 'number',
    unit: 'ms', min: 0, max: 3600000, step: 10000, default: 367000, source: 'XCAI_THROTTLE_IDLE_MS',
    help: '响应后进入活跃期；连续这么久没有新的真人消息就回到节流模式（默认 6 分 7 秒 = 367000ms）。',
  },
  {
    key: 'throttleBurstWindowMs', section: 'reply', label: '节流频率窗口', type: 'number',
    unit: 'ms', min: 1000, max: 600000, step: 1000, default: 60000, source: 'XCAI_THROTTLE_BURST_WINDOW_MS',
    help: '在这个时间窗口内累计到足够条数的真人消息就会脱离节流（默认 1 分钟）。',
  },
  {
    key: 'throttleBurstCount', section: 'reply', label: '节流触发条数', type: 'number',
    unit: '条', min: 1, max: 50, step: 1, default: 2, source: 'XCAI_THROTTLE_BURST_COUNT',
    help: '窗口内累计多少条真人消息触发响应（默认 2 条）。',
  },
  {
    key: 'throttleFollowupWindowMs', section: 'reply', label: '接话窗口（群里最近一条是 XCAI 发的）', type: 'number',
    unit: 'ms', min: 0, max: 86400000, step: 60000, default: 1800000, source: 'XCAI_THROTTLE_FOLLOWUP_WINDOW_MS',
    help: '即便在节流模式，只要群里最近一条消息是机器人自己发的、且在这个时间内（默认 30 分钟），群友发话就当作在回复 XCAI，直接响应。0 = 关闭。',
  },
  {
    key: 'echoLimit', section: 'reply', label: '自主续发上限', type: 'number',
    unit: '条', min: 1, max: 50, step: 1, default: 6, source: 'XCAI_ECHO_LIMIT',
    help: '机器人像真人一样连着补发时，一条链路最多几条。',
  },
  {
    key: 'echoWindowMs', section: 'reply', label: '自主续发时间窗', type: 'number',
    unit: 'ms', min: 0, max: 86400000, step: 1000, default: 300000, source: 'XCAI_ECHO_WINDOW_MS',
    help: '一条自主续发链路最长持续多久；0 = 不限。',
  },
  {
    key: 'guardCooldownMs', section: 'reply', label: '安全兜底冷却', type: 'number',
    unit: 'ms', min: 0, max: 3600000, step: 1000, default: 30000, source: 'XCAI_GUARD_COOLDOWN_MS',
    help: '模型被平台安全策略拦成空回复/模板道歉后，用兜底话术顶上的最短间隔，避免刷屏。',
  },
];

/** 只读环境/凭证字段（密钥只回传 masked 提示） */
export const READONLY_FIELDS = [
  { key: 'mainProvider', env: 'XCAI_MAIN_PROVIDER', label: '当前主提供方', group: 'provider' },
  { key: 'amdBase', env: 'XCAI_AMD_BASE', label: 'AMD API Base', group: 'amd' },
  { key: 'amdApiKey', env: 'XCAI_AMD_API_KEY', label: 'AMD API Key', group: 'amd', secret: true },
  { key: 'amdFallbackEnv', env: 'XCAI_AMD_FALLBACK_MODELS', label: '自动降级模型', group: 'amd' },
  { key: 'chatglmRefreshToken', env: 'CHATGLM_REFRESH_TOKEN', label: 'GLM 网页版凭证', group: 'web', secret: true },
  { key: 'chatglmModel', env: 'XCAI_CHATGLM_MODEL', label: 'GLM 网页版模型', group: 'web' },
  { key: 'qianwen', env: 'XCAI_QIANWEN_COOKIE', label: '千问国内版凭证', group: 'web', secret: true },
  { key: 'yuanbao', env: 'XCAI_YUANBAO_COOKIE', label: '腾讯元宝凭证', group: 'web', secret: true },
  { key: 'kukeBotKey', env: 'XCAI_BOT_KEY', label: 'KukeChat 机器人 Key', group: 'runtime', secret: true },
  { key: 'kukeApiBase', env: 'XCAI_KUKE_API_BASE', label: 'KukeChat API 地址', group: 'runtime' },
  { key: 'stateFile', env: 'XCAI_STATE_DIR', label: '状态文件', group: 'runtime' },
  { key: 'logLevel', env: 'XCAI_LOG_LEVEL', label: '日志级别', group: 'runtime' },
  { key: 'console', env: 'XCAI_CONSOLE_PORT', label: '控制台监听', group: 'runtime' },
  { key: 'stateSync', env: 'XCAI_STATE_SYNC_URL', label: 'State 同步', group: 'runtime' },
];

export const SCHEMA_SECTIONS = [
  {
    id: 'model', title: '模型与接入', subtitle: 'Model & Providers', icon: 'cpu',
    description: '全局主模型、思考档位与 AMD 通道参数。网页通道（GLM 网页 / 千问 / 元宝）只能在「群聊」里按群手动选择。',
  },
  {
    id: 'limits', title: '限流与重试', subtitle: 'Rate Limit & Retry', icon: 'gauge',
    description: 'AMD 免费额度对并发与速率敏感：主模型和自动降级模型共用同一个串行队列，429 时同步暂停。',
  },
  {
    id: 'reply', title: '群聊行为', subtitle: 'Conversation Behaviour', icon: 'message',
    description: '消息合批、多条气泡节奏与安全兜底。改动即时生效，无需重启。',
  },
];

/** 脱敏：只保留最后 4 位，绝不下发明文 */
export function maskSecret(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return `••••••••${s.slice(-4)}`;
}

/** 给前端用的公开 schema（去掉 resolver / 函数等内部字段） */
export function publicConfigSchema() {
  return {
    version: CONFIG_SCHEMA_VERSION,
    sections: SCHEMA_SECTIONS.map((s) => ({
      ...s,
      fields: EDITABLE_FIELDS.filter((f) => f.section === s.id).map((f) => ({ ...f })),
    })),
    readonly: READONLY_FIELDS.map((f) => ({ ...f })),
    thinkingOptions: THINKING_OPTIONS,
    amdCatalog: [...AMD_CATALOG],
  };
}

function describeKey(ready, hint) {
  return ready ? { set: true, masked: hint } : { set: false, masked: '' };
}

function last4(s) {
  const v = String(s || '').trim();
  if (!v) return '';
  return v.length <= 4 ? `••••（${v.length} 位）` : `••••${v.slice(-4)}`;
}

/**
 * 组装控制台配置视图。
 * @param {object} bot
 * @param {{ generated?: boolean }} opts
 */
export function buildConfigView(bot, { generated = false } = {}) {
  const c = bot.config || {};
  const editable = {};
  for (const f of EDITABLE_FIELDS) {
    const v = c[f.key];
    editable[f.key] = Array.isArray(v) ? [...v] : v;
  }
  editable.model = c.model || AMD_DEFAULT_MODEL;
  editable.amdFallbackModels = Array.isArray(c.amdFallbackModels) && c.amdFallbackModels.length
    ? [...c.amdFallbackModels] : [...AMD_FALLBACK_CHAIN];
  editable.chatglmNetworking = c.chatglmNetworking !== false;
  editable.thinking = c.thinking || 'fast';

  const mainProv = normalizeProviderId(bot.mainProvider || c.mainProvider, { fallback: 'amd' });
  const refreshToken = String(c.chatglmRefreshToken || '').trim();
  const cookieStr = String(c.chatglmCookieString || '').trim();
  const qianwenHint = bot.qianwenReady
    ? `已配置 · 用户 ${last4(c.qianwenUserId) || '—'} · Cookie ${String(c.qianwenCookie || '').length} 字符`
    : '';
  const yuanbaoHint = bot.yuanbaoReady
    ? `已配置 · Cookie ${String(c.yuanbaoCookie || '').length} 字符 · 签名头 ${Object.keys(c.yuanbaoHeaders || {}).length} 项`
    : '';
  const chatglmHint = refreshToken
    ? `refresh_token ${last4(refreshToken)}`
    : cookieStr ? `cookie ${last4(cookieStr)}` : '';

  const envRows = {
    mainProvider: {
      value: `${providerLabel(mainProv, true)}（${mainProv}）`, ready: true,
      note: bot.mainProvider !== normalizeProviderId(c.mainProvider || 'amd', { fallback: 'amd' }) ? '因缺少凭证已临时回退' : '',
    },
    amdBase: { value: c.amdBase || AMD_DEFAULT_BASE, ready: Boolean(c.amdBase) },
    amdApiKey: {
      ready: Boolean(String(c.amdApiKey || '').trim()), value: last4(c.amdApiKey),
      note: bot.amdReady ? '' : '未配置（AMD 通道不可用）',
    },
    amdFallbackEnv: {
      value: (editable.amdFallbackModels || []).join(' → '), ready: true,
      note: bot.fallback ? `已生效（${bot.fallback.models.join(' → ')}）` : (mainProv === 'amd' && !(editable.amdFallbackModels || []).some((m) => m !== c.model) ? '降级链与主模型重复，未启用（默认链应为 DeepSeek-V4.1-Flash → Hy4.1-flash）' : '未启用（缺 AMD Key）'),
    },
    chatglmRefreshToken: {
      ready: Boolean(refreshToken || cookieStr),
      value: refreshToken ? last4(refreshToken) : cookieStr ? last4(cookieStr) : '',
      note: cookieStr && !refreshToken ? `cookie 已配置（${cookieStr.length} 字符）` : '',
    },
    chatglmModel: { value: c.chatglmModel || PROVIDERS.chatglm.defaultModel, ready: Boolean(bot.chatglmReady) },
    qianwen: { ready: Boolean(bot.qianwenReady), value: qianwenHint },
    yuanbao: { ready: Boolean(bot.yuanbaoReady), value: yuanbaoHint },
    kukeBotKey: { ready: Boolean(String(c.botKey || '').trim()), value: last4(c.botKey) },
    kukeApiBase: { value: c.kukeApiBase || '', ready: true },
    stateFile: { value: c.stateFile || '', ready: true },
    logLevel: { value: c.logLevel || 'info', ready: true },
    console: { value: `${c.consoleHost || '127.0.0.1'}:${c.consolePort || 0}`, ready: true },
    stateSync: {
      value: bot.syncMode?.() === 'github' ? `GitHub Gist ${c.stateGhGist || '(首次推送自动创建)'}`
        : c.stateSyncUrl ? `${c.stateSyncUrl}（每 ${Math.round((c.stateSyncIntervalMs || 60000) / 1000)}s）` : '未配置',
      ready: Boolean(bot._syncConfigured?.()),
    },
  };

  const readonly = {};
  const env = [];
  for (const f of READONLY_FIELDS) {
    const row = envRows[f.key] || { value: '', ready: false };
    readonly[f.key] = row.secret ? row.value : row.value;
    readonly[`${f.key}Ready`] = Boolean(row.ready);
    // 密钥字段：row.value 已是脱敏提示（last4），set 以 ready（是否已配置）为准
    const isSet = f.secret ? Boolean(row.ready ?? row.value) : Boolean(row.ready);
    const item = {
      key: f.key, env: f.env, label: f.label, group: f.group,
      secret: Boolean(f.secret), set: isSet,
      value: row.value || '', masked: f.secret ? (row.value || '') : '', note: row.note || '',
    };
    env.push(item);
  }
  // 兼容旧控制台字段
  readonly.name = c.name;
  readonly.stateFile = c.stateFile;
  readonly.kukeApiBase = c.kukeApiBase;
  readonly.logLevel = c.logLevel;
  readonly.consoleHost = c.consoleHost;
  readonly.consolePort = c.consolePort;
  readonly.consolePasswordSource = generated ? '随机生成（本次启动有效，日志里有）' : '.env / 环境变量';
  readonly.stateSyncUrl = c.stateSyncUrl || '';
  readonly.stateSyncTokenSet = Boolean(c.stateSyncToken);
  readonly.stateSyncIntervalMs = c.stateSyncIntervalMs;
  readonly.mainProvider = mainProv;
  readonly.qianwenModel = qianwenModelLabel(c.qianwenModel);
  readonly.qianwenGroupId = c.qianwenGroupId || '';
  readonly.yuanbaoChatModelId = c.yuanbaoChatModelId || 'deep_seek';
  readonly.yuanbaoReady = Boolean(bot.yuanbaoReady);
  readonly.amdModel = c.model || AMD_DEFAULT_MODEL;
  readonly.amdBase = c.amdBase || AMD_DEFAULT_BASE;
  readonly.amdReady = Boolean(bot.amdReady);
  readonly.chatglmModel = c.chatglmModel || 'glm-5.4';
  readonly.chatglmReady = Boolean(bot.chatglmReady);
  readonly.runtimeConfigFile = 'runtime.json（.state 目录下）';

  return {
    editable,
    readonly,
    env,
    schema: publicConfigSchema(),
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
  };
}

/**
 * 校验可热改字段（供控制台先做一道 schema 校验；最终仍由 bot.applyRuntimeConfig 兜底）。
 * @returns {{ ok: boolean, errors: Record<string,string>, patch: object }}
 */
export function validateEditablePatch(patch = {}) {
  const errors = {};
  const out = {};
  const byKey = new Map(EDITABLE_FIELDS.map((f) => [f.key, f]));
  for (const [key, raw] of Object.entries(patch || {})) {
    const f = byKey.get(key);
    if (!f) { errors[key] = '未知配置项'; continue; }
    if (f.type === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) { errors[key] = '必须是数字'; continue; }
      if (f.min !== undefined && n < f.min) { errors[key] = `不能小于 ${f.min}`; continue; }
      if (f.max !== undefined && n > f.max) { errors[key] = `不能大于 ${f.max}`; continue; }
      out[key] = n;
    } else if (f.type === 'boolean') {
      out[key] = !(raw === false || /^(false|0|no|off)$/i.test(String(raw).trim()));
    } else if (f.type === 'select') {
      const v = String(raw ?? '').trim();
      if (f.options && f.options.length && !f.options.some((o) => o.value === v)) {
        errors[key] = '不是可选项'; continue;
      }
      out[key] = v;
    } else if (f.type === 'text') {
      const v = String(raw ?? '').trim();
      if (!v) { errors[key] = '不能为空'; continue; }
      if (f.maxLength && v.length > f.maxLength) { errors[key] = `长度不能超过 ${f.maxLength}`; continue; }
      if (f.pattern && !new RegExp(f.pattern).test(v)) { errors[key] = '包含不允许的字符'; continue; }
      out[key] = v;
    } else if (f.type === 'tags') {
      const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，\s]+/))
        .map((x) => String(x || '').trim()).filter(Boolean);
      const uniq = [...new Set(list)];
      if (f.minItems && uniq.length < f.minItems) { errors[key] = `至少 ${f.minItems} 个`; continue; }
      if (f.maxItems && uniq.length > f.maxItems) { errors[key] = `最多 ${f.maxItems} 个`; continue; }
      if (uniq.some((x) => !/^[A-Za-z0-9._:-]{1,64}$/.test(x))) { errors[key] = '模型名只能包含字母/数字/._:-'; continue; }
      out[key] = uniq;
    } else {
      out[key] = raw;
    }
  }
  return { ok: Object.keys(errors).length === 0, errors, patch: out };
}
