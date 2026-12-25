import WebSocket from 'ws';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { maskSecret, preview } from './logger.js';
import { formatKukeMessage } from './format.js';

/** 上传用：把「路径、Buffer 或 {buffer, filename}」统一成 { buffer, filename } */
async function readUpload(file) {
  if (Buffer.isBuffer(file)) return { buffer: file, filename: 'upload.bin' };
  // {buffer, filename} 对象（sendImageFromUrl 下载后传的就是这种）——以前会走 String(file)
  // 变成 '[object Object]' 去 open 文件，报 ENOENT
  if (file && typeof file === 'object' && Buffer.isBuffer(file.buffer)) {
    return { buffer: file.buffer, filename: file.filename || 'upload.bin' };
  }
  const filePath = String(file || '');
  if (!filePath) throw new Error('缺少文件路径');
  const buffer = await readFile(filePath);
  return { buffer, filename: path.basename(filePath) };
}

/**
 * KukeChat Bot API 驱动（真实云端通道）
 *
 * REST: https://chat-api.kuke.ink/api/v1   Authorization: Bot <机器人Key>
 * WS:   wss://chat-api.kuke.ink/bot/ws?key=<机器人Key>
 *
 * 事件约定：{ type, data } -> onEvent(type, data)
 */
export class KukeDriver {
  constructor({
    botKey,
    userToken = '',
    kukeUsername = '',
    kukePassword = '',
    apiBase = 'https://chat-api.kuke.ink/api/v1',
    wsUrl = 'wss://chat-api.kuke.ink/bot/ws',
    log = () => {},
    reconnectDelay = 3000,
    maxReconnectAttempts = 6,    // 连续失败这么多次后熔断，不再无限重连
    maxReconnectDelay = 300000,  // 退避上限 5 分钟
    probeInterval = 900000,      // 熔断后每 15 分钟探活一次（GET /bot-api/me）
    pingInterval = 25000,
    fetchImpl,
    createSocket,
  } = {}) {
    if (!botKey) throw new Error('KukeDriver 需要机器人 Key（XCAI_BOT_KEY / botKey）');
    this.botKey = botKey;
    this.userToken = String(userToken || '').trim();
    this.kukeUsername = String(kukeUsername || '').trim();
    this.kukePassword = String(kukePassword || '').trim();
    this.apiBase = apiBase.replace(/\/$/, '');
    this.wsUrl = wsUrl;
    // log 可以是 logger 对象（info/warn/error/debug）或函数；统一适配
    if (log && typeof log === 'object' && typeof log.info === 'function') {
      this.log = (level, ...a) => (log[level] ? log[level](...a) : log.info(...a));
    } else {
      this.log = typeof log === 'function' ? (level, ...a) => log(...a) : () => {};
    }
    this.reconnectDelay = reconnectDelay;
    this.maxReconnectAttempts = Math.max(1, Number(maxReconnectAttempts) || 6);
    this.maxReconnectDelay = Math.max(this.reconnectDelay, Number(maxReconnectDelay) || 300000);
    this.probeInterval = Math.max(10, Number(probeInterval) || 900000);
    this.pingInterval = pingInterval;
    this._fetch = fetchImpl || globalThis.fetch;
    this._createSocket = createSocket || ((url) => new WebSocket(url));
    this._handler = null;
    this.ws = null;
    this.botUserId = null;
    this._pingTimer = null;
    this._closed = false;
    this._reconnectTimer = null;
    this._reconnects = 0;        // 连续重连失败次数（open 时清零）
    this.halted = false;         // 熔断：Key 可能失效，已停止重连，只保留低频探活
    this._haltReason = '';
    this._authDead = false;      // REST 已确认 401（Key 无效）
    this._authReason = '';
    this._probeTimer = null;
    this._convCache = new Map(); // cid -> { isGroup, title }
  }

  onEvent(fn) { this._handler = fn; }

  // ---------------------------------------------------------------- REST
  _headers(withJson = false) {
    return {
      Authorization: `Bot ${this.botKey}`,
      'X-Kuke-Bot-Key': this.botKey,
      'X-Kuke-Client': 'xcai-bot-js/1.0',
      ...(withJson ? { 'Content-Type': 'application/json' } : {}),
    };
  }

