import { BASE_URL, ENDPOINTS, APP_HEADERS, SIGN_SECRET } from './constants.js';
import { ApiError, AuthError } from './errors.js';
import { hex16, signHeaders } from './utils.js';

/**
 * 带签名 + 自动刷新的 HTTP 客户端。
 *
 * - 每个请求都带 X-Sign / X-Nonce / X-Timestamp 三件套
 * - access token 过期（status 40103 或 HTTP 401）时自动 refresh 一次并重试
 * - 统一解析 { status, message, result, rid } 响应信封
 */
export class HttpClient {
  constructor({ credentials, signSecret = SIGN_SECRET, baseUrl = BASE_URL, fetchImpl } = {}) {
    this.credentials = credentials;
    this.signSecret = signSecret;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this._fetch = fetchImpl || globalThis.fetch;
    if (typeof this._fetch !== 'function') {
      throw new Error('当前运行环境没有 fetch，请通过 fetchImpl 注入（如 node-fetch）');
    }
    /** refresh 回调：由 Client 注入，返回新凭证 */
    this.onRefresh = null;
  }

  /** 构造请求头 */
  _buildHeaders({ body, auth = 'access', contentType = 'application/json;charset=UTF-8', extra = {} } = {}) {
    const creds = this.credentials.require();
    const token = auth === 'refresh' ? creds.refreshToken : creds.accessToken;
    const headers = {
      ...APP_HEADERS,
      ...signHeaders(this.signSecret),
      'X-Request-Id': hex16(),
      'X-Device-Id': creds.deviceId || '',
      'Content-Type': contentType,
      Cookie: creds.cookieHeader,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    };
    return headers;
  }

  /**
   * 发一个 JSON 请求，返回 result 字段。
   * @param {string} method
   * @param {string} path 以 / 开头的路径，或完整 URL
   * @param {object} options { body, auth, query, retryOnAuth, signal, extraHeaders }
   */
  /**
   * 发流式请求（SSE），返回原始 Response。
   */
  async stream(path, body, options = {}) {
    // 确保有 access token
    if (this.onRefresh && !this.credentials.require().hasAccessToken) {
      await this.onRefresh();
    }
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;
    let res = await this._fetch(url, {
      method: 'POST',
      headers: this._buildHeaders({
        body,
        extra: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json;charset=UTF-8',
        },
      }),
      body: JSON.stringify(body),
      signal: options.signal,
    });

    if ((res.status === 401 || res.status === 40103) && this.onRefresh && options.retryOnAuth !== false) {
      await this.onRefresh();
      res = await this._fetch(url, {
        method: 'POST',
        headers: this._buildHeaders({
          body,
          extra: { Accept: 'text/event-stream', 'Content-Type': 'application/json;charset=UTF-8' },
        }),
        body: JSON.stringify(body),
        signal: options.signal,
      });
    }
    // 非 2xx 不能当空流返回：以前 429/500 会被 SSE 解析器当"没有帧"，
    // 上层只看到"空回复"，触发莫名其妙的兜底话术。这里直接抛明确错误。
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let detail = text.slice(0, 300);
      let code = res.status;
      let rid = '';
      try {
        const j = JSON.parse(text);
        detail = j.message || j.detail || detail;
        code = j.status ?? code;
        rid = j.rid || '';
      } catch { /* 非 JSON 就用原文 */ }
      const hint = res.status === 429 || code === 10061
        ? '（chatglm 限流：请求过于频繁，稍后再试）'
        : res.status >= 500 ? '（chatglm 服务端错误）' : '';
      throw new ApiError(`CHATGLM ${res.status}/${code}: ${detail}${hint}${rid ? ` rid=${rid}` : ''}`, {
        status: res.status, code, rid,
      });
    }
    return res;
  }

  async request(method, path, options = {}) {
    const { body, auth = 'access', query, signal, extraHeaders = {} } = options;
    let retryOnAuth = options.retryOnAuth !== false;

    // 首次只有 refresh_token、还没有 access_token 时，先主动换一次 token
    if (auth === 'access' && this.onRefresh && !this.credentials.require().hasAccessToken) {
      await this.onRefresh();
    }

    let url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;
    if (query && Object.keys(query).length) {
      const qs = new URLSearchParams(
        Object.entries(query).filter(([, v]) => v !== undefined && v !== null)
      ).toString();
      url += (url.includes('?') ? '&' : '?') + qs;
    }

    const doFetch = async () => {
      const res = await this._fetch(url, {
        method,
        headers: this._buildHeaders({ body, auth, extra: extraHeaders }),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
      return res;
    };

    let res;
    try {
      res = await doFetch();
    } catch (err) {
      throw new ApiError(`网络请求失败: ${err.message}`, { cause: err });
    }

    const text = await res.text();
    let env;
    try {
      env = JSON.parse(text);
    } catch {
      if (!res.ok) throw new ApiError(`HTTP ${res.status}: ${text.slice(0, 300)}`, { status: res.status, response: text });
      throw new ApiError(`响应不是合法 JSON: ${text.slice(0, 300)}`, { response: text });
    }

    const needsLogin =
      res.status === 401 ||
      env?.status === 40103 ||
      /user needs login|authentication/i.test(String(env?.message || ''));

    if (needsLogin && retryOnAuth && auth === 'access' && this.onRefresh) {
      await this.onRefresh();
      retryOnAuth = false; // 只重试一次，避免死循环
      return this.request(method, path, { ...options, retryOnAuth: false });
    }

    if (needsLogin) {
      throw new AuthError('登录凭证已失效，请重新获取 refresh_token', {
        code: env?.status,
        status: res.status,
        rid: env?.rid,
        response: text,
      });
    }

    if (env?.status !== undefined && env.status !== 0) {
      throw new ApiError(env.message || `接口返回业务错误 status=${env.status}`, {
        code: env.status,
        rid: env.rid,
        response: text,
      });
    }

    if (!res.ok) {
      throw new ApiError(`HTTP ${res.status}: ${text.slice(0, 300)}`, { status: res.status, response: text });
    }

    return env?.result;
  }

  /** 刷新 access token（用 refresh token 作 Authorization，body 为 {}） */
  async refreshAccessToken() {
    const result = await this.request('POST', ENDPOINTS.refresh, {
      body: {},
      auth: 'refresh',
      retryOnAuth: false,
    });
    if (!result?.access_token) throw new AuthError('refresh 响应缺少 access_token');
    await this.credentials.applyRefreshResultAndSave?.(result);
    if (!this.credentials.accessToken) this.credentials.applyRefreshResult(result);
    return result;
  }

}
