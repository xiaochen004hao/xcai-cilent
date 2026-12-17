import { randomUUID } from 'node:crypto';

const DEFAULT_BASE = 'https://yuanbao.tencent.com';
const DEFAULT_AGENT_ID = 'naQivTmsDa';
const DEFAULT_PROJECT_ID = '14203b7b22a140109814d4b1cdeb4552';
// DeepSeek 思考模式（用户明确只要思考模式，不要 Hy4、不要不思考的 deep_seek_v3）
const DEFAULT_CHAT_MODEL_ID = 'deep_seek';
const DEFAULT_MODEL = 'gpt_175B_0404';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';

/** 元宝 DeepSeek 思考模式的 chatModelExtInfo（思考由 agentModeModelSetting.modelId=deep_seek 控制） */
function chatModelExtInfo(modelId = DEFAULT_CHAT_MODEL_ID) {
  return JSON.stringify({
    modelId: 'deep_seek_v3',
    agentModeModelSetting: { modelId },
    supportFunctions: { internetSearch: 'closeKnowledgeSearch' },
    internetSearch: 'autoInternetSearch',
  });
}

/** 不该转发、由 fetch 自己生成的 hop-by-hop / 长度头 */
const STRIP_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'accept-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer',
]);

/**
 * 腾讯元宝（yuanbao.tencent.com）网页对话代理 —— DeepSeek 思考模式。
 *
 * 鉴权：登录 Cookie（hy_token / hy_user / hunyuan_token 等）+ 浏览器 qimei SDK 生成的
 * X-Uskey / X-Timestamp / X-Bus-Params-Md5 等设备签名头。这组签名与浏览器设备指纹
 * （_qimei_h38）绑定，因此最可靠的方式是用 `npm run yuanbao:login` 从已登录 Edge
 * 被动抓取一次浏览器真实发出的 /api/chat 请求头快照，之后原样复用（实测十几分钟内可复用）。
 * 一旦服务端返回 401/23000（登录过期）或风控码，提示重新在浏览器验证并重跑 login。
 *
 * 会话：每个群一个独立的 conversationId（自己生成的 id，跨轮复用）；项目每轮都会把
 * 设定 + 历史 + 本轮消息完整拼进 prompt，所以服务端上下文不是必需，群与群之间不串台。
 */
export class YuanbaoWebClient {
  constructor({
    cookie = '', headers = {}, agentId = DEFAULT_AGENT_ID, projectId = DEFAULT_PROJECT_ID,
    chatModelId = DEFAULT_CHAT_MODEL_ID, base = DEFAULT_BASE, timeout = 90000,
    fetchImpl, log = () => {},
  } = {}) {
    this.base = String(base || DEFAULT_BASE).replace(/\/+$/, '');
    this.agentId = String(agentId || DEFAULT_AGENT_ID);
    this.projectId = String(projectId || DEFAULT_PROJECT_ID);
    this.chatModelId = String(chatModelId || DEFAULT_CHAT_MODEL_ID);
    this.timeout = Number(timeout) || 90000;
    this.fetchImpl = fetchImpl || fetch;
    this.log = log;
    this.provider = 'yuanbao-web';
    this.setAuth({ cookie, headers });
  }

  setAuth({ cookie = '', headers = {} } = {}) {
    this.cookie = String(cookie || '').trim();
    this.headers = headers && typeof headers === 'object' ? { ...headers } : {};
    // 若导出的是完整 Cookie 请求头，也可从中提取
    if (!this.cookie && typeof this.headers.cookie === 'string') {
      this.cookie = this.headers.cookie.trim();
    }
  }

  /** 凭证是否齐全：Cookie + 签名头（X-Uskey） */
  get available() {
    return Boolean(this.cookie && (this.headers['X-Uskey'] || this.headers['x-uskey']));
  }

  get lastError() {
    return this._lastError || '';
  }

  _headers(extra = {}) {
    const out = {};
    for (const [k, v] of Object.entries(this.headers)) {
      if (STRIP_HEADERS.has(String(k).toLowerCase())) continue;
      if (v === undefined || v === null) continue;
      out[k] = String(v);
    }
    // 用本地导出的最新 Cookie 覆盖，去掉头里可能残留的旧 cookie
    for (const k of Object.keys(out)) {
      if (k.toLowerCase() === 'cookie') delete out[k];
    }
    out.cookie = this.cookie;
    out['Content-Type'] = 'text/plain;charset=UTF-8';
    out.Accept = 'text/event-stream';
    if (!out['User-Agent']) out['User-Agent'] = DEFAULT_UA;
    return { ...out, ...extra };
  }