  /** 统一 REST 请求，返回 JSON（204/空返回 null） */
  async api(method, path, { body, query } = {}) {
    let url = `${this.apiBase}${path}`;
    if (query && Object.keys(query).length) {
      const qs = new URLSearchParams(
        Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')
      );
      url += `?${qs.toString()}`;
    }
    let res;
    try {
      res = await this._fetch(url, {
        method,
        headers: this._headers(body !== undefined),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      throw new Error(`KukeChat API ${method} ${path} 网络错误: ${e.message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 200);
      try { const j = JSON.parse(text); detail = j.message || j.error || j.detail || detail; } catch {}
      const hint = res.status === 401 ? '（Bot Key 无效或鉴权格式错误）'
        : res.status === 403 ? '（机器人被停用/禁言/权限不足）'
        : res.status === 404 ? '（会话/消息/用户不存在）'
        : res.status === 422 ? '（参数不合法）' : '';
      // Key 失效不是网络抖动：标记按永久故障处理（WS 重连也熔断，不再无限撞）
      if (res.status === 401) this._noteAuthFailure(`HTTP 401 ${detail}`);
      throw new Error(`KukeChat API ${method} ${path} -> ${res.status} ${detail}${hint}`);
    }
    if (!text.trim()) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  /**
   * 用户名密码登录（持久令牌）：POST /auth/login，返回 access_token 并就地生效。
   * 令牌 JWT 约 7 天过期——重启自动重新登录，401 时也会自动重登一次，无需人工换 token。
   */
  async login() {
    if (!this.kukeUsername || !this.kukePassword) {
      throw new Error('未配置 XCAI_KUKE_USERNAME / XCAI_KUKE_PASSWORD，无法自动登录');
    }
    const pathname = '/auth/login';
    const ts = String(Date.now());
    const nonce = randomBytes(12).toString('hex');
    const proof = createHash('sha256')
      .update(`POST|${pathname}|${ts}|${nonce}|KukeChat`)
      .digest('hex');
    const res = await this._fetch(`${this.apiBase}${pathname}`, {
      method: 'POST',
      headers: {
        'X-Kuke-Client': 'kukechat-bot/xcai',
        'X-Kuke-Timestamp': ts,
        'X-Kuke-Nonce': nonce,
        'X-Kuke-Proof': proof,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: this.kukeUsername, password: this.kukePassword, remember_me: true }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`KukeChat 登录失败 HTTP ${res.status}：${text.slice(0, 160)}`);
    }
    let j;
    try { j = JSON.parse(text); } catch { throw new Error(`KukeChat 登录响应不是 JSON：${text.slice(0, 120)}`); }
    const token = j.access_token || j.token || j.data?.access_token;
    if (!token) throw new Error('KukeChat 登录成功但没拿到 access_token');
    this.userToken = token;
    this.log('info', `KukeChat 用户登录成功（${this.kukeUsername}），社区接口令牌已更新（约 7 天有效，重启/401 自动重登）`);
    return token;
  }

  /**
   * 社区接口（动态广场 /posts、GameJam 组队 /teamup、用户公开资料 /users、群表情 /emojis 等）。
   * 这些路由要「用户 Bearer Token + 客户端证明头」，Bot Key 无权访问；
   * 令牌优先用账号密码自动登录（XCAI_KUKE_USERNAME / XCAI_KUKE_PASSWORD），
   * 也兼容 XCAI_KUKE_USER_TOKEN 手动配置；401 时自动重登一次再试。
   * **只读保证**：非 GET 请求一律拒绝——这些工具只获取信息，绝不拿账户做写操作。
   */
  async communityApi(method, apiPath, { query, body } = {}) {
    if (String(method).toUpperCase() !== 'GET') {
      throw new Error('communityApi 只允许 GET（只读保护：不拿你的账户做发帖/申请/打赏等写操作）');
    }
    if (!this.userToken && (this.kukeUsername || this.kukePassword)) {
      await this.login().catch((e) => this.log('warn', `自动登录失败：${e.message}`));
    }
    if (!this.userToken) throw new Error('未配置 KukeChat 用户令牌（配 XCAI_KUKE_USERNAME/XCAI_KUKE_PASSWORD 自动登录，或 XCAI_KUKE_USER_TOKEN 手动令牌）');
    const pathname = String(apiPath || '').startsWith('/') ? String(apiPath) : `/${apiPath}`;
    let url = `${this.apiBase}${pathname}`;
    if (query && Object.keys(query).length) {
      const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== ''));
      url += `?${qs.toString()}`;
    }
    const buildHeaders = () => {
      const ts = String(Date.now());
      const nonce = randomBytes(12).toString('hex');
      const proof = createHash('sha256')
        .update(`GET|${pathname}|${ts}|${nonce}|KukeChat`)
        .digest('hex');
      return {
        Authorization: `Bearer ${this.userToken}`,
        'X-Kuke-Client': 'kukechat-bot/xcai',
        'X-Kuke-Timestamp': ts,
        'X-Kuke-Nonce': nonce,
        'X-Kuke-Proof': proof,
      };
    };
    let res;
    try {
      res = await this._fetch(url, {
        method: 'GET', headers: buildHeaders(),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      throw new Error(`KukeChat 社区接口 GET ${pathname} 网络错误: ${e.message}`);
    }
    // 令牌过期 → 自动重登一次再试（有账号密码时）
    if (res.status === 401 && this.kukeUsername && this.kukePassword) {
      this.log('warn', '社区接口 401，用户令牌疑似过期，自动重新登录…');
      await this.login();
      res = await this._fetch(url, {
        method: 'GET', headers: buildHeaders(),
        signal: AbortSignal.timeout(20000),
      });
    }
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 200);
      try { const j = JSON.parse(text); detail = j.detail || j.message || j.error || detail; } catch {}
      throw new Error(`KukeChat 社区接口 GET ${pathname} -> ${res.status} ${detail}`);
    }
    if (!text.trim()) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  /** 当前群文件列表（Bot API，支持文件名搜索/按上传者筛选） */
  async listGroupFiles(conversationId, { q = '', uploaderId, limit = 20, offset = 0, folderId } = {}) {
    return this.api('GET', `/bot-api/conversations/${encodeURIComponent(conversationId)}/files`, {
      query: { q, uploader_id: uploaderId, limit, offset, folder_id: folderId },
    });
  }

  /**
   * 发送消息（正文 message 字符串，支持文本/Markdown/元素）
   * @param {object} [opts] { elements, metadata, type, raw }
   *   elements: BotMessageElement[]（按钮/卡片等，最多 50），需要交互组件时用
   *   raw: true 时不自动包 <markdown>（自己已经写好标签时用）
   */
  async sendMessage(conversationId, content, opts = {}) {
    // KukeChat 只有包在 <markdown> 里才渲染 Markdown；纯文本会原样显示。
    // formatKukeMessage 只在内容确实像 Markdown 时才包，聊天短句保持纯文本。
    const body = { message: opts.raw === true ? String(content) : formatKukeMessage(content) };
    if (opts.type) body.type = opts.type;
    if (opts.metadata && typeof opts.metadata === 'object') body.metadata = opts.metadata;
    if (Array.isArray(opts.elements) && opts.elements.length) body.elements = opts.elements.slice(0, 50);
    // 网络抖动时重试一次：实测有过 "fetch failed" 把一条气泡直接吞掉（还连带 WS 重连）。
    // 只重试"没拿到响应"的错误，且最多一次 —— 重试过多反而可能发重复。
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.api('POST', `/bot-api/conversations/${encodeURIComponent(conversationId)}/messages`, { body });
      } catch (e) {
        lastErr = e;
        const retriable = /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|网络错误/i.test(String(e.message));
        if (!retriable || attempt === 1) break;
        this.log('warn', `发送消息网络错误，400ms 后重试一次：${String(e.message).slice(0, 80)}`);
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw lastErr;
  }

  /** 给指定用户发私信（临时会话） */
  async sendDirectMessage(userId, content, opts = {}) {
    const body = { message: opts.raw === true ? String(content) : formatKukeMessage(content) };
    if (opts.metadata && typeof opts.metadata === 'object') body.metadata = opts.metadata;
    if (Array.isArray(opts.elements) && opts.elements.length) body.elements = opts.elements.slice(0, 50);
    return this.api('POST', `/bot-api/users/${encodeURIComponent(userId)}/messages`, { body });
  }

  /** 按 payload 发私信（POST /bot-api/direct/messages，user_id 必填） */
  async sendDirectByPayload(userId, content, opts = {}) {
    const body = {
      user_id: Number(userId),
      message: opts.raw === true ? String(content) : formatKukeMessage(content),
    };
    if (opts.type) body.type = opts.type;
    if (opts.metadata && typeof opts.metadata === 'object') body.metadata = opts.metadata;
    if (Array.isArray(opts.elements) && opts.elements.length) body.elements = opts.elements.slice(0, 50);
    return this.api('POST', '/bot-api/direct/messages', { body });
  }

  /** 机器人所在的会话列表（启动时可用来自省/补打招呼） */
  async listConversations() {
    const data = await this.api('GET', '/bot-api/conversations');
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.conversations)) return data.conversations;
    if (Array.isArray(data?.items)) return data.items;
    if (Array.isArray(data?.data)) return data.data;
    return [];
  }

  /** 最近消息：GET /bot-api/conversations/{cid}/messages?limit=50 */
  /**
   * 拉历史消息。opts.before/after = 消息 id（翻旧账用，GET 支持 before_id/after_id 分页）。
   * 返回按时间正序。
   */
  async getMessages(conversationId, limit = 50, opts = {}) {
    const query = { limit: Math.min(100, Math.max(1, limit)) };
    if (opts.before != null) query.before_id = opts.before;
    if (opts.after != null) query.after_id = opts.after;
    const data = await this.api('GET', `/bot-api/conversations/${encodeURIComponent(conversationId)}/messages`, { query });
    const arr = Array.isArray(data) ? data
      : Array.isArray(data?.messages) ? data.messages
        : Array.isArray(data?.data) ? data.data : [];
    // 服务端返回新→旧，统一翻成正序，调用方不用关心
    return arr.sort((a, b) => Number(a.id) - Number(b.id));
  }

  /** 群信息：判断群聊 vs 私聊。私聊 conversation_id 是 direct 会话，无群标题。 */
  async getGroupTitle(conversationId) {
    if (this._convCache.has(conversationId)) return this._convCache.get(conversationId).title || '';
    let info = null;
    try {
      info = await this.api('GET', `/bot-api/conversations/${encodeURIComponent(conversationId)}`);
    } catch (e) {
      this.log('warn', `获取会话信息失败 ${conversationId}: ${e.message}`);
    }
    const conv = info?.conversation || info || {};
    const isDirect = conv.is_direct === true || conv.type === 'direct' || conv.kind === 'direct'
      || conv.is_private === true;
    const title = isDirect ? '' : (conv.title || conv.name || '');
    this._convCache.set(conversationId, { isGroup: !isDirect && Boolean(title), title });
    return title;
  }

  async isGroupChat(conversationId) {
    await this.getGroupTitle(conversationId);
    return this._convCache.get(conversationId)?.isGroup === true;
  }

  /** 在线用户：GET /bot-api/users/online */
  async getOnlineUsers() {
    const data = await this.api('GET', '/bot-api/users/online');
    const users = Array.isArray(data?.users) ? data.users : (Array.isArray(data) ? data : []);
    return JSON.stringify(users.map((u) => ({
      id: u.id,
      username: u.username,
      nickname: u.nickname || u.display_name || '',
      online: u.online,
    })));
  }

  // ------------------------------------------------ 客户端证明头（公开接口用，与用户 JWT 无关）
  /**
   * 客户端证明头（request_guard.py）：/api/v1 下所有非 bot-api 请求都要带，
   * 算法是公开的 —— sha256("METHOD|路径(去掉/api/v1)|时间戳|nonce|KukeChat")，
   * 前缀必须是 kukechat-web/ 等 ALLOWED_CLIENT_PREFIXES 之一。2026-12-12 服务端源码核准。
   * 本项目只用它访问**无需登录的公开接口**（如机器人市场详情 GET /bots/{id}），
   * 用户级（要登录的）接口一律不碰——机器人只做机器人能做的事。
   */
  _proofHeaders(method, path) {
    const ts = String(Date.now());
    const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`; // ≥12 字符
    // this.apiBase 已含 /api/v1，传入的 path 就是服务端口径里的"去掉 /api/v1 的相对路径"
    const rel = path.startsWith('/api/v1') ? path.replace('/api/v1', '', 1) : path;
    const proof = createHash('sha256').update(`${method.toUpperCase()}|${rel}|${ts}|${nonce}|KukeChat`).digest('hex');
    return {
      'x-kuke-client': 'kukechat-web/1.0',
      'x-kuke-timestamp': ts,
      'x-kuke-nonce': nonce,
      'x-kuke-proof': proof,
    };
  }

  /** 群信息 / 会话信息（原始对象） */
  async getConversation(conversationId) {
    return this.api('GET', `/bot-api/conversations/${encodeURIComponent(conversationId)}`);
  }

  /**
   * 群聊上下文（给模型看的版本）：群名、简介、公告、人数、进群方式、是否慢速模式。
   * 只取公共信息，不含成员隐私。失败返回 null（调用方自己兜底）。
   */
  async getConversationContext(conversationId) {
    let raw;
    try {
      raw = await this.api('GET', `/bot-api/conversations/${encodeURIComponent(conversationId)}`);
    } catch (e) {
      this.log('warn', `获取群信息失败 ${conversationId}: ${e.message}`);
      return null;
    }
    const c = raw?.conversation || raw || {};
    const out = {
      id: c.id ?? conversationId,
      title: c.display_title || c.title || '',
      description: (c.description || '').trim(),
      announcement: (c.announcement || '').trim(),
      memberCount: Number(c.member_count) || 0,
      slowModeSeconds: Number(c.slow_mode_seconds) || 0,
      joinMode: c.join_mode || '',
      joinQuestion: (c.join_question || '').trim(),
      botEnabled: c.bot_enabled,
      type: c.type || '',
      avatarUrl: c.avatar_url || c.avatar || c.icon_url || c.icon || '',
    };
    // 顺手刷新 isGroup/title 缓存
    this._convCache.set(conversationId, {
      isGroup: Boolean(out.title),
      title: out.title,
    });
    return out;
  }

  /**
   * 群成员（含 role / level / muted 等）。
   * Kuke 返回的是 `{ items: [...] }`（BotConversationMembersRead），
   * 以前只认数组/members/data，导致"成员名单永远是空的"（2016 实测踩过）。
   */
  async getMembers(conversationId) {
    const data = await this.api('GET', `/bot-api/conversations/${encodeURIComponent(conversationId)}/members`);
    const items = Array.isArray(data) ? data
      : Array.isArray(data?.items) ? data.items
        : Array.isArray(data?.members) ? data.members
          : Array.isArray(data?.data) ? data.data
            : null;
    if (!items) {
      this.log('warn', `成员接口返回结构不认识: ${JSON.stringify(data).slice(0, 200)}`);
      return [];
    }
    if (!items.length) {
      this.log('debug', `成员列表为空 [${conversationId}] raw=${JSON.stringify(data).slice(0, 160)}`);
    }
    return items;
  }

  /** 用户公开信息 */
  async getUser(userId) {
    return this.api('GET', `/bot-api/users/${encodeURIComponent(userId)}`);
  }

  // ---------------------------------------------------------------- 媒体 / 文件
  /**
   * 上传文件（multipart），返回 { url, filename, content_type }。
   * @param {'image'|'voice'} kind
   * @param {string|Buffer} file 本地路径或二进制
   */
  async upload(kind, file) {
    if (!['image', 'voice'].includes(kind)) throw new Error(`不支持的媒体类型: ${kind}`);
    const { buffer, filename } = await readUpload(file);
    const form = new FormData();
    form.append('file', new Blob([buffer]), filename);
    const res = await this._fetch(`${this.apiBase}/bot-api/uploads/${kind}`, {
      method: 'POST',
      headers: this._headers(false), // 让 fetch 自己带 multipart boundary
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    if (!res.ok) {
      const hint = res.status === 413 ? '（语音最大 2MB）' : res.status === 422 ? '（格式不支持）' : '';
      throw new Error(`上传${kind}失败 ${res.status}${hint}: ${text.slice(0, 200)}`);
    }
    try { return JSON.parse(text); } catch { return { raw: text }; }
  }

  /** 上传图片后发给会话，返回消息对象 */
  async sendImage(conversationId, file) {
    const up = await this.upload('image', file);
    const url = up?.url || up?.file?.url;
    if (!url) throw new Error('上传图片未返回 url');
    // 真机验证：type:'image' + content=url 会被服务端存成标准图片消息（比 <img> 标签更"原生"）
    return this.sendMessage(conversationId, url, { type: 'image' });
  }

  /**
   * 下载一张网络图片并作为图片消息发出。
   * 服务端要求消息里的图片 url 必须是本站上传的（require_message_image_upload_url），
   * 所以外站直链必须先下载→走 bot 上传接口，这就是给模型用的"发网络图片"通道。
   */
  async sendImageFromUrl(conversationId, url) {
    const uploaded = await this._uploadImageFromUrl(url);
    return this.sendMessage(conversationId, uploaded, { type: 'image' });
  }

  /**
   * 网络图片 URL → 下载到内存 → 走 bot 上传接口换本站 url（带缓存，同一 URL 30 分钟内复用）。
   * 全程 Buffer，不落临时文件（无清理负担）。服务端要求消息里的图片必须是本站上传的 url。
   */
  async _uploadImageFromUrl(url) {
    const key = String(url || '').trim();
    if (!/^https?:\/\//i.test(key)) throw new Error('图片必须是以 http(s) 开头的直链');
    if (!this._imageCache) this._imageCache = new Map();
    const hit = this._imageCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.url;
    let res;
    try {
      res = await this._fetch(key, { signal: AbortSignal.timeout(15000), redirect: 'follow' });
    } catch (e) {
      throw new Error(`下载图片失败: ${e.message}`);
    }
    if (!res.ok) throw new Error(`下载图片失败 HTTP ${res.status}`);
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (!type.startsWith('image/')) throw new Error(`链接不是图片（${type || '未知类型'}）`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) throw new Error('图片超过 8MB 上限');
    const ext = (type.split('/')[1] || 'png').split(';')[0].replace('jpeg', 'jpg');
    const up = await this.upload('image', { buffer: buf, filename: `image.${ext}` });
    const uploaded = up?.url || up?.file?.url;
    if (!uploaded) throw new Error('上传图片未返回 url');
    this._imageCache.set(key, { url: uploaded, at: Date.now() });
    if (this._imageCache.size > 60) {
      // 简单淘汰最旧一条
      const oldest = this._imageCache.keys().next().value;
      this._imageCache.delete(oldest);
    }
    return uploaded;
  }

  /** 下载网络图片作为「表情包」发出（<sticker src> 元素，客户端按表情包渲染） */
  async sendStickerFromUrl(conversationId, url) {
    const uploaded = await this._uploadImageFromUrl(url);
    return this.sendMessage(conversationId, `<sticker src="${uploaded}"/>`, { raw: true });
  }

  /**
   * 发一个"表情包"：Kuke 没有独立的 sticker 上传接口，把图片上传后按 <sticker> 元素发出，
   * 客户端会当表情包渲染（尺寸更小、不占大图）。用 GIF/PNG 都行。
   */
  async sendSticker(conversationId, file) {
    const up = await this.upload('image', file);
    if (!up?.url) throw new Error('上传表情包未返回 url');
    return this.sendMessage(conversationId, `<sticker src="${up.url}"/>`, { raw: true });
  }

  /** 上传语音后发给会话（webm/ogg/mp3/m4a/aac/wav，≤2MB） */
  async sendVoice(conversationId, file, durationMs) {
    const up = await this.upload('voice', file);
    if (!up?.url) throw new Error('上传语音未返回 url');
    const dur = durationMs ? ` duration_ms="${Number(durationMs)}"` : '';
    return this.sendMessage(conversationId, `<audio src="${up.url}"${dur}/>`);
  }

  /** 发群文件（需群 Pro 及以上） */
  async sendFile(conversationId, file, { announce = true, permanent = false, folderId } = {}) {
    const { buffer, filename } = await readUpload(file);
    const form = new FormData();
    form.append('file', new Blob([buffer]), filename);
    form.append('announce', String(announce));
    form.append('permanent', String(permanent));
    if (folderId) form.append('folder_id', String(folderId));
    const res = await this._fetch(`${this.apiBase}/bot-api/conversations/${encodeURIComponent(conversationId)}/files`, {
      method: 'POST',
      headers: this._headers(false),
      body: form,
      signal: AbortSignal.timeout(120000),
    });
    const text = await res.text();
    if (!res.ok) {
      const hint = res.status === 403 ? '（群未升级 Pro / 机器人被禁言 / files_locked）'
        : res.status === 413 ? '（文件超出群空间与临时文件上限）' : '';
      throw new Error(`发送文件失败 ${res.status}${hint}: ${text.slice(0, 200)}`);
    }
    try { return JSON.parse(text); } catch { return { raw: text }; }
  }

  /**
   * 大文件三步上传：① 申请上传票 POST /files/uploads → ② PUT 到票上的地址
   * → ③ 完成 POST /files/uploads/{upload_id}/complete。
   * 群空间/永久文件走这条路（小文件可直接用 sendFile 的一次性 multipart）。
   */
  async sendLargeFile(conversationId, file, { announce = true, permanent = false, folderId } = {}) {
    const { buffer, filename } = await readUpload(file);
    const ticket = await this.api('POST', `/bot-api/conversations/${encodeURIComponent(conversationId)}/files/uploads`, {
      body: {
        name: filename,
        size: buffer.length,
        content_type: 'application/octet-stream',
        permanent: Boolean(permanent),
        ...(folderId ? { folder_id: Number(folderId) } : {}),
      },
    });
    const uploadId = ticket?.upload_id || ticket?.id;
    const target = ticket?.url || ticket?.upload_url;
    if (!uploadId || !target) throw new Error(`申请文件上传票失败: ${JSON.stringify(ticket).slice(0, 200)}`);

    const putHeaders = {
      ...(ticket?.headers || {}),
      'Content-Type': ticket?.headers?.['Content-Type'] || 'application/octet-stream',
    };
    const put = await this._fetch(target, {
      method: ticket?.method || 'PUT',
      headers: putHeaders,
      body: buffer,
      signal: AbortSignal.timeout(300000),
    });
    if (!put.ok) throw new Error(`上传文件内容失败 ${put.status}: ${(await put.text()).slice(0, 200)}`);

    return this.api('POST', `/bot-api/conversations/${encodeURIComponent(conversationId)}/files/uploads/${encodeURIComponent(uploadId)}/complete`, {
      body: { announce: Boolean(announce) },
    });
  }

  // ---------------------------------------------------------------- 消息操作
  /** 撤回自己发的消息 */
  async recallMessage(conversationId, messageId) {
    return this.api('POST', `/bot-api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/recall`);
  }

  /** 表情回应（toggle：已有则取消） */
  async toggleReaction(conversationId, messageId, emoji = '👍') {
    return this.api('POST', `/bot-api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reactions`, {
      body: { emoji },
    });
  }

  /** 取消自己点的表情回应（DELETE 同一路径 + emoji） */
  async deleteReaction(conversationId, messageId, emoji = '👍') {
    return this.api('DELETE', `/bot-api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`);
  }

  /** 更新自己消息里的按钮状态 */
  async updateComponent(conversationId, messageId, componentId, patch = {}) {
    return this.api('PATCH', `/bot-api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/components/${encodeURIComponent(componentId)}`, {
      body: patch,
    });
  }

  // ---------------------------------------------------------------- 群管理（需管理员）
  async muteMember(conversationId, userId, { muted = true, minutes = 0 } = {}) {
    return this.api('PATCH', `/bot-api/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(userId)}/mute`, {
      body: muted ? { muted: true, minutes } : { muted: false },
    });
  }

  async removeMember(conversationId, userId) {
    return this.api('DELETE', `/bot-api/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(userId)}`);
  }

  async getJoinRequests(conversationId, { pendingOnly = true } = {}) {
    return this.api('GET', `/bot-api/conversations/${encodeURIComponent(conversationId)}/join-requests`, {
      query: { pending_only: pendingOnly },
    });
  }

  async reviewJoinRequest(requestId, approved, decisionNote = '') {
    return this.api('POST', `/bot-api/join-requests/${encodeURIComponent(requestId)}/review`, {
      body: { approved: Boolean(approved), ...(decisionNote ? { decision_note: decisionNote } : {}) },
    });
  }

  async getMe() {
    return this.api('GET', '/bot-api/me');
  }

  /**
   * 机器人市场分享卡片（share_card type=bot）——Gandi3 原版私聊宣传开头发的就是这个。
   * 关键认知：share_card 只是消息的 metadata，普通 bot 消息就能带，**不需要用户 JWT**。
   * 基础信息尽量从 getMe() 自动取（bot_id/名字/头像/简介），取不到用 Gandi3 原版兜底值。
   */
  async botCard() {
    if (this._botCardCache) return this._botCardCache;
    const card = {
      type: 'bot',
      bot_id: null,
      user_id: this.botUserId ?? null,
      name: 'XCAI',
      avatar_url: '',
      description: '💀非常强大的🤖群聊AI，👽持续调教中。。。⚡⚡⚡',
      commands: null,
      rating_average: 995,
      review_count: 995,
      install_count: 995,
      online: true,
    };
    try {
      const me = await this.getMe();
      const b = me?.bot || me || {};
      card.bot_id = b.id ?? card.bot_id;
      card.user_id = b.user_id ?? card.user_id;
      card.name = b.name || b.nickname || card.name;
      card.avatar_url = b.avatar_url || card.avatar_url;
      card.description = b.description || card.description;
    } catch { /* getMe 失败就用兜底值，卡片照发 */ }
    // 市场公开详情（GET /bots/{id}，带证明头即可）：评分/评价数/安装数用真实值，别学 Gandi3 写死 995
    if (card.bot_id != null) {
      try {
        const pub = await this._publicApi('GET', `/bots/${encodeURIComponent(card.bot_id)}`);
        const p = pub?.bot || pub || {};
        card.name = p.name || card.name;
        card.avatar_url = p.avatar_url || card.avatar_url;
        card.description = p.description || card.description;
        if (p.rating_average != null) card.rating_average = Math.round(p.rating_average);
        if (p.review_count != null) card.review_count = p.review_count;
        if (p.install_count != null) card.install_count = p.install_count;
        if (p.online != null) card.online = Boolean(p.online);
        if (Array.isArray(p.commands) && p.commands.length) card.commands = p.commands;
      } catch { /* 市场详情拿不到就保持 getMe/兜底值 */ }
    }
    this._botCardCache = card;
    return card;
  }

  /** 发一条带分享卡片的消息（text + metadata.share_card），卡片来自 botCard() 或配置的群卡片 */
  async sendShareCard(conversationId, text, card) {
    return this.sendMessage(conversationId, text, { metadata: { share_card: card } });
  }

  /** 公开 /api/v1 请求：只带客户端证明头、不带鉴权（如 GET /bots/{id} 机器人市场详情） */
  async _publicApi(method, path, opts = {}) {
    const realHeaders = this._headers;
    const proof = this._proofHeaders(method, path);
    this._headers = (withJson = false) => ({
      ...(withJson ? { 'Content-Type': 'application/json' } : {}),
      ...proof,
    });
    try {
      return await this.api(method, path, opts);
    } finally {
      this._headers = realHeaders;
    }
  }

  // ---------------------------------------------------------------- WebSocket
  /** 建立长连接；断线按指数退避重连，超过次数上限熔断并转低频探活 */
  connect() {
    this._closed = false;
    if (this.halted) {
      this.log('warn', `重连已熔断（${this._haltReason || '?'}），跳过 connect()；等探活成功或重启后再连`);
      return;
    }
    // 防双连接：探活恢复/手动重连时旧 socket 可能还活着（服务端继续推事件），
    // 不先关掉就会出现每条消息处理两次（真实事故：同一条真人消息被计成 2 条提交给模型）
    const oldWs = this.ws;
    if (oldWs && (oldWs.readyState === 0 || oldWs.readyState === 1)) {
      this.log('warn', '旧 WebSocket 仍存活，先关闭再重连（避免消息重复处理）');
      try { oldWs.removeAllListeners?.(); } catch { /* ignore */ }
      try { oldWs.close(); } catch { try { oldWs.terminate?.(); } catch { /* ignore */ } }
    }

    const url = `${this.wsUrl}?key=${encodeURIComponent(this.botKey)}`;
    this.log('info', `连接 KukeChat WebSocket… key=${maskSecret(this.botKey)}`);

    let ws;
    try {
      ws = this._createSocket(url);
    } catch (e) {
      this.log('error', `创建 WebSocket 失败: ${e.message}`);
      this._handleClose(1006, 'createSocket failed');
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      this.log('info', `WebSocket 已连接${this._reconnects ? `（重连第 ${this._reconnects} 次成功）` : ''}`);
      this._reconnects = 0;
      this.halted = false;
      this._haltReason = '';
      this._stopProbe();
      this._startPing();
    });

    ws.on('message', (raw) => {
      let payload;
      try { payload = JSON.parse(raw.toString()); }
      catch { this.log('warn', `收到非 JSON 帧: ${String(raw).slice(0, 100)}`); return; }
      const type = payload.type || '';
      const data = payload.data || {};

      if (type === 'bot.connection.ready') {
        this.botUserId = data.user_id ?? null;
        this.log('info', `机器人已就绪 bot_id=${data.bot_id ?? '?'} user_id=${this.botUserId ?? '?'}`);
        return;
      }
      if (type === 'pong' || type === 'bot.pong') return;

      // 日志：消息事件打印发送者与内容摘要
      if (type === 'message.created') {
        const name = data.sender_display_name || data.sender?.nickname || data.user_name || '?';
        const senderId = data.sender_id ?? data.sender?.id ?? '';
        const msgId = data.id ?? '';
        const kind = data.type && data.type !== 'text' ? ` ${data.type}` : 'text';
        const attached = Array.isArray(data.attachments) ? ` 附件${data.attachments.length}` : '';
        this.log('info',
          `收到消息 群${data.conversation_id} · ${name}${senderId !== '' ? `(#${senderId})` : ''}`
          + ` · msg#${msgId} · ${kind}${attached} · ${preview(data.content, 80)}`);
        // 非纯文本消息把字段原样打出来：图片地址到底放在哪个键上，一眼就能看出来
        if (data.type !== 'text') {
          this.log('info', `媒体字段(${data.type}): ${JSON.stringify({ content: data.content, metadata: data.metadata, attachments: data.attachments }).slice(0, 400)}`);
        }
        this.log('debug', `原始事件: ${JSON.stringify(data).slice(0, 800)}`);
      } else if (type === 'message.interaction') {
        // 群友点了机器人消息里的按钮/链接（服务端 conversations.py trigger_message_interaction 推送）
        this.log('info',
          `按钮交互 群${data.conversation_id} · ${data.user_name ?? '?'}(#${data.user_id ?? '?'})`
          + ` · ${data.kind ?? '?'} · action=${data.action ?? '?'} · action_id=${data.action_id ?? '?'}`
          + ` · value=${preview(String(data.value ?? ''), 40)}`);
      } else if (type.startsWith('group.') || type.startsWith('bot.') || type.startsWith('message.')) {
        this.log('debug', `事件 ${type} [${data.conversation_id ?? ''}]`);
      }

      try { this._handler?.(type, data); }
      catch (e) { this.log('error', `事件处理出错 ${type}: ${e.stack || e.message}`); }
    });

    ws.on('pong', () => this.log('debug', '收到 pong'));

    ws.on('error', (err) => {
      this.log('error', `WebSocket 错误: ${err.message}`);
    });

    ws.on('close', (code, reason) => {
      this._stopPing();
      if (this._closed) { this.log('info', 'WebSocket 已主动关闭'); return; }
      this._handleClose(typeof code === 'number' ? code : 1006, reason ? String(reason) : '');
    });
  }

  /**
   * WS 断开后的重连决策（独立成方法便于单测）：
   * - 鉴权类关闭码（1008 策略关闭 / 4001 / 4401 / 4403）或之前 REST 已判定 401 → 直接熔断
   * - 连续失败次数 > maxReconnectAttempts → 熔断，转低频探活
   * - 否则指数退避：base * 2^(n-1)（封顶 maxReconnectDelay）+ 0~20% 抖动
   */
  _handleClose(code, reason = '') {
    if (this._closed) return;
    this._stopPing();
    const authClose = code === 1008 || code === 4001 || code === 4401 || code === 4403;
    this._reconnects += 1;
    if (authClose || this._authDead) {
      this._halt(authClose ? `WS 以鉴权类关闭码 ${code} 断开（Bot Key 可能失效/被停用）` : `REST 返回 401（${this._authReason || 'Bot Key 无效'}）`);
      return;
    }
    if (this._reconnects > this.maxReconnectAttempts) {
      this._halt(`连续重连 ${this._reconnects - 1} 次均失败（最后 code=${code}${reason ? ` ${reason}` : ''}）`);
      return;
    }
    const exp = Math.min(this.maxReconnectDelay, this.reconnectDelay * 2 ** (this._reconnects - 1));
    const delay = Math.round(exp * (1 + Math.random() * 0.2)); // 抖动防惊群
    this.log('warn', `WebSocket 断开 (code=${code}${reason ? ` ${reason}` : ''})，第 ${this._reconnects}/${this.maxReconnectAttempts} 次重连将于 ${(delay / 1000).toFixed(1)}s 后进行`);
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => this.connect(), delay);
    this._reconnectTimer.unref?.();
  }

  /** 熔断：停止重连，打印明确告警，改为低频探活（恢复后自动重连） */
  _halt(reason) {
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    if (this.halted) return;
    this.halted = true;
    this._haltReason = reason;
    this.log('error', `⛔ 已停止重连：${reason}。请去 KukeChat 后台确认 Bot Key 是否有效/机器人是否被停用，更新 .env 后重启。`);
    this.log('info', `每 ${Math.round(this.probeInterval / 60000)} 分钟自动探活一次（GET /bot-api/me），恢复后自动重连`);
    this._startProbe();
  }

  _noteAuthFailure(reason) {
    this._authDead = true;
    this._authReason = reason;
    // 只告警/熔断一次；重连定时器由 _halt 清理
    this._halt(`REST 返回 401（${reason}）`);
  }

  _startProbe() {
    this._stopProbe();
    if (this._closed) return;
    const probe = async () => {
      if (this._closed) return;
      try {
        await this.api('GET', '/bot-api/me');
        // 探活成功 → 解除熔断并重连
        this.log('info', '探活成功，Bot Key 已恢复，重新连接 WebSocket…');
        this._authDead = false;
        this._authReason = '';
        this.halted = false;
        this._haltReason = '';
        this._reconnects = 0;
        this._stopProbe();
        this.connect();
      } catch (e) {
        this.log('debug', `探活失败（仍熔断中）: ${String(e.message).slice(0, 120)}`);
      }
    };
    this._probeTimer = setInterval(probe, this.probeInterval);
    this._probeTimer.unref?.();
  }

  _stopProbe() {
    if (this._probeTimer) clearInterval(this._probeTimer);
    this._probeTimer = null;
  }

  _startPing() {
    this._stopPing();
    this._pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.ping();
        this.log('debug', '发送 ping');
      }
    }, this.pingInterval);
    this._pingTimer.unref?.();
  }

  _stopPing() {
    if (this._pingTimer) clearInterval(this._pingTimer);
    this._pingTimer = null;
  }

  /** 手动强制重连（控制台「重连」按钮 / 熔断后人工恢复）：清熔断标记后重新建连 */
  reconnect() {
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._stopProbe();
    this._stopPing();
    if (this.ws) {
      this._closed = true;
      try { this.ws.close(1000, 'manual-reconnect'); } catch {}
      this.ws = null;
    }
    this._closed = false;
    this.halted = false;
    this._haltReason = '';
    this._authDead = false;
    this._authReason = '';
    this._reconnects = 0;
    this.log('info', '手动重连 WebSocket（已清除熔断状态）');
    this.connect();
  }

  close() {
    this._closed = true;
    clearTimeout(this._reconnectTimer);
    this._stopProbe();
    this._stopPing();
    if (this.ws) {
      try { this.ws.close(1000, 'shutdown'); } catch {}
      this.ws = null;
    }
  }
}
