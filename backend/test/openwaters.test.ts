import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { FeedSocket } from '../src/ingest/feedSocket.js';
import { normalize } from '../src/ingest/normalize.js';
import { boxArea, eventToEnvelope, fitBoxes, openWatersProtocol, type Box, type FeedTier } from '../src/ingest/openwaters.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await wait(20);
  return ok();
};

const INDIA: Box = [[14, 68.5], [24, 74.5]]; // 60 sq. degrees
const SINGAPORE: Box = [[2.5, 105.5], [0.5, 102.5]]; // 6, corners the other way round
const HORMUZ: Box = [[24.5, 54], [27.5, 58]]; // 12

describe('fitting the wanted areas to what the source allows', () => {
  it('measures a box in square degrees, whichever way its corners are given', () => {
    expect(boxArea(INDIA)).toBe(60);
    expect(boxArea(SINGAPORE)).toBe(6);
  });

  it('keeps everything when it fits, or when there is no limit', () => {
    expect(fitBoxes([INDIA, SINGAPORE, HORMUZ], 100)).toEqual([INDIA, SINGAPORE, HORMUZ]);
    expect(fitBoxes([[[-90, -180], [90, 180]]], null)).toHaveLength(1);
  });

  it('keeps the first areas whole, shrinks the one that does not fit about its centre, drops the rest', () => {
    const out = fitBoxes([SINGAPORE, INDIA, HORMUZ], 36);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual(SINGAPORE);
    const [[s, w], [n, e]] = out[1]!;
    expect(boxArea(out[1]!)).toBeGreaterThan(29);
    expect(boxArea(out[1]!)).toBeLessThanOrEqual(30); // what was left
    expect((s + n) / 2).toBeCloseTo(19, 1); // same centre
    expect((w + e) / 2).toBeCloseTo(71.5, 1);
    expect((n - s) / (e - w)).toBeCloseTo(10 / 6, 1); // same shape
  });

  it('never asks for more than the limit', () => {
    const world: Box = [[-90, -180], [90, 180]];
    const total = fitBoxes([world], 100).reduce((sum, b) => sum + boxArea(b), 0);
    expect(total).toBeLessThanOrEqual(100);
    expect(total).toBeGreaterThan(99);
  });
});

