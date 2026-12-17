/**
 * 备用通道链：把多个备用 provider 按顺序串起来。
 *
 * 每个 provider 暴露 { available, models[], lastModelUsed, chat(messages, opts) }。
 * 主模型限流时，依次尝试：某家 429/网络错误/token 失效 → 换下一家；
 * 全部失败把最后一个错误抛回上层（转冷却流程，不丢消息）。
 */
export class FallbackChain {
  constructor(providers = []) {
    this.providers = (Array.isArray(providers) ? providers : []).filter(Boolean);
    this._lastModelUsed = '';
  }

  get available() {
    return this.providers.some((p) => p.available !== false);
  }

  get models() {
    return this.providers.flatMap((p) => (Array.isArray(p.models) ? p.models : []));
  }

  get lastModelUsed() {
    return this._lastModelUsed;
  }

  async chat(messages, opts = {}) {
    let lastErr = null;
    for (const p of this.providers) {
      if (p.available === false) continue;
      try {
        const out = await p.chat(messages, opts);
        this._lastModelUsed = p.lastModelUsed || (Array.isArray(p.models) && p.models[0]) || '';
        return out;
      } catch (e) {
        lastErr = e;
        // 单家失败不放弃整条链：后面还有别的服务商
      }
    }
    throw lastErr || new Error('备用通道全部不可用');
  }
}
