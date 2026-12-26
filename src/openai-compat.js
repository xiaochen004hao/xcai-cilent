/**
 * OpenAI 兼容客户端（AMD GPU Cloud 专用）。
 *
 * 接口：POST {base}/chat/completions，`Authorization: Bearer <key>`，非流式。
 * 约定（2026-12 实测锁定）：
 *  - 视觉：图片以 `image_url` data URL 内联在 user content 数组里，DeepSeek-V4.1-Flash 与 GLM-5.3-Flash 都支持。
 *  - 思考：按模型映射 reasoning_effort（见 providers.js `reasoningParamsForModel`），不再发送旧版平台的 thinking.type。
 *  - 错误：AMD 429 形如 `{"detail":{"error":{message,type,code}}}`，message 里常带 "retry in N seconds"。
 *  - 限流：走共享 ApiLimiter（主模型与自动降级模型共用同一个队列/暂停窗口）；429 暂停 + 退避重试 + 抖动。
 *  - 401/403 熔断 10 分钟（Key 坏了重试也没用）。
 */
import { AMD_DEFAULT_MODEL, AMD_DEFAULT_BASE, reasoningParamsForModel, normalizeThinkingLevel } from './providers.js';
import { parseRetryAfterMs } from './api-limiter.js';

/**
 * 把文本 + 图片（{buffer, mime}）组装成 OpenAI 视觉消息的 content 数组。
 * 图片以 data URL 内联在 image_url 里；vision=false 或无可用图片返回 null。
 */
export function buildImageContentParts(text, images, { vision = true } = {}) {
  const imgs = (Array.isArray(images) ? images : []).filter((x) => x && x.buffer && x.buffer.length);
  if (!vision || !imgs.length) return null;
  const content = [];
  let budget = 6 * 1024 * 1024; // data URL 总量上限，避免请求体过大
  for (const img of imgs) {
    const b64 = Buffer.from(img.buffer).toString('base64');
    if (b64.length > budget) continue;
    budget -= b64.length;
    const mime = String(img.mime || 'image/png').split(';')[0] || 'image/png';
    content.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } });
  }
  if (!content.length) return null;
  content.push({ type: 'text', text: String(text ?? '') });
  return content;
}

/**
 * 在整份 OpenAI 风格 messages 的最后一条 user 消息上挂图片（视觉模型用）。
 * 自动降级 / 切模型时用：只要目标模型支持视觉，图片会跟着一起带过去。
 */
export function attachImagesToMessages(messages, images, { vision = true } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const raw = Array.isArray(images) ? images : [];
  if (!list.length || !raw.length) return list;
  const last = list[list.length - 1];
  if (!last || last.role !== 'user') return list;
  if (Array.isArray(last.content)) return list; // 已经是多模态 content
  const text = String(last.content ?? '');
  const parts = buildImageContentParts(text.replace(/\[(图片|表情包): [^\]]+\]/g, '[$1]'), raw, { vision });
  if (!parts) {
    return [...list.slice(0, -1), {
      ...last,
      content: text + '\n\n（提示：本轮群友发了图片，但当前模型看不了图或图片没有成功附上，别假装看到了；可以诚实说看不了图或请对方文字描述。）',
    }];
  }
  return [...list.slice(0, -1), { ...last, content: parts }];
}

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'api', retryAfterMs = 0, detail = '', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.detail = detail;
  }
}

/** 从 AMD 错误响应体里抠出人能看懂的 detail（支持 {detail:{error:{message,type,code}}} 与 OpenAI 标准格式） */
export function extractApiErrorDetail(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    const d = j?.detail ?? j;
    if (typeof d === 'string') return d;
    const e = d?.error ?? d;
    if (typeof e === 'string') return e;
    if (e && typeof e === 'object') {
      const parts = [];
      if (e.message) parts.push(String(e.message));
      if (e.type) parts.push(String(e.type));
      if (e.code) parts.push(String(e.code));
      if (parts.length) return parts.join(' | ');
      if (Array.isArray(e.issues) && e.issues[0]?.message) return String(e.issues[0].message);
    }
    if (j?.message) return String(j.message);
    if (j?.error && typeof j.error === 'string') return j.error;
    if (e?.message) return String(e.message);
  } catch { /* 非 JSON，原样截断 */ }
  return raw.slice(0, 300);
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : '';
}

function defaultSleep(ms) {
  // 不能 unref：这是在请求链路里 await 的退避等待，定时器不保持事件循环会让等待永远悬空
  // （单测/脚本里会直接报 "Promise resolution is still pending"）
  return new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)); });
}

