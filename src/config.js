import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
    // 单测环境（node --test）不把真实同步/云凭证/千问 token 注入进程：
    // 否则测试里的 bot.attachDriver 会真跟 GitHub Gist 双向同步，把用例数据写进线上 state。
    if (process.env.NODE_TEST_CONTEXT
      && /^(XCAI_STATE_GH_|XCAI_STATE_SYNC_URL$|XCAI_STATE_SYNC_TOKEN$|XCAI_STATE_SYNC_INTERVAL_MS$|XCAI_QIANWEN_COOKIE$|XCAI_QIANWEN_XSRF_TOKEN$|XCAI_QIANWEN_USER_ID$|XCAI_QIANWEN_DEVICE_ID$|XCAI_QIANWEN_SESSION_FILE$|XCAI_YUANBAO_COOKIE$|XCAI_YUANBAO_HEADERS$|XCAI_YUANBAO_SESSION_FILE$|XCAI_FALLBACK_PROVIDER$|XCAI_MAIN_PROVIDER$|ZAI_API_KEY$|XCAI_ZAI_|HY4_API_KEY$|XCAI_HY4_)/.test(key)) {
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

/** 默认配置：AI 服务只有 chatglm.cn（GLM-5.4） */
const defaults = {
  name: 'XCAI',

  // GLM 凭证与模型
  chatglmRefreshToken: process.env.CHATGLM_REFRESH_TOKEN || '',
  chatglmCookieString: process.env.CHATGLM_COOKIE_STRING || '',
  model: process.env.XCAI_MODEL || 'glm-5.4',
  // 主模型提供方：'chatglm'（GLM 网页协议）| 'qianwen-web'（千问国内版）| 'yuanbao-web'（元宝 DeepSeek 思考）| 'zai'（Z.AI 开放平台 API）| 'hy4'（AMD GPU Cloud Hy4-flash）
  mainProvider: process.env.XCAI_MAIN_PROVIDER || 'chatglm',
  thinking: process.env.XCAI_THINKING || 'deep',   // fast | deep | max
  // Z.AI 开放平台（OpenAI 兼容 API）：GLM-4.7-Flash 免费模型，可作主模型（控制台手动选择）或降级通道。
  // key 在 https://z.ai/manage-apikey/apikey-list 创建；base 默认 https://api.z.ai/api/paas/v4
  zaiApiKey: process.env.ZAI_API_KEY || process.env.XCAI_ZAI_API_KEY || '',
  zaiBase: process.env.XCAI_ZAI_BASE || 'https://api.z.ai/api/paas/v4',
  zaiModel: process.env.XCAI_ZAI_MODEL || 'glm-4.7-flash',
  zaiTimeout: Number(process.env.XCAI_ZAI_TIMEOUT || 60000),
  // AMD GPU Cloud（OpenAI 兼容 API）：Hy4-flash（支持视觉/工具/思考），可作主模型（控制台手动选择）或降级通道。
  // key 在 https://developer.amd.com.cn 创建；base 默认 https://developer.amd.com.cn/radeon/api/v1
  hy4ApiKey: process.env.HY4_API_KEY || process.env.XCAI_HY4_API_KEY || '',
  hy4Base: process.env.XCAI_HY4_BASE || 'https://developer.amd.com.cn/radeon/api/v1',
  hy4Model: process.env.XCAI_HY4_MODEL || 'Hy4-flash',
  hy4Timeout: Number(process.env.XCAI_HY4_TIMEOUT || 60000),
  historyLimit: 50,          // 仅首轮注入的历史条数（之后由 GLM 会话维护）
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

  // 主对话限流降级（可选）：chatglm 撞 429/10061 时改用任意 OpenAI 兼容服务商顶一轮。
  // 实测可用的两家（都是裸 Bearer 鉴权）：
  // - DeepSeek：XCAI_FALLBACK_BASE=https://api.deepseek.com  XCAI_FALLBACK_MODELS=deepseek-chat
  //   （key 在 platform.deepseek.com 申请，充值制）
  // - 豆包/火山方舟：XCAI_FALLBACK_BASE=https://ark.cn-beijing.volces.com/api/v3
  //   XCAI_FALLBACK_MODELS=<控制台创建的推理接入点 ep-xxxx>（有免费额度）
  // 不配 Key 则没有降级通道，限流时走原有冷却流程。
  fallbackBase: process.env.XCAI_FALLBACK_BASE || '',
  fallbackKey: process.env.XCAI_FALLBACK_KEY || '',
  fallbackModels: (process.env.XCAI_FALLBACK_MODELS || 'deepseek-chat')
    .split(',').map((s) => s.trim()).filter(Boolean),
  // 降级请求超时（毫秒）：太久不如早点转冷却流程
  fallbackTimeout: Number(process.env.XCAI_FALLBACK_TIMEOUT || 20000),
  // 备用通道顺序：留空=自动（OpenAI 兼容优先，千问国内版排后面）；
  // 可显式写 'openai' / 'qianwen-web' / 'openai,qianwen-web' / 'qianwen-web,openai'
  fallbackProvider: process.env.XCAI_FALLBACK_PROVIDER || '',
  // 千问国内版（www.qianwen.com，chat2.qianwen.com 接口）：SSO Cookie + XSRF 鉴权，Cookie 有效期以月计。
  // 推荐用 `npm run qianwen:login` 从已登录的 Edge 导出到 <storageDir>/qianwen-session.json，启动自动加载。
  qianwenBase: process.env.XCAI_QIANWEN_BASE || 'https://chat2.qianwen.com',
  // 模型 code：tongyi-qwen38-flash-model = Qwen3.8-Flash（默认）；Qwen = Qwen-快速
  qianwenModel: process.env.XCAI_QIANWEN_MODEL || 'tongyi-qwen38-flash-model',
  // 机器人新建的千问对话统一放进这个分组（默认是已建好的「XCAI」分组，留空则放到未分组）
  qianwenGroupId: process.env.XCAI_QIANWEN_GROUP_ID ?? 'df34e49afa234454a6a0b683d80fc53b',
  qianwenTimeout: Number(process.env.XCAI_QIANWEN_TIMEOUT || 60000),
  qianwenCookie: process.env.XCAI_QIANWEN_COOKIE || '',
  qianwenXsrfToken: process.env.XCAI_QIANWEN_XSRF_TOKEN || '',
  qianwenUserId: process.env.XCAI_QIANWEN_USER_ID || '',
  qianwenDeviceId: process.env.XCAI_QIANWEN_DEVICE_ID || '',
  qianwenSessionFile: process.env.XCAI_QIANWEN_SESSION_FILE || '',
  // 腾讯元宝（yuanbao.tencent.com，DeepSeek 思考模式）：登录 Cookie + 浏览器 qimei SDK 生成的设备签名头。
  // 推荐用 `npm run yuanbao:login` 从已登录 Edge 被动抓一次真实 /api/chat 请求头导出到 <storageDir>/yuanbao-session.json。
  yuanbaoBase: process.env.XCAI_YUANBAO_BASE || 'https://yuanbao.tencent.com',
  yuanbaoChatModelId: process.env.XCAI_YUANBAO_CHAT_MODEL_ID || 'deep_seek', // 只要 DeepSeek 思考模式
  yuanbaoAgentId: process.env.XCAI_YUANBAO_AGENT_ID || 'naQivTmsDa',
  yuanbaoProjectId: process.env.XCAI_YUANBAO_PROJECT_ID || '14203b7b22a140109814d4b1cdeb4552',
  yuanbaoTimeout: Number(process.env.XCAI_YUANBAO_TIMEOUT || 90000),
  yuanbaoCookie: process.env.XCAI_YUANBAO_COOKIE || '',
  yuanbaoHeaders: process.env.XCAI_YUANBAO_HEADERS || '',
  yuanbaoSessionFile: process.env.XCAI_YUANBAO_SESSION_FILE || '',
  // Vercel 轮询端点的保护 Key（可选）：配了以后 /api/poll 必须带 ?key= 或 x-poll-key 头
  pollKey: process.env.XCAI_POLL_KEY || '',

  // 运行期控制台（本地 Web 面板：模拟群聊/配置/日志/接管消息）。默认关闭；配端口或 XCAI_CONSOLE=1 开启。
  consolePort: Number(process.env.XCAI_CONSOLE_PORT || (process.env.XCAI_CONSOLE === '1' ? 7788 : 0)),
  consoleHost: process.env.XCAI_CONSOLE_HOST || '127.0.0.1',
  // 控制台登录密码；留空则启动时随机生成并打印在日志里（不会落盘）
  consolePassword: process.env.XCAI_CONSOLE_PASSWORD || '',
  // 本地与云端（Render）state 同步：云端 XCAI_STATE_SYNC_URL 指向本机控制台（或任意实现了同步端点的地址）
  stateSyncUrl: process.env.XCAI_STATE_SYNC_URL || '',
  stateSyncToken: process.env.XCAI_STATE_SYNC_TOKEN || '',
  stateSyncIntervalMs: Number(process.env.XCAI_STATE_SYNC_INTERVAL_MS || 60000),
  // GitHub 私密 Gist 同步（不想暴露本机 7788 时用这个）：token 只要 gist 读写权限；
  // gist id 可留空（首次推送自动创建并回传，日志/本地文件里能看到，云端需填同一个 id）
  stateGhToken: process.env.XCAI_STATE_GH_TOKEN || '',
  stateGhGist: process.env.XCAI_STATE_GH_GIST || '',
  stateGhFile: process.env.XCAI_STATE_GH_FILE || 'xcai-state.json',
  stateGhApi: process.env.XCAI_STATE_GH_API || 'https://api.github.com',

  // 联网搜索：**GLM 自带联网**（meta_data.is_networking=true）。
  // 2026-12-12 实测：开启后问当天新闻能返回带来源链接的实时内容，帧里出现 tool_calls/tool_result；
  // 关闭则模型明确回答"我没有联网能力"。所以联网就靠这个，别再依赖 Bing 抓取。
  isNetworking: process.env.XCAI_NETWORKING !== 'false',
  // 时区（getTime 工具与时间戳展示用）
  timezone: process.env.XCAI_TIMEZONE || 'Asia/Shanghai',

  // 群聊驱动：kuke（真实云端，默认）| demo（本地命令行模拟）
  chatDriver: process.env.XCAI_CHAT_DRIVER || 'kuke',
  // KukeChat Bot API
  botKey: process.env.XCAI_BOT_KEY || process.env.KUKE_BOT_KEY || '',
  kukeApiBase: process.env.XCAI_KUKE_API_BASE || 'https://chat-api.kuke.ink/api/v1',
  kukeWsUrl: process.env.XCAI_KUKE_WS_URL || 'wss://chat-api.kuke.ink/bot/ws',
  // 可选：KukeChat 用户访问令牌（动态广场 / GameJam 组队 / 用户 CCW 详情等社区接口需要；Bot Key 访问不了）
  kukeUserToken: process.env.XCAI_KUKE_USER_TOKEN || '',
  kukeUsername: process.env.XCAI_KUKE_USERNAME || '',
  kukePassword: process.env.XCAI_KUKE_PASSWORD || '',
  logLevel: process.env.XCAI_LOG_LEVEL || 'info',
  // chatglm 限流（429/10061）后的冷却：期间不再打接口，先把消息攒着，冷却结束一起补回
  rateLimitCooldownMs: Number(process.env.XCAI_RATE_LIMIT_COOLDOWN_MS || 60000),
  // 限流指数退避封顶（默认 30 分钟；实测 GLM 限流常持续 ~1 小时）
  rateLimitMaxCooldownMs: Number(process.env.XCAI_RATE_LIMIT_MAX_COOLDOWN_MS || 1800000),
  // WS 重连熔断：连续失败上限 / 退避封顶 / 熔断后探活间隔
  kukeMaxReconnectAttempts: Number(process.env.XCAI_KUKE_MAX_RECONNECT || 6),
  kukeReconnectMaxDelayMs: Number(process.env.XCAI_KUKE_RECONNECT_MAX_DELAY_MS || 300000),
  kukeProbeIntervalMs: Number(process.env.XCAI_KUKE_PROBE_INTERVAL_MS || 900000),
  // 一次回复拆成多条气泡时，气泡之间的间隔（ms）。0 = 立刻连发。
  // 稍微停一下更像真人打字，也不容易触发平台风控。
  multiMsgDelayMs: Number(process.env.XCAI_MULTI_MSG_DELAY_MS || 300),
  // 是否允许模型用 <done/> 提前结束这一轮（跳过回声）。
  // 默认关闭：实测模型几乎每句都加，等于把"回声接力"架空 —— 收尾该由框架决定。
  allowModelDone: process.env.XCAI_ALLOW_DONE === 'true',
  // 私聊宣传卡片（对齐 Gandi3 原版，普通 bot 消息 metadata 即可带）：
  // - botCard：机器人市场分享卡片。默认 null = 运行时用 driver.botCard() 从 getMe 自动生成
  // - testGroupCard：测试群邀请卡片。默认是 Gandi3 积木里写死的 XCAI TEST 群（群 2248 + 固定邀请链接）
  // XCAI_BOT_CARD / XCAI_TEST_GROUP_CARD 可传 JSON 串整体覆盖（见 loadConfig）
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
  batchMs: Number(process.env.XCAI_BATCH_MS ?? 400) || 0,

  // 注意：**必须在 loadConfig() 里算**。以前写在这里是模块加载时求值，
  // 测试/部署中途改 XCAI_STATE_DIR 就不生效 —— 结果 npm test 把生产 .state/state.json
  // 写成了测试数据，线上群的 glmConversationId 被冲掉（表现：每次启动都新建 GLM 会话）。
  stateFile: '',
};

/** 读取 config.json（若存在）并与默认值合并；环境变量优先级更高 */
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
    XCAI_RATE_LIMIT_COOLDOWN_MS: 'rateLimitCooldownMs',
    XCAI_RATE_LIMIT_MAX_COOLDOWN_MS: 'rateLimitMaxCooldownMs',
    XCAI_KUKE_MAX_RECONNECT: 'kukeMaxReconnectAttempts',
    XCAI_KUKE_RECONNECT_MAX_DELAY_MS: 'kukeReconnectMaxDelayMs',
    XCAI_KUKE_PROBE_INTERVAL_MS: 'kukeProbeIntervalMs',
    XCAI_MULTI_MSG_DELAY_MS: 'multiMsgDelayMs',
    XCAI_ALLOW_DONE: 'allowModelDone',
    XCAI_NETWORKING: 'isNetworking',
    XCAI_TIMEZONE: 'timezone',
    XCAI_ECHO_LIMIT: 'echoLimit',
    XCAI_ECHO_WINDOW_MS: 'echoWindowMs',
    XCAI_GUARD_COOLDOWN_MS: 'guardCooldownMs',
    XCAI_GUARD_REWRITE: 'guardRewrite',
    XCAI_PERSIST_CREDENTIALS: 'persistCredentials',
    XCAI_FALLBACK_BASE: 'fallbackBase',
    XCAI_FALLBACK_KEY: 'fallbackKey',
    XCAI_FALLBACK_MODELS: 'fallbackModels',
    XCAI_FALLBACK_TIMEOUT: 'fallbackTimeout',
    XCAI_FALLBACK_PROVIDER: 'fallbackProvider',
    ZAI_API_KEY: 'zaiApiKey',
    XCAI_ZAI_API_KEY: 'zaiApiKey',
    XCAI_ZAI_BASE: 'zaiBase',
    XCAI_ZAI_MODEL: 'zaiModel',
    XCAI_ZAI_TIMEOUT: 'zaiTimeout',
    HY4_API_KEY: 'hy4ApiKey',
    XCAI_HY4_API_KEY: 'hy4ApiKey',
    XCAI_HY4_BASE: 'hy4Base',
    XCAI_HY4_MODEL: 'hy4Model',
    XCAI_HY4_TIMEOUT: 'hy4Timeout',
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
  // fallbackModels 归一化：env map / config.json 会把字符串直接盖上来，统一切成数组
  if (typeof merged.fallbackModels === 'string') {
    merged.fallbackModels = merged.fallbackModels.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (!Array.isArray(merged.fallbackModels) || !merged.fallbackModels.length) {
    merged.fallbackModels = ['deepseek-chat'];
  }
  // 宣传卡片 JSON 覆盖（XCAI_BOT_CARD / XCAI_TEST_GROUP_CARD，写坏 JSON 只告警用默认）
  for (const [envKey, key] of [['XCAI_BOT_CARD', 'botCard'], ['XCAI_TEST_GROUP_CARD', 'testGroupCard']]) {
    if (process.env[envKey]) {
      try { merged[key] = JSON.parse(process.env[envKey]); }
      catch (e) { console.warn(`[config] ${envKey} 不是合法 JSON，忽略（${e.message}）`); }
    }
  }
  // 千问国内版会话文件：默认 <storageDir>/qianwen-session.json（{cookie,xsrfToken,userId,deviceId}）；单测环境跳过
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
  // 元宝会话文件：默认 <storageDir>/yuanbao-session.json（{cookie,headers,agentId,projectId}）；单测环境跳过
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
  // yuanbaoHeaders 支持 JSON 字符串或对象
  if (typeof merged.yuanbaoHeaders === 'string' && merged.yuanbaoHeaders.trim()) {
    try { merged.yuanbaoHeaders = JSON.parse(merged.yuanbaoHeaders); }
    catch { merged.yuanbaoHeaders = {}; }
  }
  if (!merged.yuanbaoHeaders || typeof merged.yuanbaoHeaders !== 'object') merged.yuanbaoHeaders = {};
  merged.yuanbaoCookie = String(merged.yuanbaoCookie || '').trim();

  // 状态文件：显式给了就用给的，否则按当前环境变量算（便于测试/容器挂载）
  if (!merged.stateFile) {
    merged.stateFile = path.join(process.env.XCAI_STATE_DIR || path.join(ROOT, '.state'), 'state.json');
  }

  // 环境变量都是字符串，这里统一把数值/布尔字段转成正确类型
  for (const key of ['historyLimit', 'historyChars', 'maxToolRounds', 'echoLimit', 'echoWindowMs', 'guardCooldownMs', 'batchMs', 'rateLimitCooldownMs', 'rateLimitMaxCooldownMs', 'kukeMaxReconnectAttempts', 'kukeReconnectMaxDelayMs', 'kukeProbeIntervalMs', 'multiMsgDelayMs', 'consolePort', 'stateSyncIntervalMs', 'fallbackTimeout', 'qianwenTimeout', 'yuanbaoTimeout', 'zaiTimeout', 'hy4Timeout']) {
    if (merged[key] !== undefined) {
      const n = Number(merged[key]);
      if (Number.isFinite(n)) merged[key] = n;
    }
  }
  if (!Number.isFinite(merged.echoLimit) || merged.echoLimit < 1) merged.echoLimit = 6; // 1 = 关闭自主续发
  if (!Number.isFinite(merged.echoWindowMs) || merged.echoWindowMs < 0) merged.echoWindowMs = 300000;
  if (!Number.isFinite(merged.guardCooldownMs) || merged.guardCooldownMs < 0) merged.guardCooldownMs = 30000;
  if (typeof merged.isNetworking === 'string') {
    merged.isNetworking = !/^(false|0|no|off)$/i.test(merged.isNetworking.trim());
  }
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

/** 提示词指纹：内容变了只补发一次 <设定更新>，不再因此丢弃 GLM 会话 */
export function promptFingerprint(prompt) {
  return createHash('md5').update(prompt).digest('hex').slice(0, 10);
}

/**
 * 加载「安全拦截兜底话术」（assets/兜底回复.txt，一行一条）。
 * 仅当模型被平台安全策略拦成空回复/模板道歉、且二次改写也失败时才用。
 */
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
