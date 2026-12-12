import { ENDPOINTS, ASSISTANT_MAIN, DEFAULT_MODEL, THINKING_LEVELS } from './constants.js';
import { CredentialStore, Credentials } from './credentials.js';
import { HttpClient } from './http.js';
import { SessionStore } from './store.js';
import { Conversation } from './conversation.js';
import { ValidationError } from './errors.js';
import { isBlank, parseCookieString } from './utils.js';

/**
 * chatglm.cn JS 客户端 —— 主入口。
 *
 * 典型用法：
 *   const client = new ChatGLMClient({ refreshToken: process.env.CHATGLM_REFRESH_TOKEN });
 *   const conv = client.createConversation({ thinking: 'deep' });   // GLM-5.4
 *   const reply = await conv.send('你好');
 *   console.log(reply.text);
 *   console.log(client.listLocalConversations());  // 本库建立的会话记录
 */
export class ChatGLMClient {
  constructor(options = {}) {
    const {
      refreshToken,
      cookieString,
      credentials,
      storageDir = process.cwd(),
      assistantId = ASSISTANT_MAIN,
      model = DEFAULT_MODEL,
      thinking = 'deep',
      signSecret,
      baseUrl,
      fetchImpl,
      sessionStore,
      credentialStore,
      autoSave = true,
    } = options;

    this.assistantId = assistantId;
    this.defaultModel = model;
    this.defaultThinking = thinking;
    this.autoSave = autoSave;
    this.storageDir = storageDir;

    this.credentialStore =
      credentialStore ||
      new CredentialStore({ storageDir });
    if (credentials instanceof Credentials) this.credentialStore.set(credentials);
    else if (refreshToken) this.credentialStore.useRefreshToken(refreshToken);
    else if (cookieString) this.credentialStore.useCookieString(cookieString);

    // 记下"用户传入的原始凭据"，供缓存失效时回退（见 _refreshAccessToken）
    this.fallbackRefreshToken = refreshToken || '';
    if (!this.fallbackRefreshToken && cookieString) {
      try {
        this.fallbackRefreshToken = parseCookieString(cookieString).chatglm_refresh_token || '';
      } catch {
        // cookie 解析失败就当作没有回退值
      }
    }

    this.http = new HttpClient({
      credentials: {
        // HttpClient 用 .require() 拿凭证；这里做一层代理确保拿到 store 中最新的引用
        require: () => this.credentialStore.require(),
      },
      signSecret,
      baseUrl,
      fetchImpl,
    });
    this.http.onRefresh = async () => {
      const result = await this._refreshAccessToken();
      if (this.autoSave) await this.credentialStore.save();
      return result;
    };

    this.store = sessionStore || new SessionStore({ storageDir });
  }

  // ---------------------------------------------------------------- 凭证

  /**
   * 初始化：优先用磁盘缓存的凭证，没有则用构造时传入的。
   * 首次登录后 access_token 为空，会在第一次请求时自动 refresh。
   */
  async init({ preferCache = true } = {}) {
    if (preferCache) {
      const cached = await this.credentialStore.load();
      if (cached?.hasRefreshToken) return { source: 'cache', credentials: cached };
    }
    const creds = this.credentialStore.require();
    return { source: 'provided', credentials: creds };
  }

