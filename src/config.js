import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AMD_DEFAULT_MODEL, AMD_FALLBACK_CHAIN, AMD_DEFAULT_BASE, normalizeAmdModel, normalizeThinkingLevel } from './providers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

/**
 * 极简 .env 加载（项目根目录的 .env）。
 * 规则：KEY=VALUE、# 开头为注释、支持成对引号；**不覆盖**已存在的真实环境变量。
 * 这样本地把 token 写进 .env 就不必每次 set 环境变量；云端用平台自带的变量注入即可。
 */
function loadDotEnv() {
  const file = path.join(ROOT, '.env');
  if (!existsSync(file)) return;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    // 单测环境（node --test）不把真实同步/云凭证/AI Key/模型配置注入进程：
    // 否则测试里的 bot.attachDriver 会真跟 GitHub Gist 双向同步，把用例数据写进线上 state，
    // 或者真实 .env 里的主模型/Key 让用例结果随本机环境漂移。
    if (process.env.NODE_TEST_CONTEXT
      && /^(XCAI_STATE_GH_|XCAI_STATE_SYNC_URL$|XCAI_STATE_SYNC_TOKEN$|XCAI_STATE_SYNC_INTERVAL_MS$|XCAI_QIANWEN_COOKIE$|XCAI_QIANWEN_XSRF_TOKEN$|XCAI_QIANWEN_USER_ID$|XCAI_QIANWEN_DEVICE_ID$|XCAI_QIANWEN_SESSION_FILE$|XCAI_YUANBAO_COOKIE$|XCAI_YUANBAO_HEADERS$|XCAI_YUANBAO_SESSION_FILE$|XCAI_MODEL$|XCAI_CHATGLM_MODEL$|XCAI_THINKING$|XCAI_NETWORKING$|XCAI_MAIN_PROVIDER$|XCAI_FALLBACK_|XCAI_AMD_|AMD_|HY4_|XCAI_HY4_|ZAI_|XCAI_ZAI_)/.test(key)) {
      continue;
    }
    let value = line.slice(eq + 1).trim();
    // 去掉行内注释（引号内的 # 不动）
    if (!/^['"]/.test(value)) value = value.replace(/\s+#.*$/, '').trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

/**
 * 默认配置：
 *  - 主模型默认 AMD GPU Cloud GLM-5.3-Flash，自动降级链 DeepSeek-V4.1-Flash → Hy4.1-flash；
 *  - 网页通道（chatglm / qianwen-web / yuanbao-web）只能在控制台按群手动选择；
 *  - 思考档位默认最低档 fast。
 */
const defaults = {
  name: 'XCAI',

  // 全局默认模型（主模型为 amd 时使用）与默认提供方
  model: process.env.XCAI_MODEL || AMD_DEFAULT_MODEL,
  // GLM 网页版模型（chatglm 通道用；只在控制台手动选 chatglm 时使用）
  chatglmModel: process.env.XCAI_CHATGLM_MODEL || 'glm-5.4',
  // 主模型提供方：'amd'（默认）| 'chatglm' | 'qianwen-web' | 'yuanbao-web'（旧版 zai/hy4 会迁移到 amd）
  mainProvider: process.env.XCAI_MAIN_PROVIDER || 'amd',
  thinking: process.env.XCAI_THINKING || 'fast',   // fast | deep | max

  // GLM 网页凭证
  chatglmRefreshToken: process.env.CHATGLM_REFRESH_TOKEN || '',
  chatglmCookieString: process.env.CHATGLM_COOKIE_STRING || '',

  // AMD GPU Cloud（OpenAI 兼容 API）：GLM-5.3-Flash（默认主模型）+ DeepSeek-V4.1-Flash → Hy4.1-flash（自动降级）
  // key 在 https://developer.amd.com.cn 创建；旧变量 HY4_API_KEY / XCAI_HY4_BASE 仍只读兼容
  amdApiKey: process.env.XCAI_AMD_API_KEY || process.env.HY4_API_KEY || process.env.XCAI_HY4_API_KEY || '',
  amdBase: process.env.XCAI_AMD_BASE || process.env.XCAI_HY4_BASE || AMD_DEFAULT_BASE,
  amdTimeout: Number(process.env.XCAI_AMD_TIMEOUT || 120000),
  // 限流器：同一 key 串行排队（主模型 + 自动降级共享）；默认 1 并发、间隔 800ms
  amdConcurrency: Number(process.env.XCAI_AMD_CONCURRENCY || 1),
  amdMinIntervalMs: Number(process.env.XCAI_AMD_MIN_INTERVAL_MS || 800),
  amdMaxRetries: Number(process.env.XCAI_AMD_MAX_RETRIES || 2),
  // 自动降级模型链（AMD 内部，按顺序尝试；逗号分隔）
  amdFallbackModels: (process.env.XCAI_AMD_FALLBACK_MODELS || AMD_FALLBACK_CHAIN.join(','))
    .split(',').map((s) => s.trim()).filter(Boolean),
  // 粘性降级窗口（ms）：主模型繁忙/异常降级成功后，接下来这段时间该会话直接走降级模型，
  // 不再每轮先撞一次繁忙的主模型（0 = 关闭，每轮都先试主模型）
  amdFallbackStickyMs: Number(process.env.XCAI_AMD_FALLBACK_STICKY_MS ?? 90000),

  historyLimit: 50,          // 仅首轮注入的历史条数（之后由模型会话维护）
  historyChars: 2500,        // 首轮历史的总字符上限，避免几百条刷屏把提示词冲淡
  maxToolRounds: 8,
  // 自主续发：机器人可以像真人一样连发几条（自己判断该不该继续）
  echoLimit: Number(process.env.XCAI_ECHO_LIMIT || 6),      // 连续条数上限
  echoWindowMs: Number(process.env.XCAI_ECHO_WINDOW_MS || 300000), // 一条链路最长持续时间（0 = 不限）
  // 安全拦截兜底：模型被平台拦成空回复/模板道歉时，先让模型自己重说一遍；
  // 还不行就用 assets/兜底回复.txt 里的一句真人话带过（不要装死）。同会话有冷却，避免刷屏。
  guardCooldownMs: Number(process.env.XCAI_GUARD_COOLDOWN_MS || 30000),
  guardRewrite: process.env.XCAI_GUARD_REWRITE !== 'false',
  // chatglm 每次刷新都会轮换 refresh_token，旧的随后失效 —— 必须落盘新的，
  // 否则重启时 .env 里那个已经作废，会报 40102。无持久卷的容器可设 false。
  persistCredentials: process.env.XCAI_PERSIST_CREDENTIALS !== 'false',
  storageDir: process.env.XCAI_STATE_DIR || path.join(ROOT, '.state'),

  // 千问国内版（www.qianwen.com，chat2.qianwen.com 接口）：SSO Cookie + XSRF 鉴权，Cookie 有效期以月计。
  // 推荐用 `npm run qianwen:login` 从已登录的 Edge 导出到 <storageDir>/qianwen-session.json，启动自动加载。
  qianwenBase: process.env.XCAI_QIANWEN_BASE || 'https://chat2.qianwen.com',
  qianwenModel: process.env.XCAI_QIANWEN_MODEL || 'tongyi-qwen38-flash-model',
  qianwenGroupId: process.env.XCAI_QIANWEN_GROUP_ID ?? 'df34e49afa234454a6a0b683d80fc53b',
  qianwenTimeout: Number(process.env.XCAI_QIANWEN_TIMEOUT || 60000),
  qianwenCookie: process.env.XCAI_QIANWEN_COOKIE || '',
  qianwenXsrfToken: process.env.XCAI_QIANWEN_XSRF_TOKEN || '',
  qianwenUserId: process.env.XCAI_QIANWEN_USER_ID || '',
  qianwenDeviceId: process.env.XCAI_QIANWEN_DEVICE_ID || '',
  qianwenSessionFile: process.env.XCAI_QIANWEN_SESSION_FILE || '',
  // 腾讯元宝（yuanbao.tencent.com，DeepSeek 思考模式）：登录 Cookie + 浏览器 qimei SDK 生成的设备签名头。
  yuanbaoBase: process.env.XCAI_YUANBAO_BASE || 'https://yuanbao.tencent.com',
  yuanbaoChatModelId: process.env.XCAI_YUANBAO_CHAT_MODEL_ID || 'deep_seek',
  yuanbaoAgentId: process.env.XCAI_YUANBAO_AGENT_ID || 'naQivTmsDa',
  yuanbaoProjectId: process.env.XCAI_YUANBAO_PROJECT_ID || '14203b7b22a140109814d4b1cdeb4552',
  yuanbaoTimeout: Number(process.env.XCAI_YUANBAO_TIMEOUT || 90000),
  yuanbaoCookie: process.env.XCAI_YUANBAO_COOKIE || '',
  yuanbaoHeaders: process.env.XCAI_YUANBAO_HEADERS || '',
  yuanbaoSessionFile: process.env.XCAI_YUANBAO_SESSION_FILE || '',
  // Vercel 轮询端点的保护 Key（可选）：配了以后 /api/poll 必须带 ?key= 或 x-poll-key 头
  pollKey: process.env.XCAI_POLL_KEY || '',

  // 运行期控制台（本地 Web 面板：概览/群聊/配置/日志）。默认关闭；配端口或 XCAI_CONSOLE=1 开启。
  consolePort: Number(process.env.XCAI_CONSOLE_PORT || (process.env.XCAI_CONSOLE === '1' ? 7788 : 0)),
  consoleHost: process.env.XCAI_CONSOLE_HOST || '127.0.0.1',
  consolePassword: process.env.XCAI_CONSOLE_PASSWORD || '',
  // 本地与云端（Render）state 同步：云端 XCAI_STATE_SYNC_URL 指向本机控制台（或任意实现了同步端点的地址）
  stateSyncUrl: process.env.XCAI_STATE_SYNC_URL || '',
  stateSyncToken: process.env.XCAI_STATE_SYNC_TOKEN || '',
  stateSyncIntervalMs: Number(process.env.XCAI_STATE_SYNC_INTERVAL_MS || 60000),
  stateGhToken: process.env.XCAI_STATE_GH_TOKEN || '',
  stateGhGist: process.env.XCAI_STATE_GH_GIST || '',
  stateGhFile: process.env.XCAI_STATE_GH_FILE || 'xcai-state.json',
  stateGhApi: process.env.XCAI_STATE_GH_API || 'https://api.github.com',

  // 联网搜索：只有 chatglm 网页版自带（meta_data.is_networking=true）；其它通道没有联网能力。
  // XCAI_NETWORKING 保留为环境变量别名，内部统一叫 chatglmNetworking。
  chatglmNetworking: process.env.XCAI_NETWORKING !== 'false',
  // 时区（getTime 工具与时间戳展示用）
  timezone: process.env.XCAI_TIMEZONE || 'Asia/Shanghai',

  // 群聊驱动：kuke（真实云端，默认）| demo（本地命令行模拟）
  chatDriver: process.env.XCAI_CHAT_DRIVER || 'kuke',
  // KukeChat Bot API
  botKey: process.env.XCAI_BOT_KEY || process.env.KUKE_BOT_KEY || '',
  kukeApiBase: process.env.XCAI_KUKE_API_BASE || 'https://chat-api.kuke.ink/api/v1',
  kukeWsUrl: process.env.XCAI_KUKE_WS_URL || 'wss://chat-api.kuke.ink/bot/ws',
  kukeUserToken: process.env.XCAI_KUKE_USER_TOKEN || '',
  kukeUsername: process.env.XCAI_KUKE_USERNAME || '',
  kukePassword: process.env.XCAI_KUKE_PASSWORD || '',
  logLevel: process.env.XCAI_LOG_LEVEL || 'info',
  // 网页通道遇到限流（429/10061）后的冷却：期间不再打接口，先把消息攒着，冷却结束一起补回
  rateLimitCooldownMs: Number(process.env.XCAI_RATE_LIMIT_COOLDOWN_MS || 60000),
  rateLimitMaxCooldownMs: Number(process.env.XCAI_RATE_LIMIT_MAX_COOLDOWN_MS || 1800000),
  // WS 重连熔断：连续失败上限 / 退避封顶 / 熔断后探活间隔
  kukeMaxReconnectAttempts: Number(process.env.XCAI_KUKE_MAX_RECONNECT || 6),
  kukeReconnectMaxDelayMs: Number(process.env.XCAI_KUKE_RECONNECT_MAX_DELAY_MS || 300000),
  kukeProbeIntervalMs: Number(process.env.XCAI_KUKE_PROBE_INTERVAL_MS || 900000),
  // 一次回复拆成多条气泡时，气泡之间的间隔（ms）。0 = 立刻连发。
  multiMsgDelayMs: Number(process.env.XCAI_MULTI_MSG_DELAY_MS || 300),
  // 是否允许模型用 <done/> 提前结束这一轮（跳过回声）。默认关闭。
  allowModelDone: process.env.XCAI_ALLOW_DONE === 'true',
  botCard: null,
  testGroupCard: {
    type: 'group',
    conversation_id: 2248,
    title: 'XCAI TEST',
    avatar_url: 'https://kukechat.cn-nb1.rains3.com/avatars/9509b1878a20414ba767b55f28710086.jpg',
    description: 'XCAI TEST',
    category: 'AI测试',
    member_count: 995,
    join_mode: 'open',
    auto_approve: false,
    invite_token: 'l3glCnCJtP7YbD9pCaxj49',
    invite_url: 'https://ccw.site/detail/66d52d2366bfcb0e0b42e7c8?invite=LHbUrI84cL01cR39At5Jpm',
  },
  // 同一波消息的合并窗口（毫秒）：Kuke 把「文字 + 图片」拆成两条事件同时发，
  // 留一点时间攒成一轮，图片才能和那句"看看这个图"一起交给模型。设 0 关闭。
  // 消息防抖合批：每来一条新消息就再等 batchMs（默认 2s）看有没有后续；直到安静这么久才提交，
  // 多条按原格式一起给模型（0 = 关闭）。batchMaxWaitMs 是防刷屏饿死的硬上限（默认 30s，0 = 不限）。
  batchMs: Number(process.env.XCAI_BATCH_MS ?? 2000) || 0,
  batchMaxWaitMs: Number(process.env.XCAI_BATCH_MAX_WAIT_MS ?? 30000) || 0,
  // 低活跃群聊节流（每群独立状态）：默认开启。频率低时先把消息攒着不请求模型；
  // 触发条件：1 分钟内 ≥ throttleBurstCount 条真人消息 / 消息里含 XCAI 等字样 / 直接交互（进群、戳一戳、按钮）。
  // 触发后进入活跃期，活跃期内正常响应；连续 throttleIdleMs（默认 6 分 7 秒 = 367000ms）没有真人消息 → 回到节流模式。
  throttleEnabled: process.env.XCAI_THROTTLE !== 'false',
  throttleIdleMs: Number(process.env.XCAI_THROTTLE_IDLE_MS ?? 367000),
  throttleBurstWindowMs: Number(process.env.XCAI_THROTTLE_BURST_WINDOW_MS ?? 60000),
  throttleBurstCount: Number(process.env.XCAI_THROTTLE_BURST_COUNT ?? 2),
  // 群友在接话：节流模式下，如果群里最近一条消息是机器人自己发的（群友像在回复 XCAI），
  // 且距那条消息不超过这个时长（默认 30 分钟，与活跃期 6 分 7 秒无关），单条也继续响应。
  throttleFollowupWindowMs: Number(process.env.XCAI_THROTTLE_FOLLOWUP_WINDOW_MS ?? 1800000),

  // 注意：**必须在 loadConfig() 里算**（见下方 stateFile）。
  stateFile: '',
};

/** 读取 config.json（若存在）并与默认值合并；环境变量优先级更高 */
function normalizeMainProviderForModel(input) {
  const s = String(input ?? '').trim().toLowerCase();
  if (!s || ['amd','hy4','zai','z.ai'].includes(s)) return 'amd';
  return s;
}

export function loadConfig(overrides = {}) {
  const configFile = path.join(ROOT, 'config.json');
  let fileConfig = {};
  if (existsSync(configFile)) {
    try {
      fileConfig = JSON.parse(readFileSync(configFile, 'utf8'));
    } catch (e) {
      console.warn('[config] config.json 解析失败，忽略:', e.message);
    }
  }
  const env = {};
  const map = {
    CHATGLM_REFRESH_TOKEN: 'chatglmRefreshToken',
    CHATGLM_COOKIE_STRING: 'chatglmCookieString',
    XCAI_MODEL: 'model',
    XCAI_CHATGLM_MODEL: 'chatglmModel',
    XCAI_MAIN_PROVIDER: 'mainProvider',
    XCAI_THINKING: 'thinking',
    XCAI_CHAT_DRIVER: 'chatDriver',
    XCAI_BOT_KEY: 'botKey',
    KUKE_BOT_KEY: 'botKey',
    XCAI_KUKE_API_BASE: 'kukeApiBase',
    XCAI_KUKE_WS_URL: 'kukeWsUrl',
    XCAI_KUKE_USER_TOKEN: 'kukeUserToken',
    XCAI_KUKE_USERNAME: 'kukeUsername',
    XCAI_KUKE_PASSWORD: 'kukePassword',
    XCAI_LOG_LEVEL: 'logLevel',
    XCAI_BATCH_MS: 'batchMs',
    XCAI_BATCH_MAX_WAIT_MS: 'batchMaxWaitMs',
    XCAI_THROTTLE: 'throttleEnabled',
    XCAI_THROTTLE_IDLE_MS: 'throttleIdleMs',
    XCAI_THROTTLE_BURST_WINDOW_MS: 'throttleBurstWindowMs',
    XCAI_THROTTLE_BURST_COUNT: 'throttleBurstCount',
    XCAI_THROTTLE_FOLLOWUP_WINDOW_MS: 'throttleFollowupWindowMs',
    XCAI_RATE_LIMIT_COOLDOWN_MS: 'rateLimitCooldownMs',
    XCAI_RATE_LIMIT_MAX_COOLDOWN_MS: 'rateLimitMaxCooldownMs',
    XCAI_KUKE_MAX_RECONNECT: 'kukeMaxReconnectAttempts',
    XCAI_KUKE_RECONNECT_MAX_DELAY_MS: 'kukeReconnectMaxDelayMs',
    XCAI_KUKE_PROBE_INTERVAL_MS: 'kukeProbeIntervalMs',
    XCAI_MULTI_MSG_DELAY_MS: 'multiMsgDelayMs',
    XCAI_ALLOW_DONE: 'allowModelDone',
    XCAI_NETWORKING: 'chatglmNetworking',
    XCAI_TIMEZONE: 'timezone',
    XCAI_ECHO_LIMIT: 'echoLimit',
    XCAI_ECHO_WINDOW_MS: 'echoWindowMs',
    XCAI_GUARD_COOLDOWN_MS: 'guardCooldownMs',
    XCAI_GUARD_REWRITE: 'guardRewrite',
    XCAI_PERSIST_CREDENTIALS: 'persistCredentials',
    // AMD GPU Cloud（旧版 HY4_* 只读兼容，放前面，XCAI_AMD_* 优先覆盖）
    HY4_API_KEY: 'amdApiKey',
    XCAI_HY4_API_KEY: 'amdApiKey',
    XCAI_HY4_BASE: 'amdBase',
    XCAI_AMD_API_KEY: 'amdApiKey',
    XCAI_AMD_BASE: 'amdBase',
    XCAI_AMD_TIMEOUT: 'amdTimeout',
    XCAI_AMD_CONCURRENCY: 'amdConcurrency',
    XCAI_AMD_MIN_INTERVAL_MS: 'amdMinIntervalMs',
    XCAI_AMD_MAX_RETRIES: 'amdMaxRetries',
    XCAI_AMD_FALLBACK_MODELS: 'amdFallbackModels',
    XCAI_AMD_FALLBACK_STICKY_MS: 'amdFallbackStickyMs',
    XCAI_QIANWEN_BASE: 'qianwenBase',
    XCAI_QIANWEN_MODEL: 'qianwenModel',
    XCAI_QIANWEN_GROUP_ID: 'qianwenGroupId',
    XCAI_QIANWEN_TIMEOUT: 'qianwenTimeout',
    XCAI_QIANWEN_COOKIE: 'qianwenCookie',
    XCAI_QIANWEN_XSRF_TOKEN: 'qianwenXsrfToken',
    XCAI_QIANWEN_USER_ID: 'qianwenUserId',
    XCAI_QIANWEN_DEVICE_ID: 'qianwenDeviceId',
    XCAI_QIANWEN_SESSION_FILE: 'qianwenSessionFile',
    XCAI_YUANBAO_BASE: 'yuanbaoBase',
    XCAI_YUANBAO_CHAT_MODEL_ID: 'yuanbaoChatModelId',
    XCAI_YUANBAO_AGENT_ID: 'yuanbaoAgentId',
    XCAI_YUANBAO_PROJECT_ID: 'yuanbaoProjectId',
    XCAI_YUANBAO_TIMEOUT: 'yuanbaoTimeout',
    XCAI_YUANBAO_COOKIE: 'yuanbaoCookie',
    XCAI_YUANBAO_HEADERS: 'yuanbaoHeaders',
    XCAI_YUANBAO_SESSION_FILE: 'yuanbaoSessionFile',
    XCAI_POLL_KEY: 'pollKey',
    XCAI_CONSOLE_PORT: 'consolePort',
    XCAI_CONSOLE_HOST: 'consoleHost',
    XCAI_CONSOLE_PASSWORD: 'consolePassword',
    XCAI_STATE_SYNC_URL: 'stateSyncUrl',
    XCAI_STATE_SYNC_TOKEN: 'stateSyncToken',
    XCAI_STATE_SYNC_INTERVAL_MS: 'stateSyncIntervalMs',
    XCAI_STATE_GH_TOKEN: 'stateGhToken',
    XCAI_STATE_GH_GIST: 'stateGhGist',
    XCAI_STATE_GH_FILE: 'stateGhFile',
    XCAI_STATE_GH_API: 'stateGhApi',
  };
  for (const [k, v] of Object.entries(map)) {
    if (process.env[k]) env[v] = process.env[k];
  }
  const merged = { ...defaults, ...fileConfig, ...env, ...overrides };
  // 兼容旧字段 isNetworking：只保留一个内部事实来源 chatglmNetworking
  if (overrides.isNetworking !== undefined && overrides.chatglmNetworking === undefined) {
    merged.chatglmNetworking = merged.isNetworking;
  } else if (fileConfig.isNetworking !== undefined && fileConfig.chatglmNetworking === undefined
    && overrides.isNetworking === undefined && overrides.chatglmNetworking === undefined) {
    merged.chatglmNetworking = fileConfig.isNetworking;
  }
  if (typeof merged.chatglmNetworking === 'string') {
    merged.chatglmNetworking = !/^(false|0|no|off)$/i.test(merged.chatglmNetworking.trim());
  }
  merged.chatglmNetworking = merged.chatglmNetworking !== false;
  merged.isNetworking = merged.chatglmNetworking; // 兼容别名（旧调用/旧控制台字段）
  if (typeof merged.throttleEnabled === 'string') {
    merged.throttleEnabled = !/^(false|0|no|off)$/i.test(merged.throttleEnabled.trim());
  }
  merged.throttleEnabled = merged.throttleEnabled !== false;
  if (!Number.isFinite(merged.throttleIdleMs) || merged.throttleIdleMs < 0) merged.throttleIdleMs = 367000;
  if (!Number.isFinite(merged.throttleBurstWindowMs) || merged.throttleBurstWindowMs <= 0) merged.throttleBurstWindowMs = 60000;
  if (!Number.isFinite(merged.throttleBurstCount) || merged.throttleBurstCount < 1) merged.throttleBurstCount = 2;
  if (!Number.isFinite(merged.throttleFollowupWindowMs) || merged.throttleFollowupWindowMs < 0) merged.throttleFollowupWindowMs = 1800000;

  // 思考档位归一（未知值回落到最低档 fast）
  merged.thinking = normalizeThinkingLevel(merged.thinking) || 'fast';

  // amdFallbackModels 归一化：env map / config.json 会把字符串直接盖上来，统一切成数组
  if (typeof merged.amdFallbackModels === 'string') {
    merged.amdFallbackModels = merged.amdFallbackModels.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (!Array.isArray(merged.amdFallbackModels)) merged.amdFallbackModels = [...AMD_FALLBACK_CHAIN];
  merged.amdFallbackModels = merged.amdFallbackModels.map((s) => String(s || '').trim()).filter(Boolean);
  if (!merged.amdFallbackModels.length) merged.amdFallbackModels = [...AMD_FALLBACK_CHAIN];

  // 宣传卡片 JSON 覆盖（XCAI_BOT_CARD / XCAI_TEST_GROUP_CARD，写坏 JSON 只告警用默认）
  for (const [envKey, key] of [['XCAI_BOT_CARD', 'botCard'], ['XCAI_TEST_GROUP_CARD', 'testGroupCard']]) {
    if (process.env[envKey]) {
      try { merged[key] = JSON.parse(process.env[envKey]); }
      catch (e) { console.warn(`[config] ${envKey} 不是合法 JSON，忽略（${e.message}）`); }
    }
  }
  // 千问国内版会话文件：默认 <storageDir>/qianwen-session.json；单测环境跳过
  if (!merged.qianwenSessionFile) {
    merged.qianwenSessionFile = path.join(merged.storageDir || path.join(ROOT, '.state'), 'qianwen-session.json');
  } else if (!path.isAbsolute(String(merged.qianwenSessionFile))) {
    merged.qianwenSessionFile = path.resolve(ROOT, String(merged.qianwenSessionFile));
  }
  if (!process.env.NODE_TEST_CONTEXT && existsSync(merged.qianwenSessionFile)) {
    try {
      const saved = JSON.parse(readFileSync(merged.qianwenSessionFile, 'utf8')) || {};
      for (const [from, to] of [['cookie', 'qianwenCookie'], ['xsrfToken', 'qianwenXsrfToken'], ['userId', 'qianwenUserId'], ['deviceId', 'qianwenDeviceId']]) {
        if (!merged[to] && saved[from]) merged[to] = String(saved[from]);
      }
    } catch { /* 读不到就算了 */ }
  }
  merged.qianwenCookie = String(merged.qianwenCookie || '').trim();
  merged.qianwenXsrfToken = String(merged.qianwenXsrfToken || '').trim();
  merged.qianwenUserId = String(merged.qianwenUserId || '').trim();
  merged.qianwenDeviceId = String(merged.qianwenDeviceId || '').trim();
  merged.qianwenGroupId = String(merged.qianwenGroupId ?? '').trim();
  if (!merged.qianwenDeviceId && merged.qianwenCookie) {
    const m = merged.qianwenCookie.match(/(?:^|;\s*)b-user-id=([^;\s]+)/);
    if (m) merged.qianwenDeviceId = m[1];
  }
  if (!merged.qianwenXsrfToken && merged.qianwenCookie) {
    const m = merged.qianwenCookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;\s]+)/);
    if (m) merged.qianwenXsrfToken = m[1];
  }
  // 元宝会话文件：默认 <storageDir>/yuanbao-session.json；单测环境跳过
  if (!merged.yuanbaoSessionFile) {
    merged.yuanbaoSessionFile = path.join(merged.storageDir || path.join(ROOT, '.state'), 'yuanbao-session.json');
  } else if (!path.isAbsolute(String(merged.yuanbaoSessionFile))) {
    merged.yuanbaoSessionFile = path.resolve(ROOT, String(merged.yuanbaoSessionFile));
  }
  if (!process.env.NODE_TEST_CONTEXT && existsSync(merged.yuanbaoSessionFile)) {
    try {
      const saved = JSON.parse(readFileSync(merged.yuanbaoSessionFile, 'utf8')) || {};
      if (!merged.yuanbaoCookie && saved.cookie) merged.yuanbaoCookie = String(saved.cookie);
      if (!merged.yuanbaoHeaders && saved.headers) {
        merged.yuanbaoHeaders = typeof saved.headers === 'string' ? saved.headers : JSON.stringify(saved.headers);
      }
      if (saved.agentId && !process.env.XCAI_YUANBAO_AGENT_ID) merged.yuanbaoAgentId = String(saved.agentId);
      if (saved.projectId && !process.env.XCAI_YUANBAO_PROJECT_ID) merged.yuanbaoProjectId = String(saved.projectId);
    } catch { /* 读不到就算了 */ }
  }
  if (typeof merged.yuanbaoHeaders === 'string' && merged.yuanbaoHeaders.trim()) {
    try { merged.yuanbaoHeaders = JSON.parse(merged.yuanbaoHeaders); }
    catch { merged.yuanbaoHeaders = {}; }
  }
  if (!merged.yuanbaoHeaders || typeof merged.yuanbaoHeaders !== 'object') merged.yuanbaoHeaders = {};
  merged.yuanbaoCookie = String(merged.yuanbaoCookie || '').trim();
  merged.amdApiKey = String(merged.amdApiKey || '').trim();
  merged.amdBase = String(merged.amdBase || AMD_DEFAULT_BASE).replace(/\/+$/, '');

  // 状态文件：显式给了就用给的，否则按当前环境变量算（便于测试/容器挂载）
  if (!merged.stateFile) {
    merged.stateFile = path.join(process.env.XCAI_STATE_DIR || path.join(ROOT, '.state'), 'state.json');
  }

  // 环境变量都是字符串，这里统一把数值/布尔字段转成正确类型
  for (const key of ['historyLimit', 'historyChars', 'maxToolRounds', 'echoLimit', 'echoWindowMs', 'guardCooldownMs', 'batchMs', 'batchMaxWaitMs', 'throttleIdleMs', 'throttleBurstWindowMs', 'throttleBurstCount', 'throttleFollowupWindowMs', 'rateLimitCooldownMs', 'rateLimitMaxCooldownMs', 'kukeMaxReconnectAttempts', 'kukeReconnectMaxDelayMs', 'kukeProbeIntervalMs', 'multiMsgDelayMs', 'consolePort', 'stateSyncIntervalMs', 'amdTimeout', 'amdConcurrency', 'amdMinIntervalMs', 'amdMaxRetries', 'amdFallbackStickyMs', 'qianwenTimeout', 'yuanbaoTimeout']) {
    if (merged[key] !== undefined) {
      const n = Number(merged[key]);
      if (Number.isFinite(n)) merged[key] = n;
    }
  }
  if (!Number.isFinite(merged.echoLimit) || merged.echoLimit < 1) merged.echoLimit = 6;
  if (!Number.isFinite(merged.echoWindowMs) || merged.echoWindowMs < 0) merged.echoWindowMs = 300000;
  if (!Number.isFinite(merged.guardCooldownMs) || merged.guardCooldownMs < 0) merged.guardCooldownMs = 30000;
  if (!Number.isFinite(merged.amdTimeout) || merged.amdTimeout < 1000) merged.amdTimeout = 120000;
  if (!Number.isFinite(merged.amdConcurrency) || merged.amdConcurrency < 1) merged.amdConcurrency = 1;
  if (!Number.isFinite(merged.amdMinIntervalMs) || merged.amdMinIntervalMs < 0) merged.amdMinIntervalMs = 800;
  if (!Number.isFinite(merged.amdMaxRetries) || merged.amdMaxRetries < 0) merged.amdMaxRetries = 2;
  // 旧 .env 里 XCAI_MODEL 还写着网页模型名（glm-5.4 等）时，主提供方是 AMD/自动就换回默认 AMD 模型；
  // 否则会拿 glm-5.4 去请求 AMD 接口必失败
  if ((normalizeMainProviderForModel(merged.mainProvider)) === 'amd') merged.model = normalizeAmdModel(merged.model);
  if (!Number.isFinite(merged.amdFallbackStickyMs) || merged.amdFallbackStickyMs < 0) merged.amdFallbackStickyMs = 90000;
  if (typeof merged.guardRewrite === 'string') {
    merged.guardRewrite = !/^(false|0|no|off)$/i.test(merged.guardRewrite.trim());
  }
  if (typeof merged.persistCredentials === 'string') {
    merged.persistCredentials = !/^(false|0|no|off)$/i.test(merged.persistCredentials.trim());
  }
  return merged;
}

/** 工具清单原文（assets/tools.txt）：提示词里用一次，模型调错工具时再补发一次 */
export function loadToolDefinitions() {
  return readFileSync(path.join(ROOT, 'assets', 'tools.txt'), 'utf8').trimEnd();
}

/** 加载系统提示词，并把 {{TOOL_DEFINITIONS}} 替换成工具清单 */
export function loadSystemPrompt(config) {
  const promptPath = path.join(ROOT, 'assets', '系统提示词.txt');
  let prompt = readFileSync(promptPath, 'utf8');
  prompt = prompt.replace('{{TOOL_DEFINITIONS}}', loadToolDefinitions());
  return prompt.replace(/XCAI/g, config.name);
}

/** 提示词指纹：内容变了只补发一次 <设定更新>，不再因此丢弃会话 */
export function promptFingerprint(prompt) {
  return createHash('md5').update(prompt).digest('hex').slice(0, 10);
}

/** 私聊宣传语（assets/宣传.txt）；缺文件时用内置一句话兜底 */
export function loadPromoText() {
  const file = path.join(ROOT, 'assets', '宣传.txt');
  try {
    const text = readFileSync(file, 'utf8').trim();
    if (text) return text;
  } catch { /* 缺文件用兜底 */ }
  return '我是 XCAI，这个群里的一个真人。@我或者叫我名字就能聊（私聊不太干活，回群里喊我）。';
}

/** 限流时的群内短提示（assets/限流提示.txt），随机挑一句，避免刷屏同一个句式 */
export function loadRateLimitLines() {
  const file = path.join(ROOT, 'assets', '限流提示.txt');
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length) return lines;
  } catch { /* 缺文件用兜底 */ }
  return ['我这卡了一下，你说的我都看着呢，等会儿接着聊'];
}

/**
 * 加载「安全拦截兜底话术」（assets/兜底回复.txt，一行一条）。
 * 仅当模型被平台安全策略拦成空回复/模板道歉、且二次改写也失败时才用。
 */
export function loadFallbackLines() {
  const file = path.join(ROOT, 'assets', '兜底回复.txt');
  try {
    const lines = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length) return lines;
  } catch {
    // 文件缺失时用内置最简话术，保证逻辑不中断
  }
  return ['这我整不了，换个话题吧', '别闹，这个我不接'];
}