export class OpenAICompatClient {
  constructor({
    apiKey = '',
    base = AMD_DEFAULT_BASE,
    models = [AMD_DEFAULT_MODEL],
    fetchImpl,
    log = () => {},
    timeout = 120000,
    limiter = null,
    limiterKey = 'amd',
    maxRetries = 2,
    retryBaseMs = 600,
    maxRateLimitWaitMs = 5000,
    authCooldownMs = 10 * 60 * 1000,
    name = 'AMD GPU Cloud',
    sleep = defaultSleep,
    now = () => Date.now(),
  } = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.base = String(base || '').replace(/\/+$/, '');
    this.models = (Array.isArray(models) ? models : [models])
      .map((m) => String(m).trim()).filter(Boolean);
    this._fetch = fetchImpl || fetch;
    this.log = log;
    this.timeout = Number(timeout) || 120000;
    this.limiter = limiter || null;
    this.limiterKey = limiterKey;
    this.maxRetries = Math.max(0, Number(maxRetries) || 0);
    this.retryBaseMs = Math.max(0, Number(retryBaseMs) || 0);
    this.maxRateLimitWaitMs = Math.max(0, Number(maxRateLimitWaitMs) || 0);
    this.authCooldownMs = Math.max(0, Number(authCooldownMs) || 0);
    this.name = name;
    this._sleep = sleep;
    this._now = now;
    this.disabledUntil = 0;
    this.lastError = '';
    this.lastModelUsed = '';
    this.lastUsage = null;
    this.lastReasoningTokens = 0;
    this.lastLatencyMs = 0;
    this.lastStatus = 0;
    this.lastAttempts = 0;
  }

  get configured() {
    return Boolean(this.apiKey && this.base);
  }

  get available() {
    return this.configured && this._now() >= this.disabledUntil;
  }

  /** 401/403 等硬故障熔断一段时间，别每条消息都去撞墙 */
  disableFor(ms, reason) {
    this.disabledUntil = this._now() + Math.max(0, Number(ms) || 0);
    this.lastError = String(reason || '');
    this.log(`AMD 通道熔断 ${Math.round(ms / 1000)}s：${reason}`);
  }

  pauseRemainingMs() {
    return this.limiter?.pauseRemainingMs?.() || 0;
  }

  _schedule(fn) {
    return this.limiter ? this.limiter.run(fn) : Promise.resolve().then(fn);
  }

  /**
   * 调 chat/completions，返回 assistant 文本。
   * @param {Array} messages OpenAI 风格 messages
   * @param {{model?: string, maxTokens?: number, thinking?: string, reasoningEffort?: string, images?: Array}} opts
   *   images：可选图片数组（{buffer, mime}），自动挂到最后一条 user 消息（视觉模型）。
   */
  async chat(messages, { model, maxTokens, thinking, reasoningEffort, images, vision = true } = {}) {
    if (!this.configured) {
      throw new ApiError('AMD GPU Cloud 未配置：请设置 XCAI_AMD_API_KEY', { code: 'config' });
    }
    if (this._now() < this.disabledUntil) {
      throw new ApiError(`AMD 通道熔断中（${this.lastError || '先前出错'}）`, { code: 'circuit_open' });
    }
    const level = normalizeThinkingLevel(
      typeof thinking === 'string' ? thinking
        : thinking && typeof thinking === 'object' ? (thinking.type === 'disabled' ? 'fast' : 'deep') : '',
    ) || '';
    const outbound = Array.isArray(images) && images.length
      ? attachImagesToMessages(messages, images, { vision })
      : messages;
    const candidates = model ? [model] : this.models;
    let lastErr = null;
    for (const m of candidates) {
      const params = reasoningEffort
        ? { reasoning_effort: String(reasoningEffort) }
        : reasoningParamsForModel(m, level || 'fast');
      try {
        return await this._chatWithRetry(m, outbound, { maxTokens, params });
      } catch (e) {
        lastErr = e;
        if (e.code === 'auth' || e.code === 'config' || e.code === 'circuit_open') throw e;
        if (candidates.length > 1) this.log(`模型 ${m} 调用失败（${String(e.message).slice(0, 80)}），尝试下一个候选`);
      }
    }
    throw lastErr || new ApiError('AMD 全部候选模型都失败了', { code: 'api' });
  }

  async _chatWithRetry(model, messages, { maxTokens, params } = {}) {
    for (let attempt = 1; ; attempt += 1) {
      this.lastAttempts = attempt;
      try {
        return await this._schedule(() => this._chatOne(model, messages, { maxTokens, params }));
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const canRetry = attempt <= this.maxRetries;
        // 「模型繁忙/过载」（如 DeepSeek-V4.1-Flash is at capacity）重试没用，也别暂停共享限流器
        // （降级模型用的另一个模型不受影响）：立刻抛给上层走自动降级，别白等退避
        if (e.code === 'capacity') throw e;
        if (e.code === 'rate_limit') {
          const now = this._now();
          const baseWait = e.retryAfterMs > 0
            ? e.retryAfterMs
            : Math.min(30000, this.retryBaseMs * (2 ** (attempt - 1)));
          const jitter = baseWait > 0 ? Math.floor(Math.random() * 150) : 0;
          const pauseMs = baseWait + jitter;
          // 不管等多久都先暂停共享通道：主模型与自动降级模型用同一个 key，谁都不该在窗口内继续打
          if (this.limiter) this.limiter.noteRateLimited(pauseMs, `HTTP 429 (${model})`);
          if (baseWait > this.maxRateLimitWaitMs) {
            // 等太久不在这里干等：把带 retryAfterMs 的错误抛给上层（自动降级 / 会话冷却）
            throw e;
          }
          if (!this.limiter) await this._sleep(pauseMs);
          if (!canRetry) throw e;
          continue;
        }
        if (e.code === 'server' || e.code === 'network' || e.code === 'timeout') {
          if (!canRetry) throw e;
          const backoff = this.retryBaseMs * (2 ** (attempt - 1)) + Math.floor(Math.random() * 120);
          await this._sleep(backoff);
          continue;
        }
        throw e;
      }
    }
  }