  /**
   * 强制刷新 access_token（用 refresh_token 换取，处理轮换）。
   *
   * 注意：chatglm 刷新时会**轮换 refresh_token**，旧的可能随后失效。
   * 所以这里做了两层保护：
   *  1) 正常路径刷新成功后落盘（autoSave），下次启动直接复用新的；
   *  2) 如果磁盘缓存里的 refresh_token 已被判失效（40102/40103），
   *     自动回退到用户传入的那一份（.env / 环境变量）再试一次。
   */
  async _refreshAccessToken({ allowFallback = true } = {}) {
    try {
      return await this._doRefresh();
    } catch (e) {
      const unauthorized = /40102|40103|401|unauthorized/i.test(String(e?.message || ''));
      if (!unauthorized || !allowFallback) throw e;
      const current = this.credentialStore.require().refreshToken;
      const fb = this.fallbackRefreshToken;
      if (!fb || fb === current) {
        throw new Error(
          `${e.message}｜refresh_token 已失效（chatglm 每次刷新都会轮换，旧的会作废）。`
          + '请重新登录 chatglm.cn 取一个新的 refresh_token 写入 .env：'
          + '保留 XCAI_PERSIST_CREDENTIALS=true（默认）后，轮换出的新凭证会存进 .state/credentials.json，之后就不用再手动换了。'
        );
      }
      console.warn('[chatglm] 缓存里的凭证已失效，回退到 .env 里的 refresh_token 重试一次');
      this.credentialStore.useRefreshToken(fb);
      return await this._refreshAccessToken({ allowFallback: false });
    }
  }

  /** 真正发 refresh 请求 */
  async _doRefresh() {
    const creds = this.credentialStore.require();
    if (!creds.hasRefreshToken) {
      throw new ValidationError('缺少 refresh_token，无法刷新登录凭证');
    }
    // refresh 请求用 refresh_token 作为 Authorization，body 为 {}
    const headers = this.http._buildHeaders({ body: {}, auth: 'refresh' });
    const url = `${this.http.baseUrl}${ENDPOINTS.refresh}`;
    const res = await this.http._fetch(url, {
      method: 'POST',
      headers,
      body: '{}',
    });
    const text = await res.text();
    let env;
    try {
      env = JSON.parse(text);
    } catch {
      throw new Error(`刷新凭证响应非 JSON: ${text.slice(0, 200)}`);
    }
    if (env?.status !== 0) {
      const code = env?.status;
      const hint = code === 40012
        ? '（签名校验失败：X-Timestamp 需带前端校验位。库已修复；若仍出现请运行 node tools/diagnose-glm.mjs 自查）'
        : code === 40103 || code === 401
        ? '（token 无效或已过期，请重新从 chatglm.cn 获取 refresh_token）'
        : '';
      throw new Error(`刷新凭证失败: ${env?.message || text.slice(0, 200)} (status=${code})${hint}`);
    }
    this.credentialStore.require().applyRefreshResult(env.result);
    if (this.autoSave) await this.credentialStore.save();
    return env.result;
  }

  /** 确认登录态，返回用户信息；未登录会抛 AuthError */
  async whoami() {
    return this.http.request('GET', ENDPOINTS.userInfo, { retryOnAuth: false });
  }

  /**
   * 上传图片，供对话里引用（GLM 是多模态的，但只能吃「先上传得到的 file_id」，
   * 直接给 image_url 会被服务端静默忽略）。
   *
   * 实抓网页端：POST /chatglm/productivity-api/file/chat_upload，multipart 里一个 file 字段，
   * 返回 { file_id, file_url, file_size, file_name, file_type }。
   *
   * @param {Buffer|Uint8Array|ArrayBuffer} data
   * @param {string} filename
   * @returns {Promise<{file_id:string,file_url:string,file_size:number,file_name:string,file_type:string}>}
   */
  async uploadFile(data, filename = 'image.png') {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    const form = new FormData();
    form.append('file', new Blob([bytes]), filename);
    form.append('from', 'claw');
    form.append('assistant_id', this.assistantId);

    const headers = this.http._buildHeaders({ body: undefined });
    delete headers['Content-Type']; // 让 fetch 自己带 multipart boundary

    const res = await this.http._fetch(`${this.http.baseUrl}${ENDPOINTS.chatUpload}`, {
      method: 'POST',
      headers,
      body: form,
    });
    const text = await res.text();
    let env;
    try {
      env = JSON.parse(text);
    } catch {
      throw new Error(`上传文件响应非 JSON: ${text.slice(0, 200)}`);
    }
    if (env?.status !== 0) {
      throw new Error(`上传文件失败: ${env?.message || text.slice(0, 200)} (status=${env?.status})`);
    }
    return env.result;
  }

