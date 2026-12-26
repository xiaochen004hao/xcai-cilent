/**
 * 群资料缓存（群名 / 头像 / 简介 / 人数 / 是否群聊）+ 会话可用性（机器人被移出/群删除/被禁用）。
 *
 * 控制台需要展示真实群名与头像，但 Kuke 的会话列表接口在部分场景下只有 id；
 * 这里统一从 driver 的 getConversationContext / getGroupTitle / listConversations 取资料，
 * 内存缓存 + 可选落盘（<state 目录>/groups.json），带 TTL，避免每次刷新状态都打接口。
 *
 * 会话可用性：
 *  - 机器人被移出群 / 群被删除 / 机器人被禁用时，Kuke 接口返回 404 "Bot is not installed in this conversation"
 *    或 403 / bot_enabled=false。连续失败达到阈值后标记 link.status = 'missing' | 'disabled'，
 *    进入退避冷却（期间不再请求上游、不再刷告警），到期后自动探测；恢复后记录恢复日志。
 *  - 以 driver.getConversationHealth()（KukeDriver 提供）为准；driver 不带此能力时用本模块的本地计数。
 *  - refreshMany 会先用 listConversations() 一次拉回全部群资料（/bot-api/conversations 是权威清单），
 *    不在清单里的历史会话才逐个确认，避免 N 次请求和重复报错。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const AVATAR_KEYS = ['avatar_url', 'avatarUrl', 'avatar', 'icon', 'icon_url', 'group_avatar', 'group_avatar_url'];
const LOCAL_THRESHOLD = 2;
const LOCAL_COOLDOWN_MS = 10 * 60 * 1000;
const LOCAL_MAX_COOLDOWN_MS = 60 * 60 * 1000;
const UNAVAILABLE_CODES = new Set(['bot_not_installed', 'conversation_not_found', 'bot_disabled', 'conv_unavailable']);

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
  return conv.is_direct === true || conv.type === 'direct' || conv.kind === 'direct' || conv.is_private === true || conv.type === 'self';
}

function linkUnavailable(link, now = Date.now()) {
  if (!link) return false;
  if (link.status !== 'missing' && link.status !== 'disabled') return false;
  return !link.nextCheckAt || now < link.nextCheckAt;
}

/** 给前端展示的可用性快照（无异常且无历史记录时返回 null） */
function linkView(h) {
  if (!h) return null;
  const active = h.status !== 'missing' && h.status !== 'disabled';
  if (active && !(Number(h.totalFailures) > 0) && !(Number(h.failCount) > 0)) return null;
  const now = Date.now();
  const unavailable = !active && (!h.nextCheckAt || now < h.nextCheckAt);
  return {
    status: h.status || 'active',
    unavailable,
    failCount: Number(h.failCount) || 0,
    totalFailures: Number(h.totalFailures) || 0,
    lastError: String(h.lastError || ''),
    lastStatus: Number(h.lastStatus) || 0,
    lastCheckedAt: Number(h.lastCheckedAt) || 0,
    missingSince: Number(h.missingSince) || 0,
    nextCheckAt: Number(h.nextCheckAt) || 0,
    cooldownMs: Number(h.cooldownMs) || 0,
  };
}

export class GroupProfiles {
  /**
   * @param {object} opts
   * @param {{stateFile?: string, driver?: object, config?: object}} opts.bot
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
    this.map = new Map(); // id -> { id, title, avatarUrl, isGroup, description, memberCount, updatedAt, fetchedAt, link }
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
          link: v.link && typeof v.link === 'object' ? { ...v.link } : null,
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

  // ------------------------------------------------------------ 可用性（合并 driver 健康状态 + 本地计数）
  _driverHasHealth() {
    return typeof this.bot?.driver?.getConversationHealth === 'function';
  }

  /** 当前可用性状态：优先 driver.getConversationHealth（KukeDriver 权威），否则用本地 link 计数 */
  _healthOf(id) {
    const cid = String(id);
    const driver = this.bot?.driver;
    if (driver && typeof driver.getConversationHealth === 'function') {
      try {
        const h = driver.getConversationHealth(cid);
        if (h) return h;
      } catch { /* 回退本地 */ }
    }
    return this.map.get(cid)?.link || null;
  }

