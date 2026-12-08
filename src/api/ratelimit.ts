/**
 * A fixed-window rate limiter, one counter per client key.
 *
 * It lives in this process's memory, which is enough for one backend
 * instance. Behind several instances, put a limit on the proxy as well.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Counts one request. `retryAfterSecs` is set when the request is refused. */
  hit(key: string, now = Date.now()): { ok: boolean; remaining: number; retryAfterSecs: number } {
    let w = this.windows.get(key);
    if (!w || w.resetAt <= now) {
      this.prune(now);
      w = { count: 0, resetAt: now + this.windowMs };
      this.windows.set(key, w);
    }
    w.count++;
    const ok = w.count <= this.limit;
    return { ok, remaining: Math.max(0, this.limit - w.count), retryAfterSecs: ok ? 0 : Math.ceil((w.resetAt - now) / 1000) };
  }

  /** Drops expired windows so the map cannot grow without bound. */
  private prune(now: number): void {
    for (const [key, w] of this.windows) if (w.resetAt <= now) this.windows.delete(key);
  }
}
