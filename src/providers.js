/**
 * AI 提供方注册表（单一事实来源）。
 *
 * 规范 id：amd | chatglm | qianwen-web | yuanbao-web
 *  - amd：AMD GPU Cloud（OpenAI 兼容 API），默认主模型，也是唯一允许「自动降级」的通道；
 *         默认模型 GLM-5.3-Flash，自动降级链 DeepSeek-V4.1-Flash → Hy4.1-flash。
 *  - chatglm / qianwen-web / yuanbao-web：网页协议通道，只能在控制台手动为某个群选择。
 *  - 旧版 zai / hy4 等 id 只作为迁移别名映射到 amd，不再作为独立提供方存在。
 */

export const AMD_DEFAULT_MODEL = 'GLM-5.3-Flash';
// 自动降级链：默认主模型（GLM-5.3-Flash）429/繁忙时先用 DeepSeek-V4.1-Flash，
// 再兜底 Hy4.1-flash（AMD API 实际 id 是 Hy4.1-flash，小写 f）
export const AMD_FALLBACK_MODEL = 'DeepSeek-V4.1-Flash';
export const AMD_FALLBACK_CHAIN = [AMD_FALLBACK_MODEL, 'Hy4.1-flash'];
export const AMD_DEFAULT_BASE = 'https://developer.amd.com.cn/radeon/api/v1';
export const AMD_CATALOG = [AMD_DEFAULT_MODEL, ...AMD_FALLBACK_CHAIN];

/**
 * 把 AMD 模型名归一：空 / 旧网页模型名（如 glm-5.4、glm-4.7-flash、Hy4-flash）→ 默认 GLM-5.3-Flash；
 * 目录内模型统一大小写。避免旧 .env 里 XCAI_MODEL=glm-5.4 被当成 AMD 模型去打请求。
 */
export function normalizeAmdModel(value) {
  const s = String(value ?? '').trim();
  if (!s) return AMD_DEFAULT_MODEL;
  const hit = AMD_CATALOG.find((m) => m.toLowerCase() === s.toLowerCase());
  if (hit) return hit;
  if (/^glm-(?:4|5\.\d+)(?:[.-].*)?$/i.test(s) || /^hy4(?:[-_]flash)?$/i.test(s) || /^zai/i.test(s)) {
    return AMD_DEFAULT_MODEL;
  }
  return s;
}

/**
 * 某个群（主模型为 mainModel）的自动降级候选顺序：从完整链 [GLM-5.3-Flash, ...配置, ...目录] 里
 * 去掉主模型自己。这样主模型切到 DS 时不会又把 DS 当降级模型重试一遍（旧 bug），
 * 而是按 GLM → Hy4.1-flash 顺序兜底。
 */
export function fallbackModelsFor(mainModel, configured = []) {
  const main = normalizeAmdModel(mainModel);
  const conf = (Array.isArray(configured) ? configured : String(configured || '').split(','))
    .map((x) => normalizeAmdModel(x)).filter(Boolean);
  const order = [AMD_DEFAULT_MODEL, ...conf, ...AMD_CATALOG];
  return [...new Set(order)].filter((m) => m !== main);
}

export const PROVIDERS = {
  amd: {
    id: 'amd',
    label: 'AMD GPU Cloud',
    shortLabel: 'AMD',
    kind: 'api',
    autoFallback: true,
    vision: true,
    builtinNetworking: false,
    stateful: false,
    defaultModel: AMD_DEFAULT_MODEL,
    models: AMD_CATALOG,
    fallbackModels: [...AMD_FALLBACK_CHAIN],
    keyEnv: 'XCAI_AMD_API_KEY',
    baseEnv: 'XCAI_AMD_BASE',
    legacyKeyEnvs: ['HY4_API_KEY', 'XCAI_HY4_API_KEY'],
    defaultBase: AMD_DEFAULT_BASE,
    keyHint: 'XCAI_AMD_API_KEY',
  },
  chatglm: {
    id: 'chatglm',
    label: 'GLM 网页版',
    shortLabel: 'GLM',
    kind: 'web',
    autoFallback: false,
    vision: true,
    builtinNetworking: true,
    stateful: true,
    defaultModel: 'glm-5.4',
    models: ['glm-5.4'],
    fallbackModels: [],
    keyEnv: 'CHATGLM_REFRESH_TOKEN',
    keyHint: 'CHATGLM_REFRESH_TOKEN',
    manualOnly: true,
  },
  'qianwen-web': {
    id: 'qianwen-web',
    label: '千问国内版',
    shortLabel: '千问',
    kind: 'web',
    autoFallback: false,
    vision: true,
    builtinNetworking: false,
    stateful: true,
    defaultModel: 'tongyi-qwen38-flash-model',
    models: ['tongyi-qwen38-flash-model'],
    fallbackModels: [],
    keyEnv: 'XCAI_QIANWEN_COOKIE',
    keyHint: 'npm run qianwen:login',
    manualOnly: true,
  },
  'yuanbao-web': {
    id: 'yuanbao-web',
    label: '腾讯元宝',
    shortLabel: '元宝',
    kind: 'web',
    autoFallback: false,
    vision: true,
    builtinNetworking: false,
    stateful: true,
    defaultModel: 'deep_seek',
    models: ['deep_seek'],
    fallbackModels: [],
    keyEnv: 'XCAI_YUANBAO_COOKIE',
    keyHint: 'npm run yuanbao:login',
    manualOnly: true,
  },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS);

