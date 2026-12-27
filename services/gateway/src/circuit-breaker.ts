import type { CircuitBreakerSnapshot } from '@tomato/shared';

export interface CircuitBreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
  halfOpenSuccessThreshold: number;
  onStateChange?: (snapshot: CircuitBreakerSnapshot) => void;
}

interface BreakerState {
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalRequests: number;
  totalFailures: number;
  lastFailureAt: number | null;
  openedAt: number | null;
  nextAttemptAt: number | null;
}

export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, BreakerState>();
  private readonly opts: CircuitBreakerOptions;

  constructor(opts: CircuitBreakerOptions) {
    this.opts = opts;
  }

  private getOrCreate(provider: string): BreakerState {
    let b = this.breakers.get(provider);
    if (!b) {
      b = {
        state: 'CLOSED',
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        totalRequests: 0,
        totalFailures: 0,
        lastFailureAt: null,
        openedAt: null,
        nextAttemptAt: null,
      };
      this.breakers.set(provider, b);
    }
    return b;
  }

  public canRequest(provider: string): boolean {
    const b = this.getOrCreate(provider);
    if (b.state === 'CLOSED') return true;
    if (b.state === 'HALF_OPEN') return true;
    // OPEN: transition to HALF_OPEN once cooldown elapsed
    if (b.nextAttemptAt !== null && Date.now() >= b.nextAttemptAt) {
      b.state = 'HALF_OPEN';
      b.consecutiveSuccesses = 0;
      this.emit(provider, b);
      return true;
    }
    return false;
  }

  public recordSuccess(provider: string): void {
    const b = this.getOrCreate(provider);
    b.totalRequests++;
    b.consecutiveFailures = 0;
    if (b.state === 'HALF_OPEN') {
      b.consecutiveSuccesses++;
      if (b.consecutiveSuccesses >= this.opts.halfOpenSuccessThreshold) {
        b.state = 'CLOSED';
        b.openedAt = null;
        b.nextAttemptAt = null;
      }
    }
    this.emit(provider, b);
  }

  public recordFailure(provider: string): void {
    const b = this.getOrCreate(provider);
    const now = Date.now();
    b.totalRequests++;
    b.totalFailures++;
    b.consecutiveFailures++;
    b.consecutiveSuccesses = 0;
    b.lastFailureAt = now;

    if (b.state === 'HALF_OPEN' || b.consecutiveFailures >= this.opts.failureThreshold) {
      b.state = 'OPEN';
      b.openedAt = now;
      b.nextAttemptAt = now + this.opts.cooldownMs;
    }
    this.emit(provider, b);
  }

  public reset(provider: string): void {
    const b = this.getOrCreate(provider);
    b.state = 'CLOSED';
    b.consecutiveFailures = 0;
    b.consecutiveSuccesses = 0;
    b.openedAt = null;
    b.nextAttemptAt = null;
    this.emit(provider, b);
  }

  public snapshot(provider: string): CircuitBreakerSnapshot {
    const b = this.getOrCreate(provider);
    return {
      provider,
      state: b.state,
      consecutiveFailures: b.consecutiveFailures,
      consecutiveSuccesses: b.consecutiveSuccesses,
      totalRequests: b.totalRequests,
      totalFailures: b.totalFailures,
      lastFailureAt: b.lastFailureAt ? new Date(b.lastFailureAt).toISOString() : null,
      openedAt: b.openedAt ? new Date(b.openedAt).toISOString() : null,
      nextAttemptAt: b.nextAttemptAt ? new Date(b.nextAttemptAt).toISOString() : null,
      updatedAt: new Date().toISOString(),
    };
  }

  public allSnapshots(): CircuitBreakerSnapshot[] {
    return Array.from(this.breakers.keys()).map((p) => this.snapshot(p));
  }

  private emit(provider: string, b: BreakerState): void {
    if (!this.opts.onStateChange) return;
    const snap = this.snapshot(provider);
    setImmediate(() => {
      try {
        this.opts.onStateChange!(snap);
      } catch {
        // Non-critical persistence hook
      }
    });
  }
}
