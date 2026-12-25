/**
 * 通用 OpenAI 兼容客户端 —— 主对话限流时的备用通道。
 *
 * 兼容任何"OpenAI 格式 chat/completions"的服务商，实测核准的：
 * - Z.AI 开放平台：base https://api.z.ai/api/paas/v4，模型 glm-4.7-flash（免费）
 * - AMD GPU Cloud：base https://developer.amd.com.cn/radeon/api/v1，模型 Hy4-flash
 * - DeepSeek：base https://api.deepseek.com，模型 deepseek-chat / deepseek-reasoner，
 *   key 在 platform.deepseek.com 申请（充值制，很便宜）
 * - 豆包（火山方舟）：base https://ark.cn-beijing.volces.com/api/v3，
 *   "模型"填控制台创建的推理接入点 ep-xxxx（有免费额度）
 *
 * 鉴权就是裸 Bearer，没有花活。多模型接力：某个模型 429/超时就换下一个。
 * 401 鉴权失败自动熔断 10 分钟（Key 坏了换模型也没用）。
 */
export class OpenAICompatClient {
  constructor({
    apiKey = '',
    base = '',
    models = ['deepseek-chat'],
    fetchImpl,
    log = () => {},
    timeout = 20000,
  } = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.base = String(base || '').replace(/\/$/, '');
    this.models = (Array.isArray(models) ? models : [models])
      .map((m) => String(m).trim()).filter(Boolean);
    this._fetch = fetchImpl || fetch;
    this.log = log;
    this.timeout = timeout;
    this.disabledUntil = 0;
    this.lastError = '';
    this.lastModelUsed = '';
  }

  get available() {
    return Boolean(this.apiKey && this.base) && Date.now() >= this.disabledUntil;
  }

  /** 401 等硬故障熔断一段时间，别每条消息都去撞墙 */
  disableFor(ms, reason) {
    this.disabledUntil = Date.now() + ms;
    this.lastError = reason;
    this.log(`备用通道熔断 ${Math.round(ms / 1000)}s：${reason}`);
  }

  /**
   * 调 chat/completions，返回 assistant 文本。
   * 多模型接力：按 models 顺序尝试，429/网络错误换下一个；鉴权失败直接抛（触发熔断）。
   */
  async chat(messages, { model, maxTokens, thinking } = {}) {
    if (!this.apiKey || !this.base) throw new Error('备用通道未配置（XCAI_FALLBACK_KEY / XCAI_FALLBACK_BASE）');
    if (Date.now() < this.disabledUntil) {
      throw new Error(`备用通道熔断中（${this.lastError || '先前出错'}）`);
    }
    const candidates = model ? [model] : this.models;
    let lastErr = null;
    for (const m of candidates) {
      try {
        return await this._chatOne(m, messages, { maxTokens, thinking });
      } catch (e) {
        lastErr = e;
        const msg = String(e.message || e);
        if (/鉴权失败|熔断/.test(msg)) throw e;
        if (candidates.length > 1) {
          this.log(`模型 ${m} 不可用（${msg.slice(0, 60)}），换下一个`);
        }
      }
    }
    throw lastErr || new Error('备用通道全部候选模型都失败了');
  }

  async _chatOne(m, messages, { maxTokens, thinking } = {}, retried = false) {
    const body = { model: m, messages, stream: false };
    if (maxTokens) body.max_tokens = maxTokens;
    // GLM-4.7 系列与 Hy4-flash 默认都会思考：本方法非流式、只取正文 content，不消费 reasoning。
    // 默认关闭思考直接拿正文（降级要快）；主模型后端会按思考档位显式传 thinking 覆盖。
    let think = thinking;
    if (think === undefined && /^(?:glm-4\.7|hy4)/i.test(m)) think = { type: 'disabled' };
    if (typeof think === 'string') think = { type: think };
    if (think) body.thinking = think;

    let res;
    try {
      res = await this._fetch(`${this.base}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (e) {
      throw new Error(`网络错误: ${e.message}`);
    }

    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 200);
      try {
        const j = JSON.parse(text);
        detail = j.error?.message || j.message || (Array.isArray(j.error?.issues) ? j.error.issues[0]?.message : '') || detail;
      } catch { /* 原样 */ }
      if (res.status === 401 || res.status === 403) {
        this.disableFor(10 * 60 * 1000, `Key 无效/无权限 HTTP ${res.status}`);
        throw new Error(`鉴权失败 HTTP ${res.status}: ${detail}`);
      }
      throw new Error(`HTTP ${res.status}: ${detail}`);
    }

    let data;
    try { data = JSON.parse(text); } catch { throw new Error(`返回非 JSON: ${text.slice(0, 120)}`); }
    let content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new Error(`返回结构异常: ${JSON.stringify(data).slice(0, 160)}`);
    }
    // deepseek-reasoner 等推理模型会输出 <think>…</think> 思考块——剥掉只留正文
    content = content.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim();
    // 思考占满输出预算导致正文为空：关闭思考再试一次（只重试一次）
    const reasoning = data?.choices?.[0]?.message?.reasoning || data?.choices?.[0]?.message?.reasoning_content || '';
    if (!content && reasoning && !retried && body.thinking?.type !== 'disabled' && /^(?:glm-4\.7|hy4)/i.test(m)) {
      this.log(`模型 ${m} 思考占满输出导致正文为空，关闭思考重试一次`);
      return this._chatOne(m, messages, { maxTokens, thinking: { type: 'disabled' } }, true);
    }
    if (!content) throw new Error(`回复为空（${m}）`);
    this.lastModelUsed = m;
    return content;
  }
}
