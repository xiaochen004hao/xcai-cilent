/**
 * 本地 ↔ 云端（Render）状态同步。
 *
 * state.json 里保存的是「可迁移的会话元数据」：每个群续接的 GLM conversation_id、
 * 思考档位、私聊宣传已发记录、lastIds。Render 免费实例没有持久磁盘，重启/重新部署
 * 会丢这些 —— 表现为：GLM 记忆重开、私聊宣传重发。
 *
 * 方案：本机控制台提供 POST /api/state/sync 合并端点；云端实例配
 *   XCAI_STATE_SYNC_URL=http://<本机公网地址>/api/state/sync
 *   XCAI_STATE_SYNC_TOKEN=<XCAI_STATE_SYNC_TOKEN>
 * 启动时拉一次 + 之后定时合并。合并是幂等、可交换的（逐字段取舍）。
 *
 * 注意：同步只解决「记忆/记录不丢」，**同一时间只能有一个实例在收消息**
 * （两个实例同时连 WS 或同时轮询会各回一遍）。切换实例前停掉另一个。
 */

import { migrateState, SCHEMA_VERSION } from './state-migrate.js';

/** 取时间戳（非法返回 0） */
function ts(v) {
  const n = Date.parse(String(v || ''));
  return Number.isFinite(n) ? n : 0;
}

/** 删除墓碑：cids 里记录的时间戳取较大值，合并后把已删群从其它字段里彻底剔除，防止远端旧状态把它复活 */
function mergeTombstones(a = {}, b = {}) {
  const out = {};
  for (const src of [a || {}, b || {}]) {
    for (const [cid, at] of Object.entries(src)) {
      const t = Number(at) || 0;
      if (!cid || !t) continue;
      if (!out[cid] || t > out[cid]) out[cid] = t;
    }
  }
  return out;
}

function stripDeleted(map = {}, tombstones = {}) {
  const out = {};
  for (const [k, v] of Object.entries(map || {})) if (!tombstones[k]) out[k] = v;
  return out;
}

/** 单个群会话条目：选「更有价值」的一份（有 GLM 会话 id 优先，其次更新时间较新） */
function pickSession(a, b, preferLocal) {
  const sa = a && typeof a === 'object' ? a : {};
  const sb = b && typeof b === 'object' ? b : {};
  if (!Object.keys(sa).length) return { ...sb };
  if (!Object.keys(sb).length) return { ...sa };
  const score = (s) => (s.glmConversationId || s.qianwenSessionId || s.yuanbaoConversationId ? 1 : 0) * 1e15 + ts(s.updatedAt);
  const pickA = score(sa) > score(sb) || (score(sa) === score(sb) && preferLocal);
  const primary = pickA ? sa : sb;
  const secondary = pickA ? sb : sa;
  const out = { ...secondary, ...primary };
  // 各家会话 id 分开保留：某一家缺失时用另一份补上，绝不互相覆盖
  for (const k of ['glmConversationId', 'qianwenSessionId', 'qianwenParentReqId', 'yuanbaoConversationId', 'aiProvider', 'aiModel', 'promptHash']) {
    if (!primary[k] && secondary[k]) out[k] = secondary[k];
  }
  // 每个平台/模型对应的会话表按 key 并集，较新的覆盖较旧的（切回旧平台仍能续接）
  if (sa.platformSessions || sb.platformSessions) {
    const merged = { ...(secondary.platformSessions || {}) };
    for (const [k, v] of Object.entries(primary.platformSessions || {})) {
      const old = merged[k];
      if (!old || ts(v?.updatedAt) >= ts(old?.updatedAt)) merged[k] = v;
    }
    out.platformSessions = merged;
  }
  out.messageCount = Math.max(Number(sa.messageCount) || 0, Number(sb.messageCount) || 0);
  if (sa.thinking && sb.thinking) {
    // 思考档位：优先更新时间较新的那份（primary），否则保留 primary
    out.thinking = primary.thinking || secondary.thinking;
  } else {
    out.thinking = primary.thinking || secondary.thinking || sa.thinking || sb.thinking || '';
  }
  out.createdAt = ts(sa.createdAt) <= ts(sb.createdAt) && sa.createdAt ? sa.createdAt : (sb.createdAt || sa.createdAt || '');
  out.updatedAt = ts(sa.updatedAt) >= ts(sb.updatedAt) ? (sa.updatedAt || sb.updatedAt || '') : (sb.updatedAt || '');
  out.promptHash = primary.promptHash || secondary.promptHash || '';
  return out;
}

