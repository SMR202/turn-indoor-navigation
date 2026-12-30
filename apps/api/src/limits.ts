import type { Context } from 'hono';

/**
 * Counts requests per key in a fixed window, in memory: TURN runs as one server process. Returns
 * the seconds to wait when the key is over its limit, or null when the request may go on.
 */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly clock: () => number = Date.now,
  ) {}

  hit(key: string): number | null {
    const t = this.clock();
    // Keys that stopped coming are dropped, so the map cannot grow for ever.
    if (this.hits.size > 10_000)
      this.hits = new Map([...this.hits].filter(([, v]) => v.resetAt > t));
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= t) {
      this.hits.set(key, { count: 1, resetAt: t + this.windowMs });
      return null;
    }
    entry.count++;
    return entry.count > this.max
      ? Math.ceil((entry.resetAt - t) / 1000)
      : null;
  }
}

/**
 * The caller's address. Forwarding headers are believed only behind `trustedProxies` proxies of
 * our own: each one appends the address it saw, so the caller's is that many from the right.
 */
export function clientAddress(c: Context, trustedProxies: number) {
  if (trustedProxies > 0) {
    const chain = (c.req.header('X-Forwarded-For') ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    const seen = chain.at(-trustedProxies);
    if (seen) return seen;
  }
  const env = c.env as
    { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? 'unknown';
}
