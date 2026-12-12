import { ENDPOINTS, DEFAULT_MODEL, THINKING_LEVELS } from './constants.js';
import { ValidationError, ApiError } from './errors.js';
import { consumeStream } from './sse.js';

/**
 * 一个对话会话。
 *
 * 不要直接 new，用 client.createConversation() 或 client.resumeConversation() 获取。
 * 首个 send() 发出后，服务端会在首帧回传真实 conversation_id，本对象会自动写入记录。
 */
export class Conversation {
  constructor(client, { conversationId = '', assistantId, model = DEFAULT_MODEL, thinking = 'deep' } = {}) {
    this.client = client;
    this.id = conversationId; // 空串表示新会话，首帧后填充
    this.assistantId = assistantId || client.assistantId;
    this.model = model;
    this.thinking = thinking;
    this.title = '';
    this.messageCount = 0;
    this._meta = {};
  }

  /** 是否已经在服务端创建 */
  get created() {
    return Boolean(this.id);
  }

  /**
   * 往会话里发一条消息并等待模型回复。
   *
   * @param {string} text 用户输入
   * @param {object} options
   * @param {'fast'|'deep'|'max'} options.thinking 覆盖本会话思考强度
   * @param {string} options.model 覆盖模型
   * @param {boolean} options.isNetworking 是否联网
   * @param {(delta:string)=>void} options.onText 正文增量回调
   * @param {(delta:string)=>void} options.onReasoning 思考过程增量回调
   * @param {AbortSignal} options.signal 取消信号
   * @returns {Promise<{text:string, reasoning:string, conversationId:string, historyId:string, parts:Array}>}
   */
  async send(text, options = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw new ValidationError('消息内容不能为空');
    }
    const thinking = options.thinking || this.thinking;
    const level = THINKING_LEVELS[thinking];
    if (!level) {
      throw new ValidationError(`未知思考强度 "${thinking}"，可选: ${Object.keys(THINKING_LEVELS).join(' / ')}`);
    }
    const model = options.model || this.model;
    this.thinking = thinking;
    this.model = model;

    // chatglm 的对话接口只有 user / assistant 两种角色（没有 system），
    // 人设与规则统一放在第一条用户消息里，后续轮次内联精简规则。
    // 可选：把历史轮次随请求一起发（万一服务端不再按 conversation_id 续接时的兜底）
    const history = Array.isArray(options.history) ? options.history : [];

    // 图片：必须是先 uploadFile 得到的 file_id（直接给 URL 服务端会静默忽略）。
    // 实抓网页端的结构：content: [{ type:'image', image:[{file_id,file_url,file_name,file_size,order,width,height}] }, {type:'text',...}]
    const images = Array.isArray(options.images) ? options.images.filter((i) => i?.file_id) : [];
    const currentContent = [];
    if (images.length) {
      currentContent.push({
        type: 'image',
        image: images.map((img, idx) => ({
          file_id: img.file_id,
          file_name: img.file_name || 'image.png',
          file_size: Number(img.file_size) || 0,
          file_url: img.file_url || '',
          image_url: img.file_url || '',
          url: img.file_url || '',
          order: Number.isFinite(img.order) ? img.order : idx,
          width: 0,
          height: 0,
        })),
      });
    }
    currentContent.push({ type: 'text', text });

    const messages = [
      ...history.map((h) => ({
        role: h.role === 'assistant' ? 'assistant' : 'user',
        content: [{ type: 'text', text: String(h.text ?? '') }],
      })),
      { role: 'user', content: currentContent },
    ];

    const body = {
      assistant_id: this.assistantId,
      conversation_id: this.id || '',
      project_id: '',
      chat_type: 'user_chat',
      meta_data: {
        cogview: { rm_label_watermark: false },
        is_test: false,
        input_question_type: 'xxxx',
        channel: '',
        draft_id: '',
        chat_mode: level.chatMode,
        reasoning_effort: level.effort,
        selected_model: model,
        is_networking: Boolean(options.isNetworking),
        quote_log_id: '',
        platform: 'pc',
      },
      messages,
    };

    const res = await this.client.http.stream(ENDPOINTS.stream, body, {
      signal: options.signal,
    });

    if (!res.body) throw new ApiError('响应没有 body（运行环境需要支持 ReadableStream）');

    const result = await consumeStream(res.body, {
      onText: options.onText,
      onReasoning: options.onReasoning,
      onFrame: options.onFrame, // 透传原始帧，便于排查流式聚合问题
    });

    // 流里明确报错（status:'error' / frame.error）也必须抛出来，
    // 否则调用方只拿到空 text，会误判为"模型不想说话"。
    if (result.error || result.status === 'error') {
      const detail = typeof result.error === 'string'
        ? result.error
        : (result.error?.message || result.error?.detail || JSON.stringify(result.error));
      throw new ApiError(`CHATGLM 流式响应错误: ${String(detail).slice(0, 300)}`, {
        conversationId: result.conversationId, status: result.status,
      });
    }

    // 首帧回传 conversation_id —— 新会话在这里真正创建
    if (result.conversationId && !this.id) {
      this.id = result.conversationId;
    }
    if (result.historyId) this._meta.lastHistoryId = result.historyId;
    this.messageCount += 1;

    await this.client._recordConversation(this, {
      lastModel: model,
      lastThinking: thinking,
      lastText: result.text.slice(0, 200),
      reasoningLength: result.reasoning.length,
    });

    return {
      text: result.text,
      reasoning: result.reasoning,
      conversationId: this.id,
      historyId: result.historyId,
      model,
      thinking,
      parts: result.parts,
    };
  }

  /** 停止当前会话最近的流式生成 */
  async stop() {
    if (!this.id || !this._meta.lastHistoryId) return false;
    await this.client.http.request('POST', ENDPOINTS.stopStream, {
      body: { history_id: this._meta.lastHistoryId },
    });
    return true;
  }

  /** 修改会话标题（服务端 + 本地记录） */
  async rename(title) {
    if (!this.id) throw new ValidationError('会话尚未创建，无法改名');
    if (typeof title !== 'string' || !title.trim()) throw new ValidationError('标题不能为空');
    await this.client.http.request('POST', ENDPOINTS.modifyTitle, {
      body: { conversation_id: this.id, title: title.trim() },
    });
    this.title = title.trim();
    await this.client._recordConversation(this, { title: this.title });
    return this.title;
  }

  /** 读取该会话的历史消息（一次请求返回全量升序） */
  async history() {
    if (!this.id) return [];
    const result = await this.client.http.request('GET', ENDPOINTS.messages, {
      query: { conversation_id: this.id, assistant_id: this.assistantId },
    });
    return Array.isArray(result?.messages) ? result.messages : [];
  }
}