  _body({ conversationId, prompt, images }) {
    const text = String(prompt ?? '');
    const multimedia = (Array.isArray(images) ? images : [])
      .filter((x) => x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
      .map((x) => ({ url: x.url, type: x.mime || 'image/jpeg' }));
    return {
      model: DEFAULT_MODEL,
      prompt: text,
      plugin: 'Adaptive',
      displayPrompt: text,
      displayPromptType: 1,
      agentId: this.agentId,
      isTemporary: false,
      projectId: this.projectId,
      chatModelId: this.chatModelId,
      supportFunctions: ['openAutoSearchSwitch', 'autoInternetSearch', 'closeKnowledgeSearch'],
      docOpenid: '',
      options: {
        imageIntention: { needIntentionModel: true, backendUpdateFlag: 2, intentionStatus: true },
      },
      multimedia,
      supportHint: 1,
      chatModelExtInfo: chatModelExtInfo(this.chatModelId),
      applicationIdList: [],
      version: 'v2',
      extReportParams: null,
      isAtomInput: false,
      conversationId,
      offsetOfHour: 8,
      offsetOfMinute: 0,
    };
  }

  /**
   * 发一条消息并等整段 SSE 结束。
   * @param {object} opts
   * @param {string} opts.conversationId 会话 id（元宝 chat_id，自己生成并跨轮复用）
   * @param {string} opts.prompt 用户消息（项目里已拼好设定+历史+本轮消息）
   * @param {Array<{url:string,mime?:string}>} [opts.images] 图片公网直链（需元宝可访问）
   * @returns {Promise<{text: string, conversationId: string}>}
   */
  async chat({ conversationId, prompt, images = [] } = {}) {
    if (!this.available) {
      throw new Error('元宝缺少凭证：运行 npm run yuanbao:login 从已登录浏览器导出 .state/yuanbao-session.json');
    }
    const cid = String(conversationId || '').trim() || randomUUID().replace(/-/g, '').slice(0, 20);
    const headers = this._headers();
    // X-AgentID / Referer 头里带的是导出时的会话 id，按本群会话替换，避免服务端判定会话不一致
    if (headers['X-AgentID']) headers['X-AgentID'] = `${this.agentId}/${cid}`;
    if (headers.Referer) {
      headers.Referer = `https://yuanbao.tencent.com/chat/${this.agentId}/${cid}?projectId=${this.projectId}`;
    }
    const url = `${this.base}/api/chat/${encodeURIComponent(cid)}`;
    const body = this._body({ conversationId: cid, prompt, images });
    let res;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (e) {
      this._lastError = e?.message || String(e);
      throw new Error(`元宝网络错误：${this._lastError}`);
    }
    const ct = String(res.headers?.get?.('content-type') || '');
    const raw = await res.text();
    if (!res.ok) {
      let msg = raw.slice(0, 200);
      let code = res.status;
      try {
        const j = JSON.parse(raw);
        code = j?.error?.code || code;
        msg = j?.error?.message || j?.msg || msg;
      } catch { /* ignore */ }
      this._lastError = `HTTP ${res.status} ${code} ${msg}`;
      const err = new Error(`元宝请求失败（${this._lastError}）：签名/登录态可能已失效，请在浏览器打开 yuanbao.tencent.com 过验证后重跑 npm run yuanbao:login`);
      err.status = res.status;
      err.code = code;
      throw err;
    }
    const parsed = parseYuanbaoSse(raw);
    if (parsed.errorCode === 23000 || /登录已过期/.test(parsed.error || '')) {
      this._lastError = '23000 登录已过期';
      const err = new Error('元宝登录已过期：请在浏览器打开 yuanbao.tencent.com 重新验证后重跑 npm run yuanbao:login');
      err.status = 401;
      err.code = 23000;
      throw err;
    }
    if (parsed.errorCode === 21007 || /回答拉取失败/.test(parsed.error || '')) {
      this._lastError = '21007 回答拉取失败';
      const err = new Error('元宝请求过快被风控（21007）：稍后重试；若持续请在浏览器过验证后重跑 npm run yuanbao:login');
      err.code = 21007;
      throw err;
    }
    if (!parsed.text) {
      const err = new Error(`元宝没有返回正文${parsed.error ? `：${parsed.error}` : ''}`);
      this._lastError = err.message;
      throw err;
    }
    this._lastError = '';
    return { text: parsed.text, conversationId: cid };
  }
}

/**
 * 解析 yuanbao.tencent.com /api/chat/{id} 的 SSE：
 * 正文是增量片段 `data: {"type":"text","msg":"..."}`（逐条累加 msg）；
 * 思考过程在其它 type（thinking / think / reasoning）里，属于内部推理，不能发群；
 * 另有 `event: speech_type` / `data: status` / `data: [plugin: ]` / `data: [MSGINDEX:...]` 等噪声行。
 */
export function parseYuanbaoSse(raw) {
  let text = '';
  let error = '';
  let errorCode = 0;
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let obj;
    try { obj = JSON.parse(payload); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    const type = String(obj.type || '');
    if (obj.error || type === 'error') {
      error = String(obj.msg || obj.error?.msg || obj.error?.message || '');
      errorCode = Number(obj.error?.code || obj.code) || 0;
      continue;
    }
    // 只取正文 type=text；思考/推理/卡片等一律忽略
    if (type === 'text' && typeof obj.msg === 'string') {
      text += obj.msg;
    }
  }
  return { text: text.trim(), error, errorCode };
}
