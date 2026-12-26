/**
 * state 结构迁移（纯函数、幂等）：把旧版 state 升级到 schemaVersion 2。
 *
 * 旧版遗留：
 *  - platformSessions 里的 `zai|*`、`hy4|*` 等旧提供方槽位 → 一律丢弃（旧对话不迁移，允许清空）
 *  - sessions[*].aiProvider 为 zai / hy4 → 统一映射到 amd，旧模型（Hy4-flash / glm-4.7-flash）→ DeepSeek-V4.1-Flash
 *  - groupSettings[*].provider 为 zai / hy4 → amd，模型重置为默认 DeepSeek-V4.1-Flash；
 *    仅残留旧模型名（provider=auto/chatglm）时清空模型，跟随全局默认
 *  - 已规范的 platformSessions['amd|<model>']、其它网页通道槽位全部保留
 *
 * 迁移后的 state 带 `schemaVersion: 2`。重复调用结果不变。
 */
import { AMD_DEFAULT_MODEL, AMD_CATALOG, normalizeProviderId } from './providers.js';

export const SCHEMA_VERSION = 2;

const LEGACY_AMD_ALIASES = new Set([
  'zai', 'z.ai', 'z-ai', 'zai-api', 'zai-api-web', 'zai-open', 'zai_web',
  'hy4', 'hy4-flash', 'hy4_web', 'hy4-web', 'radeon', 'amd-web', 'amd-cloud',
]);
const LEGACY_MODEL_RE = /^(hy4(?:[-_.].*)?|glm-4\.7.*|zai[-_.].*)$/i;

/** 旧提供方名（zai / hy4 及其变体） */
export function isLegacyAmdProvider(value) {
  return LEGACY_AMD_ALIASES.has(String(value ?? '').trim().toLowerCase());
}

/** 旧模型名（Hy4-flash / glm-4.7-flash 等）——只用于判断，不用于运行期 */
export function isLegacyAmdModel(value) {
  const s = String(value ?? '').trim();
  // 当前 AMD 目录里的模型（GLM-5.3-Flash / DeepSeek-V4.1-Flash / Hy4.1-flash）都不是旧模型
  if (AMD_CATALOG.some((m) => m.toLowerCase() === s.toLowerCase())) return false;
  return LEGACY_MODEL_RE.test(s);
}

function migratePlatformSessions(ps) {
  if (!ps || typeof ps !== 'object' || Array.isArray(ps)) return { value: {}, changed: false };
  const out = {};
  let changed = false;
  for (const [key, val] of Object.entries(ps)) {
    const sep = key.indexOf('|');
    const prefix = sep >= 0 ? key.slice(0, sep).trim().toLowerCase() : '';
    // 旧版 zai|* / hy4|*（以及其它指向 amd 的非规范别名）全部丢弃；规范的 amd|* 保留
    if (prefix && prefix !== 'amd' && isLegacyAmdProvider(prefix)) {
      changed = true;
      continue;
    }
    out[key] = val;
  }
  if (!changed) return { value: ps, changed: false };
  return { value: out, changed: true };
}

function migrateSession(s, index) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { value: s, changed: false };
  let changed = false;
  const out = { ...s };
  const provRaw = String(out.aiProvider ?? '').trim();
  const legacyProvider = isLegacyAmdProvider(provRaw);
  if (legacyProvider) {
    out.aiProvider = 'amd';
    // 旧 Z.AI / Hy4 模型（glm-4.7-flash、Hy4-flash 等）在 AMD 上不存在 → 统一用默认模型
    if (!out.aiModel || isLegacyAmdModel(out.aiModel) || /^glm-4\.7/i.test(out.aiModel)) {
      out.aiModel = AMD_DEFAULT_MODEL;
    } else if (!AMD_CATALOG.includes(String(out.aiModel))) {
      out.aiModel = AMD_DEFAULT_MODEL;
    }
    changed = true;
  } else if (isLegacyAmdModel(out.aiModel)) {
    out.aiModel = AMD_DEFAULT_MODEL;
    if (!out.aiProvider) out.aiProvider = 'amd';
    changed = true;
  }
  // 同一提供方下，AMD 槽位里旧模型的 dialog（amd|Hy4-flash 等）也一并清理
  if (out.platformSessions && typeof out.platformSessions === 'object') {
    for (const key of Object.keys(out.platformSessions)) {
      if (!key.startsWith('amd|')) continue;
      if (isLegacyAmdModel(key.slice(4))) {
        delete out.platformSessions[key];
        changed = true;
      }
    }
  }

  if (out.platformSessions !== undefined) {
    const ps = migratePlatformSessions(out.platformSessions);
    if (ps.changed) {
      out.platformSessions = ps.value;
      changed = true;
    }
  }
  // 旧版遗留字段：同步来同步去没意义
  for (const legacyKey of ['qwenChatId', 'qwenParentId']) {
    if (legacyKey in out) {
      delete out[legacyKey];
      changed = true;
    }
  }
  // 旧 provider 槽位被丢掉后，若该会话只属于旧 AMD 通道，把旧 GLM/千问 id 留着也无害；
  // 保持其余字段原样（glmConversationId 等仍可能给 chatglm 通道续接用）。
  void index;
  return { value: changed ? out : s, changed };
}