  async _chatOne(model, messages, { maxTokens, params } = {}, extra = {}) {
    const body = {
      model,
      messages,
      stream: false,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      ...(params || {}),
    };
    const t0 = this._now();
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
      this.lastLatencyMs = this._now() - t0;
      const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError' || /timeout|aborted/i.test(String(e?.message || ''));
      throw new ApiError(
        isTimeout ? `AMD 请求超时（${Math.round(this.timeout / 1000)}s）` : `AMD 网络错误: ${e?.message || e}`,
        { code: isTimeout ? 'timeout' : 'network', cause: e },
      );
    }
    const text = await res.text();
    this.lastLatencyMs = this._now() - t0;
    this.lastStatus = res.status;

    if (!res.ok) {
      const detail = extractApiErrorDetail(text);
      const retryAfterMs = parseRetryAfterMs({
        retryAfterHeader: getHeader(res.headers, 'retry-after'),
        bodyText: text,
        now: this._now(),
      });
      if (res.status === 401 || res.status === 403) {
        this.disableFor(this.authCooldownMs, `Key 无效/无权限 HTTP ${res.status}`);
        throw new ApiError(`鉴权失败 HTTP ${res.status}${detail ? `: ${detail}` : ''}`, {
          status: res.status, code: 'auth', detail, retryAfterMs,
        });
      }
      const detailAll = `${detail} ${text}`;
      // capacity：模型容量满载（"Model 'xxx' is at capacity; you can also use another model"），
      // 与速率/并发限流不同——重试同一模型通常没用，应立刻交上层切到降级模型
      const atCapacity = res.status === 429 && /at capacity|over[ -]?capacity|overloaded/i.test(detailAll);
      if (atCapacity) {
        throw new ApiError(`HTTP 429${detail ? `: ${detail}` : ''}`, {
          status: res.status, code: 'capacity', detail, retryAfterMs: 0,
        });
      }
      if (res.status === 429 || (retryAfterMs > 0 && /rate|limit|frequen|concurren|too many/i.test(detailAll))) {
        throw new ApiError(`HTTP 429${detail ? `: ${detail}` : ''}`, {
          status: res.status, code: 'rate_limit', detail, retryAfterMs,
        });
      }
      throw new ApiError(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`, {
        status: res.status,
        code: res.status >= 500 ? 'server' : 'http',
        detail,
        retryAfterMs,
      });
    }

    let data;
    try { data = JSON.parse(text); } catch {
      throw new ApiError(`AMD 返回非 JSON: ${text.slice(0, 120)}`, { code: 'bad_response' });
    }
    const msg = data?.choices?.[0]?.message;
    let content = msg?.content;
    if (Array.isArray(content)) {
      content = content.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('');
    }
    if (typeof content !== 'string') content = '';
    // 少数推理模型会输出 <think>…</think> 思考块：剥掉只留正文
    content = content.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim();

    const usage = data?.usage || {};
    this.lastUsage = {
      promptTokens: Number(usage.prompt_tokens ?? 0) || 0,
      completionTokens: Number(usage.completion_tokens ?? 0) || 0,
      totalTokens: Number(usage.total_tokens ?? 0) || 0,
      reasoningTokens: Number(usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? 0) || 0,
    };
    this.lastReasoningTokens = this.lastUsage.reasoningTokens;

    const reasoning = msg?.reasoning ?? msg?.reasoning_content ?? msg?.reasoning_text ?? '';
    // 思考占满输出预算导致正文为空：去掉 reasoning 参数再试一次（只重试一次）
    if (!content && reasoning && !extra.reasoningStripped && params && Object.keys(params).length) {
      this.log(`模型 ${model} 思考占满输出导致正文为空，不带 reasoning 参数重试一次`);
      return this._chatOne(model, messages, { maxTokens, params: {} }, { reasoningStripped: true });
    }
    if (!content) throw new ApiError(`回复为空（${model}）`, { code: 'empty' });
    this.lastModelUsed = model;
    return content;
  }
}