/** 所有别名（含旧版 zai / hy4，统一映射到 amd） */
const PROVIDER_ALIASES = {
  amd: 'amd',
  hy4: 'amd',
  'hy4-flash': 'amd',
  hy4_web: 'amd',
  'hy4-web': 'amd',
  radeon: 'amd',
  'amd-web': 'amd',
  'amd-cloud': 'amd',
  'zai': 'amd',
  'z.ai': 'amd',
  'z-ai': 'amd',
  'zai-api': 'amd',
  'zai-api-web': 'amd',
  'zai-open': 'amd',
  zai_web: 'amd',
  chatglm: 'chatglm',
  glm: 'chatglm',
  'glm-web': 'chatglm',
  'qianwen-web': 'qianwen-web',
  qianwen: 'qianwen-web',
  qianwen_web: 'qianwen-web',
  'qianwen-cn': 'qianwen-web',
  tongyi: 'qianwen-web',
  qwen: 'qianwen-web',
  'qwen-web': 'qianwen-web',
  'yuanbao-web': 'yuanbao-web',
  yuanbao: 'yuanbao-web',
  yuanbao_web: 'yuanbao-web',
  yb: 'yuanbao-web',
  'yb-web': 'yuanbao-web',
};

/**
 * 归一化提供方 id。
 * @param {string} input
 * @param {{allowAuto?: boolean, fallback?: string}} [opts] allowAuto=true 时空/auto/inherit → 'auto'
 * @returns {string} 规范 id；无法识别时返回 opts.fallback ?? 'amd'
 */
export function normalizeProviderId(input, opts = {}) {
  const s = String(input ?? '').trim().toLowerCase();
  const fallback = opts.fallback ?? 'amd';
  if (!s) return opts.allowAuto ? 'auto' : fallback;
  if (opts.allowAuto && (s === 'auto' || s === 'inherit' || s === 'default')) return 'auto';
  return PROVIDER_ALIASES[s] || fallback;
}

export function providerDescriptor(id) {
  return PROVIDERS[normalizeProviderId(id)];
}

export function providerLabel(id, long = false) {
  const d = providerDescriptor(id);
  return long ? d.label : d.shortLabel;
}

export function isAutoFallbackProvider(id) {
  return Boolean(PROVIDERS[normalizeProviderId(id)]?.autoFallback);
}

export function providerSupportsVision(id) {
  return Boolean(PROVIDERS[normalizeProviderId(id)]?.vision);
}

export function providerHasBuiltinNetworking(id) {
  return Boolean(PROVIDERS[normalizeProviderId(id)]?.builtinNetworking);
}

export function isWebProvider(id) {
  return PROVIDERS[normalizeProviderId(id)]?.kind === 'web';
}

/** 思考档位别名表（模型可能写"仔细/认真/快点"之类） */
export const THINKING_ALIASES = {
  fast: 'fast', quick: 'fast', low: 'fast', normal: 'fast',
  '快': 'fast', '快速': 'fast', '普通': 'fast', '默认': 'fast', '快点': 'fast',
  deep: 'deep', high: 'deep', medium: 'deep',
  '深': 'deep', '深入': 'deep', '深思': 'deep', '认真': 'deep', '仔细': 'deep',
  max: 'max', highest: 'max', maximum: 'max',
  '最高': 'max', '最大': 'max', '最强': 'max', '极限': 'max', '最高档': 'max',
};

/**
 * 把各种写法归一到 fast / deep / max；不认识返回 ''。
 * 除精确匹配外还做**最长前缀**匹配：模型常把解释粘在参数后面
 * （`: [>thinkingmax已切到最深档`），只取开头的档位词就够。
 */
export function normalizeThinkingLevel(input) {
  const s = String(input ?? '').trim().toLowerCase();
  if (!s) return '';
  if (THINKING_ALIASES[s]) return THINKING_ALIASES[s];
  const keys = Object.keys(THINKING_ALIASES).sort((a, b) => b.length - a.length);
  const hit = keys.find((k) => s.startsWith(k));
  return hit ? THINKING_ALIASES[hit] : '';
}

export function normalizeThinkingLevelOr(input, fallback = 'fast') {
  return normalizeThinkingLevel(input) || fallback;
}

/**
 * 思考档位 → AMD API 的 reasoning 参数（2026-12 探测锁定）：
 *  - DeepSeek-V4.1-Flash：fast → 不传；deep → reasoning_effort=high；max → reasoning_effort=max
 *  - GLM-5.3-Flash：fast → reasoning_effort=low；deep → high；max → max
 *  - 其它模型：fast 不传；deep → high；max → max
 */
export function reasoningParamsForModel(model, level) {
  const m = String(model || '').toLowerCase();
  const lv = normalizeThinkingLevel(level) || 'fast';
  if (/deepseek/.test(m)) {
    if (lv === 'fast') return {};
    return { reasoning_effort: lv === 'max' ? 'max' : 'high' };
  }
  if (/glm/.test(m)) {
    return { reasoning_effort: lv === 'max' ? 'max' : lv === 'deep' ? 'high' : 'low' };
  }
  if (lv === 'fast') return {};
  return { reasoning_effort: lv === 'max' ? 'max' : 'high' };
}
