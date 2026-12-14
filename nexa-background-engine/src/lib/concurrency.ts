// Bounded concurrency limiter (in-isolate semaphore).
//
// NOTE (Phase 1 limitation): this bounds concurrency *per Worker isolate*.
// Cloudflare may run multiple isolates for a single Worker, so this is a
// best-effort guard, not a global hard limit. A true account-wide cap should
// use a Cloudflare Rate Limit binding or a Durable Object (tracked for Phase 2+).

export class ConcurrencyExceededError extends Error {
  constructor(message = "concurrency limit exceeded") {
    super(message);
    this.name = "ConcurrencyExceededError";
  }
}

export class Semaphore {
  private available: number;
  private waiters: Array<() => void> = [];

  constructor(private max: number) {
    if (max < 1) throw new Error("Semaphore max must be >= 1");
    this.available = max;
  }

  get availableCount(): number {
    return this.available;
  }

  /**
   * Acquire a slot. Resolves with a release function.
   * If no slot is free, waits up to `timeoutMs` (default 0 = fail immediately),
   * then rejects with ConcurrencyExceededError.
   */
  async acquire(timeoutMs = 0): Promise<() => void> {
    if (this.available > 0) {
      this.available--;
      return this.releaseFn();
    }
    if (timeoutMs <= 0) throw new ConcurrencyExceededError();

    return new Promise<() => void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new ConcurrencyExceededError());
      }, timeoutMs);

      const waiter = () => {
        clearTimeout(timer);
        this.available--;
        resolve(this.releaseFn());
      };
      this.waiters.push(waiter);
    });
  }

  private releaseFn(): () => void {
    return () => this.release();
  }

  private release(): void {
    this.available++;
    const next = this.waiters.shift();
    if (next) {
      // The freed slot is immediately consumed by the next waiter.
      this.available--;
      next();
    }
  }
}
