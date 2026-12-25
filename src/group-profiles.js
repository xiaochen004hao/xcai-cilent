/**
 * 群资料缓存（群名 / 头像 / 简介 / 人数 / 是否群聊）。
 *
 * 控制台需要展示真实群名与头像，但 Kuke 的会话列表接口在部分场景下只有 id；
 * 这里统一从 driver 的 getConversationContext / getGroupTitle / listConversations 取资料，
 * 内存缓存 + 可选落盘（<state 目录>/groups.json），带 TTL，避免每次刷新状态都打接口。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const AVATAR_KEYS = ['avatar_url', 'avatarUrl', 'avatar', 'icon', 'icon_url', 'group_avatar', 'group_avatar_url'];

function pickAvatar(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of AVATAR_KEYS) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  const nested = obj.conversation || obj.group || obj.info || obj.data;
  return nested && nested !== obj ? pickAvatar(nested) : '';
}

function pickTitle(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const conv = obj.conversation || obj.group || obj;
  return String(conv.display_title || conv.title || conv.name || obj.title || '').trim();
}

function isDirectConv(obj) {
  const conv = obj?.conversation || obj?.group || obj || {};
  return conv.is_direct === true || conv.type === 'direct' || conv.kind === 'direct' || conv.is_private === true;
}

export class GroupProfiles {
  /**
   * @param {object} opts
   * @param {{stateFile?: string, config?: object}} opts.bot
   * @param {string} [opts.file] 持久化文件；默认 <stateFile 目录>/groups.json
   * @param {number} [opts.ttlMs]
   * @param {boolean} [opts.persist] 是否落盘（单测环境默认不落盘）
   * @param {Function} [opts.log]
   */
  constructor({ bot, file, ttlMs = DEFAULT_TTL_MS, persist, log = () => {} } = {}) {
    this.bot = bot;
    this.ttlMs = ttlMs;
    this.log = log;
    const stateDir = path.dirname(bot?.config?.stateFile || bot?.stateFile || path.join(process.cwd(), '.state', 'state.json'));
    this.file = file || path.join(stateDir, 'groups.json');
    this.persist = persist !== undefined ? persist : !process.env.NODE_TEST_CONTEXT;
    this.map = new Map(); // id -> { id, title, avatarUrl, isGroup, description, memberCount, updatedAt, fetchedAt }
    this._inflight = new Map();
    this._saveTimer = null;
  }

  load() {
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      const items = raw && typeof raw === 'object' ? (raw.groups || raw) : {};
      for (const [id, v] of Object.entries(items)) {
        if (!v || typeof v !== 'object') continue;
        this.map.set(String(id), {
          id: String(id),
          title: String(v.title || ''),
          avatarUrl: String(v.avatarUrl || ''),
          isGroup: v.isGroup !== false,
          description: String(v.description || ''),
          memberCount: Number(v.memberCount) || 0,
          updatedAt: v.updatedAt || '',
          fetchedAt: Number(v.fetchedAt) || 0,
        });
      }
    } catch (e) {
      this.log(`读取群资料缓存失败: ${e.message}`);
    }
  }

  _scheduleSave() {
    if (!this.persist) return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.save().catch(() => {});
    }, 1500);
    this._saveTimer.unref?.();
  }

  async save() {
    if (!this.persist) return;
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      const groups = {};
      for (const [id, v] of this.map) groups[id] = v;
      await writeFile(this.file, JSON.stringify({ updatedAt: new Date().toISOString(), groups }, null, 2), 'utf8');
    } catch (e) {
      this.log(`写入群资料缓存失败: ${e.message}`);
    }
  }

  /** 同步读缓存（控制台渲染用，不发请求） */
  get(id) {
    const cid = String(id);
    const cached = this.map.get(cid);
    if (cached) return { ...cached };
    return {
      id: cid, title: '', avatarUrl: '', isGroup: true,
      description: '', memberCount: 0, updatedAt: '', fetchedAt: 0, known: false,
    };
  }

  /** 用已有上下文更新缓存（Session._ensureInitialized 里拿到 ctx 后顺手写入） */
  updateFromContext(id, ctx = {}) {
    if (!ctx || typeof ctx !== 'object') return null;
    const cid = String(id);
    const prev = this.map.get(cid) || { id: cid, title: '', avatarUrl: '', isGroup: true, description: '', memberCount: 0 };
    const title = String(ctx.title || ctx.display_title || ctx.name || prev.title || '').trim();
    const avatarUrl = pickAvatar(ctx) || prev.avatarUrl || '';
    const description = String(ctx.description || prev.description || '').trim();
    const memberCount = Number(ctx.memberCount ?? ctx.member_count ?? prev.memberCount) || 0;
    const next = {
      ...prev,
      id: cid,
      title,
      avatarUrl,
      isGroup: title ? (ctx.isGroup !== false) : Boolean(prev.isGroup && !prev.fetchedAt),
      description,
      memberCount,
      updatedAt: prev.updatedAt || new Date().toISOString(),
    };
    this.map.set(cid, next);
    this._scheduleSave();
    return { ...next };
  }

  /** 是否过期（无缓存或超过 TTL） */
  isStale(id) {
    const c = this.map.get(String(id));
    if (!c) return true;
    if (!c.title && !c.avatarUrl) return true;
    return !c.fetchedAt || Date.now() - c.fetchedAt > this.ttlMs;
  }

  /**
   * 刷新某个会话的资料；force=false 且未过期时直接用缓存。
   * 任何 driver 接口失败都吞掉，保留旧值。
   */
  async refresh(id, { force = false, context = null } = {}) {
    const cid = String(id);
    if (!force && context) return this.updateFromContext(cid, context);
    if (!force && !this.isStale(cid)) return this.get(cid);
    if (this._inflight.has(cid)) return this._inflight.get(cid);
    const p = (async () => {
      const driver = this.bot?.driver;
      let ctx = context;
      let raw = null;
      const withTimeout = (promise, ms = 4000) => Promise.race([
        promise,
        new Promise((r) => { setTimeout(() => r(null), ms).unref?.(); }),
      ]);
      try {
        if (!ctx && typeof driver?.getConversationContext === 'function') {
          ctx = await withTimeout(Promise.resolve(driver.getConversationContext(cid)));
        }
      } catch { /* 忽略 */ }
      // 原始会话对象里可能有头像字段（Kuke getConversation）
      if (!pickAvatar(ctx) && typeof driver?.getConversation === 'function') {
        try { raw = await withTimeout(Promise.resolve(driver.getConversation(cid))); } catch { /* 忽略 */ }
      }
      let title = String(ctx?.title || ctx?.display_title || '').trim() || pickTitle(raw);
      if (!title && typeof driver?.getGroupTitle === 'function') {
        try { title = String(await withTimeout(Promise.resolve(driver.getGroupTitle(cid))) || '').trim(); } catch { /* 忽略 */ }
      }
      let avatarUrl = pickAvatar(ctx) || pickAvatar(raw);
      // 会话列表兜底（一次性取回所有会话的标题/头像）
      if ((!title || !avatarUrl) && typeof driver?.listConversations === 'function') {
        try {
          const list = await withTimeout(Promise.resolve(driver.listConversations()), 5000);
          const hit = (Array.isArray(list) ? list : []).find((c) => String(c?.id ?? c?.conversation_id ?? '') === cid);
          if (hit) {
            if (!title) title = pickTitle(hit);
            if (!avatarUrl) avatarUrl = pickAvatar(hit);
          }
        } catch { /* 忽略 */ }
      }
      const prev = this.map.get(cid) || { id: cid, title: '', avatarUrl: '', isGroup: true, description: '', memberCount: 0 };
      const direct = raw ? isDirectConv(raw) : (ctx?.type === 'direct' || ctx?.is_direct === true);
      const next = {
        ...prev,
        id: cid,
        title: title || prev.title || '',
        avatarUrl: avatarUrl || prev.avatarUrl || '',
        isGroup: direct ? false : (title ? true : (prev.title ? prev.isGroup : false)),
        description: String(ctx?.description || prev.description || '').trim(),
        memberCount: Number(ctx?.memberCount ?? ctx?.member_count ?? prev.memberCount) || 0,
        updatedAt: new Date().toISOString(),
        fetchedAt: Date.now(),
      };
      this.map.set(cid, next);
      this._scheduleSave();
      return { ...next };
    })();
    this._inflight.set(cid, p);
    try {
      return await p;
    } finally {
      this._inflight.delete(cid);
    }
  }

  /** 并发刷新多个会话（有上限，失败的保持旧缓存） */
  async refreshMany(ids = [], { force = false, concurrency = 3 } = {}) {
    const list = [...new Set((ids || []).map(String))];
    const queue = list.filter((id) => force || this.isStale(id));
    if (!queue.length) return;
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (idx < queue.length) {
        const id = queue[idx++];
        try { await this.refresh(id, { force }); } catch { /* 忽略 */ }
      }
    });
    await Promise.allSettled(workers);
  }
}