  /** 取服务端可用模型列表（含每个模型支持的思考强度） */
  async availableModels() {
    const result = await this.http.request('GET', ENDPOINTS.availableModels);
    return {
      default: result?.default || {},
      models: Array.isArray(result?.models) ? result.models : [],
    };
  }

  /**
   * 列出账号下所有会话（服务端）。
   * 注意：包含非本库创建的会话；要看"本库建立的会话"请用 listLocalConversations()。
   */
  async listRemoteConversations({ page = 1, pageSize = 20, maxPages = 5 } = {}) {
    const all = [];
    let current = page;
    for (let i = 0; i < maxPages; i++) {
      const result = await this.http.request('POST', ENDPOINTS.recentList, {
        body: { page: current, page_size: pageSize },
      });
      const list = Array.isArray(result?.conversation_list) ? result.conversation_list : [];
      all.push(...list);
      if (!result?.has_more) break;
      current += 1;
    }
    return all;
  }

  // ---------------------------------------------------------------- 会话

  /**
   * 创建一个"对话模式"会话（使用默认 GLM-5.4 + 可选思考强度）。
   * 根据协议，chatglm.cn 没有独立的创建端点：真正的创建发生在首次 send()，
   * 首帧回传真实 conversation_id。所以这里返回的是"待创建"会话对象。
   *
   * @param {object} options
   * @param {string} options.model 默认 glm-5.4
   * @param {'fast'|'deep'|'max'} options.thinking 思考强度
   */
  createConversation(options = {}) {
    const thinking = options.thinking || this.defaultThinking;
    if (!THINKING_LEVELS[thinking]) {
      throw new ValidationError(`未知思考强度 "${thinking}"`);
    }
    return new Conversation(this, {
      conversationId: options.conversationId || '',
      assistantId: options.assistantId || this.assistantId,
      model: options.model || this.defaultModel,
      thinking,
    });
  }

  /** 恢复一个已有会话（用本地记录里的 conversation_id + assistant_id） */
  resumeConversation(conversationId, options = {}) {
    if (isBlank(conversationId)) throw new ValidationError('conversation_id 不能为空');
    return new Conversation(this, {
      conversationId,
      assistantId: options.assistantId || this.assistantId,
      model: options.model || this.defaultModel,
      thinking: options.thinking || this.defaultThinking,
    });
  }

  /** 内部：把会话状态写入本地记录 */
  async _recordConversation(conv, extra = {}) {
    if (!this.autoSave || !conv.id) return;
    return this.store.upsert({
      conversationId: conv.id,
      assistantId: conv.assistantId,
      model: conv.model,
      thinking: conv.thinking,
      title: conv.title || extra.lastText || '',
      messageCount: conv.messageCount,
      ...extra,
    });
  }

  /** 列出"通过本库建立"的会话记录 */
  async listLocalConversations(options) {
    return this.store.list(options);
  }

  /** 删除服务端会话（单删也走 bulk_delete）并同步删除本地记录 */
  async deleteConversation(conversationId, { assistantId = this.assistantId, removeLocal = true } = {}) {
    if (isBlank(conversationId)) throw new ValidationError('conversation_id 不能为空');
    await this.http.request('POST', ENDPOINTS.deleteConversations, {
      body: { conversation_ids: [conversationId], assistant_id: assistantId },
    });
    if (removeLocal) await this.store.remove(conversationId);
    return true;
  }

  /** 同步：把服务端 recent_list 的会话元数据合并进本地记录（用于恢复标题等） */
  async syncRemoteMetadata({ maxPages = 5 } = {}) {
    const remote = await this.listRemoteConversations({ maxPages });
    let synced = 0;
    for (const item of remote) {
      if (!item?.conversation_id) continue;
      const local = await this.store.get(item.conversation_id);
      if (!local) continue; // 只同步本库记录的会话
      await this.store.upsert({
        conversationId: item.conversation_id,
        assistantId: item.assistant_id,
        title: item.title || local.title,
        remoteUpdateTime: item.update_time,
      });
      synced += 1;
    }
    return synced;
  }
}

export { Credentials, CredentialStore, Conversation };
