import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { dirname } from 'node:path';
import { CREDENTIAL_FILE } from './constants.js';
import { CredentialError } from './errors.js';
import { decodeJwtPayload, isBlank, parseCookieString } from './utils.js';

/**
 * 登录凭证集合。
 *
 * chatglm.cn 网页端有三个关键凭据：
 *  - chatglm_refresh_token : 根凭据（有效期约 180 天），唯一能换 access_token 的东西
 *  - chatglm_token (access): 日常调用凭据（24h），与 Authorization: Bearer 同值
 *  - chatglm_user_id       : 账号 ID
 *
 * 重要：refresh 时服务端可能轮换 refresh_token，必须落盘覆盖。
 */
export class Credentials {
  constructor({ refreshToken, accessToken, userId, deviceId, cookie = {} } = {}) {
    this.refreshToken = refreshToken || '';
    this.accessToken = accessToken || '';
    this.userId = userId || '';
    this.deviceId = deviceId || '';
    this.cookie = { ...(cookie || {}) };
    if (!this.refreshToken && this.cookie.chatglm_refresh_token) {
      this.refreshToken = this.cookie.chatglm_refresh_token;
    }
    if (!this.accessToken && this.cookie.chatglm_token) {
      this.accessToken = this.cookie.chatglm_token;
    }
    if (!this.userId && this.cookie.chatglm_user_id) {
      this.userId = this.cookie.chatglm_user_id;
    }
    // 从 access token 的 JWT 载荷里补 uid / device_id（不校验签名，仅取字段）
    const payload = decodeJwtPayload(this.accessToken) || decodeJwtPayload(this.refreshToken);
    if (payload) {
      if (!this.userId && payload.uid) this.userId = payload.uid;
      if (!this.deviceId && payload.device_id) this.deviceId = payload.device_id;
    }
  }

  /** 是否有可用的根凭据 */
  get hasRefreshToken() {
    return !isBlank(this.refreshToken);
  }

  /** 是否有可用的 access token */
  get hasAccessToken() {
    return !isBlank(this.accessToken);
  }

  /** Cookie 头字符串（业务请求用） */
  get cookieHeader() {
    const c = {
      ...this.cookie,
      chatglm_token: this.accessToken,
      chatglm_refresh_token: this.refreshToken,
      chatglm_user_id: this.userId,
    };
    return Object.entries(c)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  /**
   * 用 refresh 响应更新凭据。
   * 铁律：响应里 refresh_token 非空就覆盖并落盘（可能轮换）。
   */
  applyRefreshResult(result = {}) {
    if (!isBlank(result.access_token)) this.accessToken = result.access_token;
    if (!isBlank(result.refresh_token)) {
      this.refreshToken = result.refresh_token;
      this.cookie.chatglm_refresh_token = result.refresh_token;
    }
    if (!isBlank(result.user_id)) this.userId = result.user_id;
    this.cookie.chatglm_token = this.accessToken;
    this.cookie.chatglm_user_id = this.userId;
    const payload = decodeJwtPayload(this.accessToken);
    if (payload?.device_id) this.deviceId = payload.device_id;
    return this;
  }

  toJSON() {
    return {
      refreshToken: this.refreshToken,
      accessToken: this.accessToken,
      userId: this.userId,
      deviceId: this.deviceId,
      cookie: this.cookie,
      updatedAt: new Date().toISOString(),
    };
  }

  static fromJSON(obj = {}) {
    return new Credentials(obj);
  }

  /** 从已登录浏览器控制台可拿到的 document.cookie 字符串构造 */
  static fromCookieString(cookieString, extra = {}) {
    const jar = parseCookieString(cookieString);
    const c = new Credentials({
      refreshToken: jar.chatglm_refresh_token,
      accessToken: jar.chatglm_token,
      userId: jar.chatglm_user_id,
      cookie: jar,
      ...extra,
    });
    if (!c.hasRefreshToken && !c.hasAccessToken) {
      throw new CredentialError(
        'Cookie 中没有 chatglm_refresh_token 或 chatglm_token，请确认已登录 chatglm.cn 且复制了完整 document.cookie'
      );
    }
    return c;
  }

  /** 直接从 refresh_token 字符串构造 */
  static fromRefreshToken(token, extra = {}) {
    if (isBlank(token)) throw new CredentialError('refresh_token 不能为空');
    return new Credentials({ refreshToken: String(token).trim(), ...extra });
  }
}

/**
 * 凭证仓库：负责从多种来源获取凭证，并原子化落盘。
 */
export class CredentialStore {
  constructor({ storageDir = process.cwd(), filePath } = {}) {
    this.storageDir = storageDir;
    this.filePath = filePath || path.join(storageDir, CREDENTIAL_FILE);
    this._creds = null;
  }