  /** 写入本地 link（driver 不带健康状态时使用；带健康状态时镜像一份用于落盘展示） */
  _storeLink(id, link) {
    const cid = String(id);
    const prev = this.map.get(cid);
    const base = prev || { id: cid, title: '', avatarUrl: '', isGroup: true, description: '', memberCount: 0, updatedAt: '', fetchedAt: 0 };
    const next = { ...base, link: link || null };
    this.map.set(cid, next);
    this._scheduleSave();
  }

  _syncLinkFromDriver(id) {
    if (!this._driverHasHealth()) return this.map.get(String(id))?.link || null;
    const h = this._healthOf(id);
    const cur = this.map.get(String(id));
    if (cur) {
      const hasHistory = h && ((Number(h.totalFailures) || 0) > 0 || (Number(h.failCount) || 0) > 0 || h.status === 'missing' || h.status === 'disabled');
      const next = hasHistory ? linkView(h) : null;
      const prev = cur.link || null;
      if (JSON.stringify(prev) !== JSON.stringify(next)) {
        cur.link = next;
        this._scheduleSave();
      }
    }
    return this._healthOf(id);
  }

  _noteLocalSuccess(id) {
    const cid = String(id);
    const prev = this.map.get(cid)?.link;
    if (!prev) return;
    if (prev.status === 'missing' || prev.status === 'disabled') {
      this.log(`会话 ${cid} 已恢复可访问（此前连续失败 ${prev.failCount} 次）`);
      this._storeLink(cid, { ...prev, status: 'active', failCount: 0, lastError: '', lastStatus: 0, lastCheckedAt: Date.now(), missingSince: 0, nextCheckAt: 0, cooldownMs: 0 });
      return;
    }
    if (prev.failCount) this._storeLink(cid, { ...prev, status: 'active', failCount: 0, lastError: '', lastStatus: 0, lastCheckedAt: Date.now() });
  }

  _noteLocalFailure(id, e) {
    const cid = String(id);
    const prev = this.map.get(cid)?.link || {
      status: 'active', failCount: 0, totalFailures: 0, lastError: '', lastStatus: 0,
      lastCheckedAt: 0, missingSince: 0, nextCheckAt: 0, cooldownMs: 0,
    };
    const now = Date.now();
    const failCount = (Number(prev.failCount) || 0) + 1;
    const detail = String(e?.detail || e?.message || e || '').replace(/\s+/g, ' ').slice(0, 180);
    const next = {
      ...prev,
      failCount,
      totalFailures: (Number(prev.totalFailures) || 0) + 1,
      lastError: String(e?.message || e || '').slice(0, 300),
      lastStatus: Number(e?.status) || 0,
      lastCheckedAt: now,
    };
    if (failCount >= LOCAL_THRESHOLD) {
      const first = prev.status !== 'missing' && prev.status !== 'disabled';
      const cooldown = Math.min(LOCAL_MAX_COOLDOWN_MS, first ? LOCAL_COOLDOWN_MS : Math.max(LOCAL_COOLDOWN_MS, (Number(prev.cooldownMs) || 0) * 2));
      next.status = 'missing';
      next.missingSince = prev.missingSince || now;
      next.cooldownMs = cooldown;
      next.nextCheckAt = now + cooldown;
      if (first) {
        this.log(`会话 ${cid} 不可用（连续 ${failCount} 次：${detail}）：停止查询 ${Math.round(cooldown / 60000)} 分钟`);
      } else {
        this.log(`会话 ${cid} 仍不可用（第 ${failCount} 次：${detail}），下次探测 ${Math.round(cooldown / 60000)} 分钟后`);
      }
    } else {
      this.log(`会话 ${cid} 查询失败（${e?.status || '?'} ${detail}）· 连续失败 ${failCount}/${LOCAL_THRESHOLD} 次`);
    }
    this._storeLink(cid, next);
    return next;
  }

