/**
 * Per-IP fixed-window counter in isolate memory (best effort: each isolate has its own). Bounded in size, so a
 * flood of distinct IPs can't grow it without limit.
 */
export class MemoryLimiter {
  private readonly hits = new Map<string, { window: number; count: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 5000,
  ) {}

  exhausted(key: string, now: number): boolean {
    const h = this.hits.get(key);
    return !!h && h.window === Math.floor(now / this.windowMs) && h.count >= this.limit;
  }

  hit(key: string, now: number): void {
    const window = Math.floor(now / this.windowMs);
    const h = this.hits.get(key);
    if (h && h.window === window) h.count++;
    else {
      if (this.hits.size >= this.maxKeys) this.hits.clear();
      this.hits.set(key, { window, count: 1 });
    }
  }

  reset(): void {
    this.hits.clear();
  }
}