/**
 * 幂等合并两份状态：
 * - welcomed：并集（发过宣传的永不重发）
 * - lastIds：每个会话取较大的消息 id（数字比较）
 * - sessions：逐群挑「有 GLM id / 更新」的一份
 * 同一份入参无论顺序，结果除时间字段/并列偏好外一致；本地优先打破并列。
 */
export function mergeStates(local = {}, remote = {}) {
  // 先迁移再合并：旧版 zai|* / hy4|* 槽位与模型在进入合并前就丢掉/归一到 amd
  const a = migrateState(local && typeof local === 'object' ? local : {});
  const b = migrateState(remote && typeof remote === 'object' ? remote : {});
  const merged = {};
  merged.schemaVersion = SCHEMA_VERSION;
  const tombstones = mergeTombstones(a.deletedConversations, b.deletedConversations);
  merged.deletedConversations = tombstones;

  // welcomed 并集
  const welcomed = {};
  for (const src of [b.welcomed || {}, a.welcomed || {}]) {
    for (const [k, v] of Object.entries(src)) {
      if (!welcomed[k] || ts(v) < ts(welcomed[k])) welcomed[k] = v;
    }
  }
  merged.welcomed = stripDeleted(welcomed, tombstones);

  // lastIds 取大
  const lastIds = {};
  for (const src of [b.lastIds || {}, a.lastIds || {}]) {
    for (const [k, v] of Object.entries(src)) {
      const nv = Number(v);
      const cur = lastIds[k];
      if (cur === undefined) lastIds[k] = v;
      else if (Number.isFinite(nv) && Number.isFinite(Number(cur))) lastIds[k] = Math.max(Number(cur), nv);
      else if (ts(v) === 0 && ts(cur) === 0 && String(v)) lastIds[k] = v;
    }
  }
  merged.lastIds = stripDeleted(lastIds, tombstones);

  // messageCursors（每群「模型最近看到过的消息 id」）：按群取较大值，只增不减
  const messageCursors = {};
  for (const src of [b.messageCursors || {}, a.messageCursors || {}]) {
    for (const [k, v] of Object.entries(src)) {
      const nv = Number(v);
      if (!Number.isFinite(nv) || nv <= 0) continue;
      const cur = Number(messageCursors[k]) || 0;
      if (nv > cur) messageCursors[k] = Math.floor(nv);
    }
  }
  merged.messageCursors = stripDeleted(messageCursors, tombstones);

  // sessions 逐群合并
  const sessions = {};
  const ids = new Set([...Object.keys(a.sessions || {}), ...Object.keys(b.sessions || {})]);
  for (const id of ids) {
    sessions[id] = pickSession((a.sessions || {})[id], (b.sessions || {})[id], true);
  }
  merged.sessions = stripDeleted(sessions, tombstones);

  // 每群模型设置：同一群两份都有时取 updatedAt 较新的（并列本地优先）
  const groupSettings = {};
  for (const id of new Set([...Object.keys(a.groupSettings || {}), ...Object.keys(b.groupSettings || {})])) {
    const ga = a.groupSettings?.[id];
    const gb = b.groupSettings?.[id];
    if (!ga) { groupSettings[id] = { ...(gb || {}) }; continue; }
    if (!gb) { groupSettings[id] = { ...ga }; continue; }
    groupSettings[id] = ts(ga.updatedAt) >= ts(gb.updatedAt) ? { ...gb, ...ga } : { ...ga, ...gb };
  }
  merged.groupSettings = stripDeleted(groupSettings, tombstones);

  merged.promptHash = a.promptHash || b.promptHash || '';
  merged.updatedAt = new Date().toISOString();
  return merged;
}

/**
 * 与远端合并端点交换状态：POST {state} → {state: mergedByRemote}。
 * 远端会把合并结果落盘，调用方拿到后再按本地优先合并一次，双端最终一致。
 */
export async function syncWithRemote({ url, token, state, timeout = 8000, fetchImpl, log = () => {} }) {
  if (!url) throw new Error('未配置 XCAI_STATE_SYNC_URL');
  const doFetch = fetchImpl || globalThis.fetch;
  let res;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-sync-token': token, Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ state }),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw new Error(`状态同步网络错误: ${e.message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 160);
    try { detail = JSON.parse(text).error || detail; } catch { /* 原样 */ }
    throw new Error(`状态同步失败 HTTP ${res.status}: ${detail}`);
  }
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('状态同步返回非 JSON'); }
  const remote = data?.state;
  if (!remote || typeof remote !== 'object') throw new Error('状态同步返回缺少 state');
  return mergeStates(state, remote);
}