  // ------------------------------------------------------------ 读缓存
  /** 同步读缓存（控制台渲染用，不发请求） */
  get(id) {
    const cid = String(id);
    const cached = this.map.get(cid);
    const health = this._healthOf(cid);
    const link = linkView(health);
    if (cached) return { ...cached, link, known: true };
    return {
      id: cid, title: '', avatarUrl: '', isGroup: true,
      description: '', memberCount: 0, updatedAt: '', fetchedAt: 0, known: false, link,
    };
  }

  /** 彻底移除某群资料缓存（群删除/机器人被移出后调用） */
  remove(id) {
    const cid = String(id);
    const had = this.map.delete(cid);
    if (had) this._scheduleSave();
    return had;
  }

  /** 该会话当前是否处于不可用冷却期（控制台/refresh 跳过上游请求） */
  isUnavailableNow(id) {
    const now = Date.now();
    return linkUnavailable(this._healthOf(id), now);
  }

  /** 用已有上下文更新缓存（Session._ensureInitialized 里拿到 ctx 后顺手写入） */
  updateFromContext(id, ctx = {}) {
    if (!ctx || typeof ctx !== 'object') return null;
    const cid = String(id);
    const prev = this.map.get(cid) || { id: cid, title: '', avatarUrl: '', isGroup: true, description: '', memberCount: 0, link: null };
    const title = String(ctx.title || ctx.display_title || ctx.name || prev.title || '').trim();
    const avatarUrl = pickAvatar(ctx) || prev.avatarUrl || '';
    const description = String(ctx.description || prev.description || '').trim();
    const memberCount = Number(ctx.memberCount ?? ctx.member_count ?? prev.memberCount) || 0;
    const isDirect = ctx.isGroup === false || isDirectConv(ctx);
    const next = {
      ...prev,
      id: cid,
      title,
      avatarUrl,
      isGroup: isDirect ? false : (title ? true : Boolean(prev.isGroup && !prev.fetchedAt)),
      description,
      memberCount,
      updatedAt: prev.updatedAt || new Date().toISOString(),
    };
    this.map.set(cid, next);
    // 拿到有效上下文 = 会话可访问：清掉不可用标记（driver 侧在 api() 成功时已自动清）
    if (!this._driverHasHealth()) this._noteLocalSuccess(cid);
    else this._syncLinkFromDriver(cid);
    this._scheduleSave();
    return this.get(cid);
  }

  /** 是否过期（无缓存或超过 TTL）；不可用冷却期内的会话不算过期（不刷新） */
  isStale(id) {
    if (this.isUnavailableNow(id)) return false;
    const c = this.map.get(String(id));
    if (!c) return true;
    if (!c.title && !c.avatarUrl) return true;
    return !c.fetchedAt || Date.now() - c.fetchedAt > this.ttlMs;
  }