describe('Open Waters events', () => {
  const position = {
    type: 'event', time: '2026-12-30T18:50:55.556478774Z', source: 'station:x', mmsi: 377456000, msg_type: 'PositionReport', lat: 22.81, lon: 70.14,
    message: { MessageID: 3, UserID: 377456000, Valid: true, NavigationalStatus: 1, Sog: 7.4, Longitude: 70.147, Latitude: 22.812, Cog: 346.9, TrueHeading: 47 },
  };

  it('go through the same normalizer as before', () => {
    const [msg] = normalize(eventToEnvelope(position), new Date('2026-12-30T18:51:00Z'));
    expect(msg).toMatchObject({ kind: 'position', mmsi: 377456000, lat: 22.812, lon: 70.147, sog: 7.4, cog: 346.9, heading: 47, navStatus: 1, msgType: 3 });
    expect(msg!.ts.toISOString()).toBe('2026-12-30T18:50:55.556Z');
  });

  it('carry names and sizes in static messages, without inventing a position report', () => {
    const out = normalize(
      eventToEnvelope({
        type: 'event', time: '2026-12-30T18:50:55Z', mmsi: 377456000, msg_type: 'ShipStaticData', lat: 22.81, lon: 70.14, position_at: '2026-12-30T18:40:00Z',
        message: { MessageID: 5, UserID: 377456000, Valid: true, Name: 'SEA STAR            ', CallSign: 'J8AB1', ImoNumber: 9334567, Type: 80, Dimension: { A: 150, B: 30, C: 12, D: 14 }, Destination: 'KANDLA' },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'static', name: 'SEA STAR', callsign: 'J8AB1', imo: 9334567, shipTypeLabel: 'Tanker', destination: 'KANDLA' });
  });

  it('ignores frames that are not AIS messages', () => {
    expect(eventToEnvelope({ type: 'event', mmsi: 1 })).toBeNull();
  });
});

describe('Open Waters connection', () => {
  let server: WebSocketServer | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  /** A stand-in for the service: welcome with limits, then answers a subscription like the real one. */
  const fake = async (areaLimit: number) => {
    const seen: { headers: Record<string, unknown>; subscribe: Record<string, unknown> | null } = { headers: {}, subscribe: null };
    const wss = new WebSocketServer({ port: 0 });
    server = wss;
    wss.on('connection', (ws, req) => {
      seen.headers = req.headers;
      ws.send(JSON.stringify({ type: 'welcome', role: req.headers.authorization ? 'personal' : 'anonymous', limits: { area: areaLimit, rate: 20 } }));
      ws.on('message', (d) => {
        const sub = JSON.parse(d.toString());
        seen.subscribe = sub;
        const area = (sub.bbox as number[][]).reduce((n, [s, w, nn, e]) => n + (nn! - s!) * (e! - w!), 0);
        if (area > areaLimit) return ws.send(JSON.stringify({ type: 'error', error: 'bbox not allowed for this key' }));
        ws.send(JSON.stringify({ type: 'event', time: new Date().toISOString(), mmsi: 419000001, msg_type: 'PositionReport', lat: 18.9, lon: 72.8, message: { MessageID: 1, UserID: 419000001, Valid: true, Latitude: 18.9, Longitude: 72.8, Sog: 9 } }));
      });
    });
    await new Promise((r) => wss.once('listening', r));
    return { url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, seen };
  };

  it('names itself, subscribes to what the tier allows and delivers ships', async () => {
    const svc = await fake(100);
    const got: unknown[] = [];
    let tier: FeedTier | undefined;
    const socket = new FeedSocket({
      protocol: () => openWatersProtocol({ userAgent: 'test-app/1.0', url: svc.url, boxes: () => [INDIA, SINGAPORE, HORMUZ, [[40, -10], [50, 5]]], onTier: (t) => (tier = t) }),
      onMessage: (m) => got.push(m),
    });
    socket.start();
    expect(await until(() => got.length === 1)).toBe(true);
    expect(svc.seen.headers['user-agent']).toBe('test-app/1.0');
    expect(svc.seen.headers.authorization).toBeUndefined(); // anonymous
    // [minLat, minLon, maxLat, maxLon], and the snapshot of ships already there.
    expect(svc.seen.subscribe).toMatchObject({ type: 'subscribe', snapshot: true });
    const bbox = svc.seen.subscribe!.bbox as number[][];
    expect(bbox.slice(0, 3)).toEqual([[14, 68.5, 24, 74.5], [0.5, 102.5, 2.5, 105.5], [24.5, 54, 27.5, 58]]);
    expect(bbox).toHaveLength(4); // the fourth area, cut to the 22 sq. degrees left
    expect(tier).toMatchObject({ role: 'anonymous', areaLimit: 100, rateLimit: 20, areaRequested: 228 });
    expect(tier!.areaUsed).toBeLessThanOrEqual(100);
    expect(socket.connected).toBe(true);
    expect(socket.lastError).toBeNull();
    expect(normalize(got[0])[0]).toMatchObject({ kind: 'position', mmsi: 419000001, sog: 9 });
    socket.stop();
  });

  it('sends the token when there is one', async () => {
    const svc = await fake(400);
    let tier: FeedTier | undefined;
    const socket = new FeedSocket({
      protocol: () => openWatersProtocol({ token: 'ak1.test', userAgent: 'test-app/1.0', url: svc.url, boxes: () => [INDIA], onTier: (t) => (tier = t) }),
      onMessage: () => {},
    });
    socket.start();
    expect(await until(() => tier !== undefined)).toBe(true);
    expect(svc.seen.headers.authorization).toBe('Bearer ak1.test');
    expect(tier).toMatchObject({ role: 'personal', areaLimit: 400, areaUsed: 60 });
    socket.stop();
  });

  it('says what to do when no area is set', async () => {
    const svc = await fake(100);
    const socket = new FeedSocket({ protocol: () => openWatersProtocol({ userAgent: 'test-app/1.0', url: svc.url, boxes: () => [] }), onMessage: () => {} });
    socket.start();
    expect(await until(() => socket.lastError !== null)).toBe(true);
    expect(socket.lastError).toContain('No live feed area');
    expect(svc.seen.subscribe).toBeNull();
    socket.stop();
  });

  it('reconnects with the new areas on restart()', async () => {
    const svc = await fake(100);
    let boxes: Box[] = [INDIA];
    const got: unknown[] = [];
    const socket = new FeedSocket({ protocol: () => openWatersProtocol({ userAgent: 'test-app/1.0', url: svc.url, boxes: () => boxes }), onMessage: (m) => got.push(m) });
    socket.start();
    expect(await until(() => got.length === 1)).toBe(true);
    boxes = [HORMUZ];
    socket.restart();
    expect(await until(() => got.length === 2)).toBe(true);
    expect(svc.seen.subscribe!.bbox).toEqual([[24.5, 54, 27.5, 58]]);
    socket.stop();
  });
});