  /** 当前内存中的凭证 */
  get credentials() {
    return this._creds;
  }

  /** 设置当前凭证 */
  set(credentials) {
    if (!(credentials instanceof Credentials)) credentials = new Credentials(credentials);
    this._creds = credentials;
    return this;
  }

  /** 要求当前有凭证，否则抛错 */
  require() {
    if (!this._creds) throw new CredentialError('尚未设置登录凭证，请先调用 useCookieString / useRefreshToken / load');
    return this._creds;
  }

  useCookieString(cookieString, extra) {
    return this.set(Credentials.fromCookieString(cookieString, extra));
  }

  useRefreshToken(token, extra) {
    return this.set(Credentials.fromRefreshToken(token, extra));
  }

  /** 从磁盘加载（原子写保证文件要么完整要么不存在） */
  async load() {
    try {
      const text = await readFile(this.filePath, 'utf8');
      const obj = JSON.parse(text);
      this._creds = Credentials.fromJSON(obj);
      return this._creds;
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw new CredentialError(`读取凭证文件失败: ${err.message}`, { cause: err });
    }
  }

  /** 原子化保存当前凭证（临时文件 + rename，避免中断写坏） */
  async save() {
    const creds = this.require();
    // 目录可能不存在（新容器 / 首次运行 / 新挂载卷），先确保存在
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(`${this.filePath}.tmp`, JSON.stringify(creds.toJSON(), null, 2), 'utf8');
    await rename(`${this.filePath}.tmp`, this.filePath);
    return this.filePath;
  }

  /** 便捷：把一段 refresh 响应的 result 应用并落盘 */
  async applyRefreshResultAndSave(result) {
    const creds = this.require();
    creds.applyRefreshResult(result);
    await this.save();
    return creds;
  }
}

/**
 * 获取凭证的辅助方法集合（怎么"拿到我的登录凭证"）。
 */
export const CredentialSources = {
  /**
   * 返回一段可在已登录 chatglm.cn 页面控制台执行的 JS，用来复制 refresh_token。
   * js-cookie 写的 cookie 非 HttpOnly，页面本身可读，所以这条只读当前页面 cookie。
   */
  browserConsoleSnippet() {
    return `copy((document.cookie.match(/chatglm_refresh_token=([^;]+)/)||[])[1] || localStorage.getItem('chatglm_refresh_token'))`;
  },

  /**
   * 通过本地 CDP Proxy（web-access skill，http://127.0.0.1:3456）自动读取已登录标签页的 document.cookie。
   * 仅当本机已开启该代理且有 chatglm.cn 标签页时可用；否则抛错并提示手动方式。
   * @param {object} opts
   * @param {string} opts.proxyUrl CDP Proxy 基址，默认 http://127.0.0.1:3456
   */
  async fromLocalBrowser({ proxyUrl = 'http://127.0.0.1:3456' } = {}) {
    let targets;
    try {
      const res = await fetch(`${proxyUrl}/targets`, { signal: AbortSignal.timeout(3000) });
      targets = await res.json();
    } catch (err) {
      throw new CredentialError(
        `无法连接本地浏览器代理 ${proxyUrl}。请改用手动方式：在已登录的 chatglm.cn 页面控制台执行 ${CredentialSources.browserConsoleSnippet()}`,
        { cause: err }
      );
    }
    const target = (Array.isArray(targets) ? targets : []).find(
      (t) => typeof t?.url === 'string' && t.url.includes('chatglm.cn')
    );
    if (!target) {
      throw new CredentialError('本地浏览器没有打开的 chatglm.cn 标签页，请先登录并打开一个标签页');
    }
    const expr = `JSON.stringify({cookie: document.cookie, ls: localStorage.getItem('chatglm_refresh_token') || ''})`;
    const res = await fetch(`${proxyUrl}/eval?target=${encodeURIComponent(target.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: expr,
      signal: AbortSignal.timeout(8000),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { cookie: text.trim(), ls: '' };
    }
    const cookie = typeof data === 'string' ? data : data.cookie || '';
    const ls = typeof data === 'string' ? '' : data.ls || '';
    const creds = Credentials.fromCookieString(cookie || `chatglm_refresh_token=${ls}`);
    return creds;
  },

  /** 由调用方提供异步函数自己返回凭证，最大灵活度 */
  fromProvider(provider) {
    if (typeof provider !== 'function') throw new CredentialError('provider 必须是函数');
    return provider();
  },
};