  /**
   * 刷新某个会话的资料；force=false 且未过期时直接用缓存。
   *  - 不可用冷却期内：直接返回缓存（不请求上游）
   *  - 会话级失败（机器人不在群/群不存在/被禁用）：交给 driver 健康计数（或本地计数），
   *    不再重复打 getConversation / getGroupTitle / listConversations（避免一次刷新多次计失败）
   *  - 任何接口失败都吞掉，保留旧值
   */
  async refresh(id, { force = false, context = null } = {}) {
    const cid = String(id);
    if (!force && context) return this.updateFromContext(cid, context);
    if (this.isUnavailableNow(cid)) return this.get(cid);
    if (!force && !this.isStale(cid)) return this.get(cid);
    if (this._inflight.has(cid)) return this._inflight.get(cid);
    const p = (async () => {
      const driver = this.bot?.driver;
      let ctx = context;
      let raw = null;
      let httpErr = null;
      const withTimeout = (promise, ms = 4000) => Promise.race([
        promise,
        new Promise((r) => { setTimeout(() => r(null), ms).unref?.(); }),
      ]);
      if (!ctx && typeof driver?.getConversationContext === 'function') {
        try { ctx = await withTimeout(Promise.resolve(driver.getConversationContext(cid))); }
        catch (e) { httpErr = e; }
        if (!ctx) {
          const h = this._healthOf(cid);
          const failed = Boolean(httpErr) || Boolean(h && ((Number(h.failCount) || 0) > 0 || (Number(h.lastStatus) || 0) >= 400 || h.status === 'missing' || h.status === 'disabled'));
          if (failed) {
            if (!this._driverHasHealth()) {
              if (httpErr) this._noteLocalFailure(cid, httpErr);
              else if (!this._healthOf(cid)?.failCount) this._noteLocalFailure(cid, { status: 404, message: `会话 ${cid} 资料不可用` });
            }
            return this.get(cid);
          }
        }
      }
      // 原始会话对象里可能有头像字段（Kuke getConversation）
      if (!pickAvatar(ctx) && !isDirectConv(ctx || {}) && typeof driver?.getConversation === 'function' && !driver?.isConversationUnavailable?.(cid)) {
        try { raw = await withTimeout(Promise.resolve(driver.getConversation(cid))); } catch { /* 忽略 */ }
      }
      let title = String(ctx?.title || ctx?.display_title || '').trim() || pickTitle(raw);
      let avatarUrl = pickAvatar(ctx) || pickAvatar(raw);
      let description = String(ctx?.description || raw?.description || '').trim();
      let memberCount = Number(ctx?.memberCount ?? ctx?.member_count ?? raw?.member_count) || 0;
      // 会话列表兜底（一次性取回所有会话的标题/头像）
      if ((!title || !avatarUrl) && !driver?.isConversationUnavailable?.(cid) && typeof driver?.listConversations === 'function') {
        try {
          const list = await withTimeout(Promise.resolve(driver.listConversations()), 5000);
          const hit = (Array.isArray(list) ? list : []).find((c) => String(c?.id ?? c?.conversation_id ?? '') === cid);
          if (hit) {
            if (!title) title = pickTitle(hit);
            if (!avatarUrl) avatarUrl = pickAvatar(hit);
            if (!description) description = String(hit.description || '').trim();
            if (!memberCount) memberCount = Number(hit.member_count ?? hit.memberCount) || 0;
          }
        } catch { /* 忽略 */ }
      }
      const prev = this.map.get(cid) || { id: cid, title: '', avatarUrl: '', isGroup: true, description: '', memberCount: 0, updatedAt: '', fetchedAt: 0, link: null };
      const direct = raw ? isDirectConv(raw) : (ctx?.type === 'direct' || ctx?.is_direct === true || ctx?.isGroup === false);
      const next = {
        ...prev,
        id: cid,
        title: title || prev.title || '',
        avatarUrl: avatarUrl || prev.avatarUrl || '',
        isGroup: direct ? false : (title ? true : (prev.title ? prev.isGroup : false)),
        description: description || prev.description || '',
        memberCount: memberCount || prev.memberCount || 0,
        updatedAt: new Date().toISOString(),
        fetchedAt: Date.now(),
      };
      this.map.set(cid, next);
      if (ctx || raw || title || avatarUrl) {
        if (!this._driverHasHealth()) this._noteLocalSuccess(cid);
        else this._syncLinkFromDriver(cid);
      }
      this._scheduleSave();
      return this.get(cid);
    })();
    this._inflight.set(cid, p);
    try {
      return await p;
    } finally {
      this._inflight.delete(cid);
    }
  }

