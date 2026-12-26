/**
 * GitHub 私密 Gist 状态同步（替代本机控制台 HTTP 同步，不需要公网暴露本机）。
 *
 * 原理：state.json 作为私密 Gist 里的一个文件；本机与 Render 都配：
 *   XCAI_STATE_GH_TOKEN=github_pat_xxx   （只需 Gist 读写权限；经典 token 勾 gist）
 *   XCAI_STATE_GH_GIST=<gist id>         （不填则首次推送自动创建并把 id 打到日志/落盘）
 *   XCAI_STATE_GH_FILE=xcai-state.json   （可选）
 *
 * 为什么用 Gist 而不是仓库文件：
 *  - 不污染代码仓库；
 *  - 不会触发 Render 的 GitHub 自动部署（往 main 提交 state 会导致反复重部署重启）；
 *  - 私有 Gist 只有带 token 能读。
 *
 * 同步语义：先 pull 远端 → mergeStates（welcomed 并集 / lastIds 取大 / 会话挑有 GLM id 或更新的）→
 * 需要时 push 合并结果。两个实例都按同一规则合并，最终收敛；同一时间仍建议只让一个实例收消息。
 */
const DEFAULT_API = 'https://api.github.com';
const RATE_LIMIT_RE = /rate limit|too many requests/i;

/** fetch 抛 TypeError: fetch failed 时真正的原因藏在 e.cause（ECONNRESET/ETIMEDOUT/ENOTFOUND/TLS…） */
function networkErrorText(e) {
  const cause = e?.cause;
  const bits = [];
  if (cause?.code) bits.push(String(cause.code));
  if (cause?.message && cause.message !== e?.message) bits.push(String(cause.message));
  if (e?.name && e.name !== 'Error' && e.name !== 'TypeError') bits.push(e.name);
  const suffix = bits.length ? `（${[...new Set(bits)].join(' / ')}）` : '';
  return `GitHub 同步网络错误: ${e?.message || String(e)}${suffix}`;
}

/** 识别 GitHub 限流（403 + x-ratelimit-remaining:0 / 429 / 文案），区分于网络错误与权限错误 */
function rateLimitError(res, text, data) {
  const h = res.headers;
  const remaining = h && typeof h.get === 'function' ? h.get('x-ratelimit-remaining') : null;
  const reset = Number(h && typeof h.get === 'function' ? h.get('x-ratelimit-reset') : 0) || 0;
  const retryAfter = Number(h && typeof h.get === 'function' ? h.get('retry-after') : 0) || 0;
  const detail = String(data?.message || text || '');
  const limited = res.status === 429 || remaining === '0' || RATE_LIMIT_RE.test(detail);
  if (!limited || (res.status !== 403 && res.status !== 429)) return null;
  let when = '';
  if (reset > 0) when = new Date(reset * 1000).toLocaleString('zh-CN', { hour12: false });
  else if (retryAfter > 0) when = `约 ${retryAfter}s 后`;
  return new Error(`GitHub 接口限流 HTTP ${res.status}${when ? `（恢复时间 ${when}）` : ''}: ${(detail || 'rate limit').slice(0, 160)}`);
}

export class GitHubGistStore {
  constructor({
    token = '',
    gistId = '',
    fileName = 'xcai-state.json',
    apiBase = DEFAULT_API,
    fetchImpl,
    timeout = 12000,
    retries = 1,
    retryDelayMs = 600,
    sleep,
    log = () => {},
    onGistId = () => {},
  } = {}) {
    this.token = String(token || '').trim();
    this.gistId = String(gistId || '').trim();
    this.fileName = String(fileName || 'xcai-state.json');
    this.apiBase = String(apiBase || DEFAULT_API).replace(/\/$/, '');
    this._fetch = fetchImpl || globalThis.fetch;
    this.timeout = timeout;
    this.retries = Math.max(0, Number(retries) || 0);
    this.retryDelayMs = Math.max(0, Number(retryDelayMs) || 0);
    this._sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = log;
    this.onGistId = onGistId;
  }

