/**
 * API 限流器：按 key 串行排队（FIFO），主模型与自动降级模型共享同一个实例。
 *
 * AMD GPU Cloud 的免费额度按「并发请求数」和「速率」双重限制，实测两个模型同时打
 * 或间隔太短都会 429。所以这里保证：
 *  - 同一时刻最多 maxConcurrent 个请求（默认 1）
 *  - 相邻两次请求开始至少间隔 minIntervalMs（默认 800ms）
 *  - 收到 429 时 pauseUntil / pauseFor 暂停整条通道（主模型 + 降级模型一起等）
 *
 * 客户端不直接 sleep，而是 `await limiter.run(() => fetch(...))`，这样主/备、多群会话
 * 天然排进同一条队列，谁也不会绕过限流。
 */

/** 从 Retry-After 头 / 报错文本里解析「等多少毫秒再试」，解析不到返回 0 */
export function parseRetryAfterMs({ retryAfterHeader = '', bodyText = '', now = Date.now() } = {}) {
  const h = String(retryAfterHeader || '').trim();
  if (h) {
    if (/^\d+(?:\.\d+)?$/.test(h)) return Math.max(0, Math.ceil(Number(h) * 1000));
    const at = Date.parse(h);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  const t = String(bodyText || '');
  // AMD 429: {"detail":{"error":{"message":"... retry in 20 seconds ..."}}}
  const m1 = t.match(/retry(?:\s+again)?\s+in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?)\b/i);
  if (m1) {
    const n = Number(m1[1]);
    return /^ms|milli/i.test(m1[2]) ? Math.ceil(n) : Math.ceil(n * 1000);
  }
  const m2 = t.match(/"?retry[_-]?after"?\s*[:=]\s*"?(\d+(?:\.\d+)?)"?/i);
  if (m2) return Math.ceil(Number(m2[1]) * 1000);
  return 0;
}

const defaultSleep = (ms) => new Promise((resolve) => {
  // 不能 unref：限流间隔/暂停是在请求链路里 await 的等待，定时器不保持事件循环会让等待悬空
  setTimeout(resolve, Math.max(0, ms));
});

export class ApiLimiter {
  /**
   * @param {object} opts
   * @param {string} [opts.key] 限流键（只用于展示，不要放密钥）
   * @param {number} [opts.maxConcurrent] 最大并发（默认 1）
   * @param {number} [opts.minIntervalMs] 相邻请求最小间隔（默认 800）
   * @param {number} [opts.maxRetries] 客户端重试次数（透传给客户端读取）
   * @param {() => number} [opts.now]
   * @param {(ms:number) => Promise<void>} [opts.sleep]
   */
  constructor({ key = 'amd', maxConcurrent = 1, minIntervalMs = 800, maxRetries = 2, now = () => Date.now(), sleep = defaultSleep } = {}) {
    this.key = String(key);
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || 1);
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.maxRetries = Math.max(0, Number(maxRetries) || 0);
    this._now = now;
    this._sleep = sleep;
    this._queue = [];
    this._active = 0;
    this._lastStartAt = 0;
    this._pausedUntil = 0;
    this._pauseReason = '';
    this._pumping = false;
    this._totalRequests = 0;
    this._totalRateLimited = 0;
  }

  /** 当前暂停到什么时候（毫秒时间戳） */
  get pausedUntil() { return this._pausedUntil; }

  pauseRemainingMs() {
    return Math.max(0, this._pausedUntil - this._now());
  }

  /** 暂停整条通道 ms 毫秒（例如 429 的 retry-after） */
  pauseFor(ms, reason = '') {
    const until = this._now() + Math.max(0, Number(ms) || 0);
    if (until > this._pausedUntil) {
      this._pausedUntil = until;
      if (reason) this._pauseReason = String(reason);
    }
    return this._pausedUntil;
  }

  pauseUntil(ts, reason = '') {
    const until = Math.max(0, Number(ts) || 0);
    if (until > this._pausedUntil) {
      this._pausedUntil = until;
      if (reason) this._pauseReason = String(reason);
    }
    return this._pausedUntil;
  }

  noteRateLimited(waitMs = 0, reason = '') {
    this._totalRateLimited += 1;
    if (waitMs > 0) this.pauseFor(waitMs, reason || 'HTTP 429');
  }

  /** 把任务排进 FIFO 队列；前一个完成 + 间隔/暂停满足后才开始下一个 */
  run(fn) {
    return new Promise((resolve, reject) => {
      this._queue.push({ fn, resolve, reject });
      this._pump();
    });
  }

  _pump() {
    if (this._pumping) return;
    this._pumping = true;
    this._step();
  }

  async _step() {
    try {
      while (this._queue.length && this._active < this.maxConcurrent) {
        const pause = this._pausedUntil - this._now();
        if (pause > 0) { await this._sleep(pause); continue; }
        const gap = this._lastStartAt + this.minIntervalMs - this._now();
        if (gap > 0) { await this._sleep(gap); continue; }
        const job = this._queue.shift();
        this._lastStartAt = this._now();
        this._totalRequests += 1;
        this._active += 1;
        Promise.resolve()
          .then(job.fn)
          .then(job.resolve, job.reject)
          .finally(() => {
            this._active -= 1;
            // 如果 _step 已经退出（队列为空时启动的最后一个任务），由这里接力拉起队列
            if (!this._pumping) this._pump();
          });
      }
    } finally {
      this._pumping = false;
      if (this._queue.length && this._active < this.maxConcurrent) this._pump();
    }
  }

  snapshot() {
    const now = this._now();
    return {
      key: this.key,
      maxConcurrent: this.maxConcurrent,
      minIntervalMs: this.minIntervalMs,
      active: this._active,
      queued: this._queue.length,
      pausedUntil: this._pausedUntil > now ? this._pausedUntil : 0,
      pauseRemainingMs: Math.max(0, this._pausedUntil - now),
      pauseReason: this._pausedUntil > now ? this._pauseReason : '',
      lastStartAt: this._lastStartAt,
      totalRequests: this._totalRequests,
      totalRateLimited: this._totalRateLimited,
    };
  }
}