  /**
   * 并发刷新多个会话：
   *  1) 先用 driver.listConversations() 一次拉回全部群资料（权威清单，过滤掉已不可用的会话），
   *     清单里出现的群直接更新资料并标记恢复；
   *  2) 清单里没有的（可能是已被移出/群已删除的历史会话）再逐个确认，触发健康计数/退避。
   * 冷却期内的会话不会进入任何上游请求。
   */
  async refreshMany(ids = [], { force = false, concurrency = 3 } = {}) {
    const list0 = [...new Set((ids || []).map(String))];
    const driver = this.bot?.driver;
    let listed = null;
    const checkedThisRound = new Set();
    // 不可用冷却期内的会话一律跳过（即使 force），不触发任何上游请求
    const needRefresh = list0.filter((id) => !this.isUnavailableNow(id) && (force || this.isStale(id)));
    if (!needRefresh.length) return;
    // 1) 列表接口：只在有可刷新项且 driver 支持时调用一次（一次拉回全部群资料/健康状态）
    if (typeof driver?.listConversations === 'function' && this._driverHasHealth()) {
      try {
        const raw = await Promise.race([
          Promise.resolve(driver.listConversations()),
          new Promise((r) => { setTimeout(() => r(null), 5000).unref?.(); }),
        ]);
        if (Array.isArray(raw)) {
          listed = new Map();
          const stamp = Date.now();
          // 列表是权威清单：不在清单里的历史会话（机器人被移出/群已解散）在清单成功返回后
          // 直接计入一次会话级失败（同样走连续阈值 + 冷却退避），无需再逐个 GET 确认
          for (const c of raw) {
            const id = String(c?.id ?? c?.conversation_id ?? '');
            if (!id) continue;
            listed.set(id, c);
            const prev = this.map.get(id) || { id, title: '', avatarUrl: '', isGroup: true, description: '', memberCount: 0, updatedAt: '', fetchedAt: 0, link: null };
            const direct = isDirectConv(c);
            const title = pickTitle(c);
            const next = {
              ...prev,
              id,
              title: title || prev.title || '',
              avatarUrl: pickAvatar(c) || prev.avatarUrl || '',
              isGroup: direct ? false : (title ? true : prev.isGroup),
              description: String(c?.description || prev.description || '').trim(),
              memberCount: Number(c?.member_count ?? c?.memberCount ?? prev.memberCount) || 0,
              updatedAt: new Date().toISOString(),
              fetchedAt: stamp,
            };
            this.map.set(id, next);
            if (!this._driverHasHealth()) this._noteLocalSuccess(id);
            else this._syncLinkFromDriver(id);
          }
          this._scheduleSave();
          // 清单里没有的历史会话 → 按会话级失败计数（达到阈值后进入冷却，期间不再请求上游）
          for (const id of needRefresh) {
            if (listed.has(id) || this.isUnavailableNow(id)) continue;
            const rawId = /^\d+$/.test(id) ? Number(id) : NaN;
            if (!Number.isFinite(rawId)) continue;
            checkedThisRound.add(id);
            if (this._driverHasHealth()) {
              try {
                // 交给 driver 统一计数（与 GET 404 共用阈值/冷却/告警）
                await driver.getConversationContext(id);
              } catch { /* 忽略 */ }
              this._syncLinkFromDriver(id);
            } else {
              this._noteLocalFailure(id, { status: 404, message: `会话 ${id} 不在机器人的会话列表里（可能已被移出群或群已解散）` });
            }
          }
        }
      } catch { listed = null; }
    }
    // 2) 不在清单里的 / driver 不支持列表的 → 逐个刷新确认
    const queue = needRefresh.filter((id) => {
      if (this.isUnavailableNow(id)) return false;
      if (checkedThisRound.has(id)) return false; // 本轮已确认过（不在清单里 → 已计数/进入冷却）
      if (listed && listed.has(id)) return false; // 已在列表里拿到最新资料
      return true;
    });
    if (!queue.length) return;
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (idx < queue.length) {
        const id = queue[idx++];
        if (this.isUnavailableNow(id)) continue;
        try { await this.refresh(id, { force: true }); } catch { /* 忽略 */ }
      }
    });
    await Promise.allSettled(workers);
  }
}

export { UNAVAILABLE_CODES };