  _headers() {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'xcai-bot-js/1.0',
      'X-GitHub-Api-Version': '2022-11-28',
    };
  }

  async _request(method, pathname, body) {
    const maxAttempts = 1 + this.retries;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (attempt > 1) {
        // 仅对网络错误/5xx 退避重试一次（默认共 2 次尝试），别把偶发断连直接报给用户
        await this._sleep(this.retryDelayMs * (2 ** (attempt - 2)));
        this.log(`GitHub 请求失败，第 ${attempt - 1} 次重试 ${method} ${pathname}…`);
      }
      let res;
      try {
        res = await this._fetch(`${this.apiBase}${pathname}`, {
          method,
          headers: this._headers(),
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeout),
        });
      } catch (e) {
        lastErr = new Error(networkErrorText(e));
        if (attempt < maxAttempts) continue;
        throw lastErr;
      }
      let text;
      try {
        text = await res.text();
      } catch (e) {
        lastErr = new Error(networkErrorText(e));
        if (attempt < maxAttempts) continue;
        throw lastErr;
      }
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
      const rl = rateLimitError(res, text, data);
      if (rl) throw rl; // 限流重试也白搭，直接报出恢复时间
      if ((res.status >= 500 || res.status === 429) && attempt < maxAttempts) continue;
      return { res, text, data };
    }
    throw lastErr || new Error('GitHub 请求失败');
  }

  static _errDetail(res, text, data) {
    return String(data?.message || text || '').slice(0, 160) || `HTTP ${res.status}`;
  }

  /** 拉取远端 state；未配置 gist id / gist 不存在 / 文件不存在 → null */
  async pull() {
    if (!this.token) throw new Error('未配置 XCAI_STATE_GH_TOKEN');
    if (!this.gistId) return null;
    const { res, text, data } = await this._request('GET', `/gists/${encodeURIComponent(this.gistId)}`);
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) {
      throw new Error(`GitHub 鉴权失败 HTTP ${res.status}（检查 token 是否带 gist 权限）: ${GitHubGistStore._errDetail(res, text, data)}`);
    }
    if (!res.ok) throw new Error(`GitHub 拉取失败 HTTP ${res.status}: ${GitHubGistStore._errDetail(res, text, data)}`);
    const file = data?.files?.[this.fileName];
    if (!file) return null;
    let content = file.content;
    // 大文件 GitHub 会截断（truncated=true），按 raw_url 再取一次原文
    if (file.truncated && file.raw_url) {
      let rawRes;
      try {
        rawRes = await this._fetch(file.raw_url, {
          headers: { Authorization: `Bearer ${this.token}`, 'User-Agent': 'xcai-bot-js/1.0' },
          signal: AbortSignal.timeout(this.timeout),
        });
      } catch (e) { throw new Error(`GitHub 拉取 raw 内容失败: ${e.message}`); }
      if (!rawRes.ok) throw new Error(`GitHub 拉取 raw 内容失败 HTTP ${rawRes.status}`);
      content = await rawRes.text();
    }
    if (!content || !content.trim()) return null;
    try {
      const parsed = JSON.parse(content);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) {
      throw new Error(`GitHub 上的 state 不是合法 JSON: ${e.message}`);
    }
  }

  /** 推送 state：有 gist id 就 PATCH；没有（或已被删）就创建私密 Gist 并回传 id */
  async push(state) {
    if (!this.token) throw new Error('未配置 XCAI_STATE_GH_TOKEN');
    const content = JSON.stringify(state);
    const files = { [this.fileName]: { content } };
    if (this.gistId) {
      const { res, text, data } = await this._request('PATCH', `/gists/${encodeURIComponent(this.gistId)}`, {
        description: 'XCAI bot state (auto sync)',
        files,
      });
      if (res.ok) return { created: false, id: this.gistId };
      if (res.status !== 404) {
        if (res.status === 401 || res.status === 403) {
          throw new Error(`GitHub 鉴权失败 HTTP ${res.status}（检查 token 是否带 gist 权限）: ${GitHubGistStore._errDetail(res, text, data)}`);
        }
        throw new Error(`GitHub 推送失败 HTTP ${res.status}: ${GitHubGistStore._errDetail(res, text, data)}`);
      }
      // 404：原 Gist 被删了 → 重建
      this.log('远端 Gist 不存在，重新创建…');
    }
    const { res, text, data } = await this._request('POST', '/gists', {
      description: 'XCAI bot state (auto sync)',
      public: false,
      files,
    });
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? '（检查 token 是否带 gist 权限）' : '';
      throw new Error(`GitHub 创建 Gist 失败 HTTP ${res.status}${hint}: ${GitHubGistStore._errDetail(res, text, data)}`);
    }
    const id = data?.id;
    if (!id) throw new Error('GitHub 创建 Gist 未返回 id');
    this.gistId = id;
    await this.onGistId?.(id);
    return { created: true, id };
  }
}
