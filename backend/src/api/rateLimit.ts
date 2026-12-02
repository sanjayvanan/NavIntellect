import type { Redis } from 'ioredis';
import { config } from '../config.js';

/**
 * Request counters shared by every API instance (Redis). While Redis is unavailable each instance
 * counts in its own memory instead, so limits (above all on login) never simply switch off.
 */
const INCR = `local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('PTTL', KEYS[1])}`;

const MAX_LOCAL_KEYS = 10_000;

export interface Hit {
  current: number;
  ttl: number;
}

export class HitCounter {
  private readonly local = new Map<string, { n: number; until: number }>();

  /** `redis` should fail fast (no offline queue): see rateLimitRedis. */
  constructor(private readonly redis: Pick<Redis, 'eval'>) {}

  async hit(key: string, windowMs: number): Promise<Hit> {
    try {
      const [current, ttl] = (await this.redis.eval(INCR, 1, `${config.DB_SCHEMA}:rl:${key}`, windowMs)) as [number, number];
      return { current, ttl: Math.max(0, ttl) };
    } catch {
      return this.hitLocal(key, windowMs);
    }
  }

  private hitLocal(key: string, windowMs: number): Hit {
    const now = Date.now();
    let e = this.local.get(key);
    if (!e || e.until <= now) {
      if (this.local.size >= MAX_LOCAL_KEYS) {
        for (const [k, v] of this.local) if (v.until <= now) this.local.delete(k);
        // Still full of live counters: forget the oldest one.
        if (this.local.size >= MAX_LOCAL_KEYS) this.local.delete(this.local.keys().next().value!);
      }
      e = { n: 0, until: now + windowMs };
      this.local.set(key, e);
    }
    e.n++;
    return { current: e.n, ttl: e.until - now };
  }
}

/** A connection for the counters that errors at once, instead of queueing, when Redis is down. */
export const rateLimitRedis = (redis: Redis): Redis => {
  const r = redis.duplicate({ enableOfflineQueue: false, maxRetriesPerRequest: 0, commandTimeout: 500 });
  r.on('error', () => {}); // the main connection already logs Redis errors
  return r;
};

/** @fastify/rate-limit store on top of HitCounter; a route with its own limit gets its own counters. */
export function rateLimitStore(counter: HitCounter) {
  return class Store {
    constructor(readonly options: object, readonly scope = 'all') {}

    incr(key: string, cb: (err: Error | null, res?: Hit) => void, timeWindow: number): void {
      counter.hit(`${this.scope}:${key}`, timeWindow).then((r) => cb(null, r), (err: Error) => cb(err));
    }

    child(route: object): Store {
      const info = (route as { routeInfo?: { method?: string | string[]; url?: string } }).routeInfo;
      return new Store(route, `${info?.method ?? ''}:${info?.url ?? ''}`);
    }
  };
}
