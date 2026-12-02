import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

// No database: each query is answered by the test.
const query = vi.hoisted(() => vi.fn());
vi.mock('../src/db/pool.js', () => ({ pool: { query }, withTransaction: vi.fn() }));
const writeBatch = vi.hoisted(() => vi.fn());
vi.mock('../src/ingest/writer.js', () => ({ writeBatch }));
const evaluateZones = vi.hoisted(() => vi.fn());
vi.mock('../src/alerts/engine.js', () => ({ evaluateZones, sweepAisGaps: vi.fn() }));

import { forgetAccountStatus } from '../src/api/auth/accountStatus.js';
import { attachUser } from '../src/api/auth/guard.js';
import { signAccessToken } from '../src/api/auth/tokens.js';
import { errorHandler } from '../src/api/errors.js';
import { HitCounter, rateLimitStore } from '../src/api/rateLimit.js';
import { authRoutes } from '../src/api/routes/auth.js';
import { shipRoutes } from '../src/api/routes/ships.js';
import type { ShipCache } from '../src/api/shipCache.js';
import { wsRoutes } from '../src/api/ws.js';
import { config } from '../src/config.js';
import { createPipeline } from '../src/ingest/pipeline.js';
import { cached } from '../src/shared/cached.js';
import { redactUrl } from '../src/shared/logger.js';

const ID = '11111111-1111-4111-8111-111111111111';
const user = { id: ID, email: 'a@test.local', role: 'operator' as const };
const down = { eval: vi.fn(async () => { throw new Error('redis down'); }) } as unknown as Pick<Redis, 'eval'>;

afterEach(() => {
  query.mockReset();
  forgetAccountStatus(ID);
  config.AUTH_REQUIRED_FOR_READS = false;
});

describe('rate limits', () => {
  it('still count when Redis is down, separately per route, and ignore an invented address', async () => {
    const app = Fastify({ trustProxy: 'loopback' });
    await app.register(rateLimit, { max: 2, timeWindow: 60_000, store: rateLimitStore(new HitCounter(down)) });
    app.get('/a', async () => 'a');
    app.get('/b', { config: { rateLimit: { max: 1 } } }, async () => 'b');
    const get = async (url: string, n: number) =>
      (await app.inject({ url, remoteAddress: '203.0.113.5', headers: { 'x-forwarded-for': `1.1.1.${n}` } })).statusCode;
    expect([await get('/a', 1), await get('/a', 2), await get('/a', 3)]).toEqual([200, 200, 429]);
    expect([await get('/b', 4), await get('/b', 5)]).toEqual([200, 429]);
    await app.close();
  });

  it('slow down guesses at one account, without blocking others at the same address', async () => {
    query.mockResolvedValue({ rows: [] });
    const app = Fastify();
    app.setErrorHandler(errorHandler as never);
    const hits = new HitCounter(down);
    await app.register(rateLimit, { max: 600, store: rateLimitStore(hits) });
    await app.register(authRoutes, { hits });
    const login = async (email: string) =>
      (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'x' } })).statusCode;
    for (let i = 0; i < 10; i++) expect(await login('a@test.local')).toBe(401);
    expect(await login('A@test.local')).toBe(429);
    expect(await login('b@test.local')).toBe(401);
    await app.close();
  });
});

describe('accounts', () => {
  const request = async () => ({ headers: { authorization: `Bearer ${await signAccessToken(user)}` }, user: null }) as never as Parameters<typeof attachUser>[0];

  it('a disabled account is refused although its token is still valid', async () => {
    query.mockResolvedValue({ rows: [{ role: 'operator', disabled: true }] });
    await expect(attachUser(await request())).rejects.toMatchObject({ statusCode: 401 });
  });

  it('the current role counts, not the one in the token', async () => {
    query.mockResolvedValue({ rows: [{ role: 'viewer', disabled: false }] });
    const req = await request();
    await attachUser(req);
    expect(req.user).toMatchObject({ id: ID, role: 'viewer' });
  });

  it('database trouble does not sign everyone out', async () => {
    query.mockRejectedValue(new Error('db down'));
    const req = await request();
    await attachUser(req);
    expect(req.user).toMatchObject({ role: 'operator' });
  });
});

describe('trackList', () => {
  it('always has a limit and is answered from memory', async () => {
    const app = Fastify();
    const asked = vi.fn(() => []);
    await app.register(shipRoutes, { cache: { ready: true, query: asked } as unknown as ShipCache });
    expect((await app.inject({ url: '/api/ships/trackList?hours=50' })).statusCode).toBe(200);
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ limit: 5000 }));
    expect(query).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('pipeline', () => {
  it('checks zones even when the live update cannot be published', async () => {
    writeBatch.mockResolvedValue({ updated: [{ mmsi: 1 }], latest: [{ mmsi: 1 }], positionsInserted: 1 });
    evaluateZones.mockResolvedValue([]);
    const { batcher } = createPipeline({
      redis: { publish: async () => { throw new Error('redis down'); } } as unknown as Redis,
      flushIntervalMs: 1000, maxRows: 10, maxBuffer: 10, alertCooldownMinutes: 0,
    });
    batcher.push({ kind: 'static', mmsi: 1, ts: new Date(), msgType: 5 });
    await batcher.flush();
    expect(evaluateZones).toHaveBeenCalledTimes(1);
    expect(batcher.stats.failedFlushes).toBe(0);
  });
});

describe('websocket sign-in', () => {
  it('sends nothing before the auth message when reads need signing in', async () => {
    config.AUTH_REQUIRED_FOR_READS = true;
    query.mockResolvedValue({ rows: [{ role: 'viewer', disabled: false }] });
    const subscriber = Object.assign(new EventEmitter(), { subscribe: async () => 1 });
    const app = Fastify();
    await app.register(websocket);
    await app.register(wsRoutes, { subscriber: subscriber as unknown as Redis });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const open = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const alerts: string[] = [];
      ws.on('message', (m) => { const d = JSON.parse(m.toString()); if (d.type === 'alert') alerts.push(d.data.id); });
      await new Promise((r) => ws.once('open', r));
      return { ws, alerts };
    };
    const [anon, signedIn, bad] = await Promise.all([open(), open(), open()]);
    const badClosed = new Promise<number>((r) => bad.ws.once('close', r));
    signedIn.ws.send(JSON.stringify({ auth: { token: await signAccessToken(user) } }));
    bad.ws.send(JSON.stringify({ auth: { token: 'nonsense' } }));
    expect(await badClosed).toBe(4401);
    await new Promise((r) => setTimeout(r, 100));
    subscriber.emit('message', `${config.DB_SCHEMA}:alerts:new`, JSON.stringify([{ id: 'x', zone_owner_id: ID }]));
    await new Promise((r) => setTimeout(r, 100));
    expect(signedIn.alerts).toEqual(['x']);
    expect(anon.alerts).toEqual([]);
    await app.close();
  });
});

describe('helpers', () => {
  it('cached shares one call and forgets errors', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue(1);
    const get = cached(1000, load);
    await expect(get()).rejects.toThrow('x');
    expect(await Promise.all([get(), get()])).toEqual([1, 1]);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('tokens are removed from logged URLs', () => {
    expect(redactUrl('/ws?a=1&token=ey.x.y&b=2')).toBe('/ws?a=1&token=[redacted]&b=2');
  });
});
