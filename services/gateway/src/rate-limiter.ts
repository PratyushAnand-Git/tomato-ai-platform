export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

/**
 * Per-key sliding-window RPM rate limiter (O(1) amortized in-memory).
 * Note: In multi-replica deployments with QUEUE_BACKEND=redis, swap to Redis sorted-set Lua script.
 */
export class SlidingWindowRateLimiter {
  private readonly windows = new Map<string, number[]>();
  private readonly windowMs = 60_000;

  public check(keyId: string, limit: number): RateLimitResult {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    let timestamps = this.windows.get(keyId);
    if (!timestamps) {
      timestamps = [];
      this.windows.set(keyId, timestamps);
    }

    // Evict timestamps outside 60s window
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }

    if (timestamps.length >= limit) {
      const oldest = timestamps[0] ?? now;
      const resetSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetSeconds,
      };
    }

    timestamps.push(now);
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - timestamps.length),
      resetSeconds: 60,
    };
  }
}