function migrateGroupSetting(g) {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return { value: g, changed: false };
  let changed = false;
  const out = { ...g };
  const lowProv = String(out.provider ?? '').trim().toLowerCase();
  if (isLegacyAmdProvider(lowProv)) {
    // 旧版 zai / hy4 群设置 → amd + 默认模型（旧模型名在 AMD 上不存在）
    out.provider = 'amd';
    if (!out.model || isLegacyAmdModel(out.model)) out.model = AMD_DEFAULT_MODEL;
    changed = true;
  } else if (lowProv === 'auto' || lowProv === 'inherit') {
    if (out.provider !== 'auto') { out.provider = 'auto'; changed = true; }
    // provider=auto 时旧模型名无意义 → 清空跟随全局
    if (out.model && isLegacyAmdModel(out.model)) {
      out.model = '';
      changed = true;
    }
  } else if (lowProv && lowProv !== out.provider) {
    // 其它已知别名（glm → chatglm、qianwen → qianwen-web 等）顺手归一；未知值保持原样由上层兜底
    const norm = normalizeProviderId(lowProv, { fallback: '' });
    if (norm) { out.provider = norm; changed = true; }
  }
  // provider 缺失 / 未知值（旧版手写 state 可能只有 enabled/thinking）：按跟随全局处理
  const finalProv = String(out.provider ?? '').trim().toLowerCase();
  if (!finalProv || !['auto', 'amd', 'chatglm', 'qianwen-web', 'yuanbao-web'].includes(finalProv)) {
    out.provider = 'auto';
    changed = true;
  }
  if (!out.model) out.model = '';
  if (out.thinking === undefined || out.thinking === null) out.thinking = '';
  if (out.enabled === undefined) out.enabled = true;
  if (out.model && isLegacyAmdModel(out.model)) {
    out.model = '';
    changed = true;
  }
  return { value: changed ? out : g, changed };
}

/**
 * 迁移一份 state。不修改入参；无变化时尽量原样返回字段。
 * @param {any} input
 * @returns {object}
 */
export function migrateState(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = { ...src };
  let changed = false;

  if (out.schemaVersion !== SCHEMA_VERSION) {
    out.schemaVersion = SCHEMA_VERSION;
    changed = true;
  }

  if (out.sessions && typeof out.sessions === 'object' && !Array.isArray(out.sessions)) {
    const sessions = {};
    for (const [id, s] of Object.entries(out.sessions)) {
      const r = migrateSession(s, id);
      sessions[id] = r.value;
      if (r.changed) changed = true;
    }
    out.sessions = sessions;
  }

  if (out.groupSettings && typeof out.groupSettings === 'object' && !Array.isArray(out.groupSettings)) {
    const groupSettings = {};
    for (const [id, g] of Object.entries(out.groupSettings)) {
      const r = migrateGroupSetting(g);
      groupSettings[id] = r.value;
      if (r.changed) changed = true;
    }
    out.groupSettings = groupSettings;
  }

  void changed;
  return out;
}

/** 给会话摘要用：把旧提供方/模型换算成迁移后的显示值（不改原对象） */
export function migratedSessionMeta(session) {
  const s = session && typeof session === 'object' ? session : {};
  const legacy = isLegacyAmdProvider(s.aiProvider);
  if (legacy) return { aiProvider: 'amd', aiModel: AMD_DEFAULT_MODEL };
  return { aiProvider: s.aiProvider || '', aiModel: s.aiModel || '' };
}
