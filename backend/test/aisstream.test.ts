import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { AisStreamClient } from '../src/ingest/aisstream.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await wait(20);
  return ok();
};

let server: WebSocketServer | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

/** A stand-in for aisstream: counts connections and sends one report after the subscription. */
const fakeFeed = async () => {
  let connections = 0;
  const wss = new WebSocketServer({ port: 0 });
  server = wss;
  wss.on('connection', (ws) => {
    connections++;
    ws.on('message', () => ws.send(JSON.stringify({ MessageType: 'PositionReport', n: connections })));
  });
  await new Promise((r) => wss.once('listening', r));
  const { port } = wss.address() as { port: number };
  return { url: `ws://127.0.0.1:${port}`, wss, connections: () => connections };
};

describe('aisstream client start/stop (the admin switch)', () => {
  it('stops for good, and starts again with one connection', async () => {
    const feed = await fakeFeed();
    const got: unknown[] = [];
    const client = new AisStreamClient({ apiKey: 'k', boundingBoxes: [[[-90, -180], [90, 180]]], url: feed.url, onMessage: (m) => got.push(m) });

    client.start();
    client.start(); // already started: no second connection
    expect(await until(() => got.length === 1)).toBe(true);
    expect(client.connected).toBe(true);
    expect(feed.connections()).toBe(1);

    client.stop();
    expect(client.connected).toBe(false);
    expect(client.started).toBe(false);
    expect(await until(() => feed.wss.clients.size === 0)).toBe(true);
    await wait(1500); // longer than the first reconnect delay: a stopped client must not come back
    expect(feed.connections()).toBe(1);

    // Stop and start in quick succession: the old socket's late "close" must not add a connection.
    client.start();
    client.stop();
    client.start();
    expect(await until(() => got.length === 2)).toBe(true);
    await wait(1500);
    expect(feed.wss.clients.size).toBe(1);
    expect(client.connected).toBe(true);
    client.stop();
  });
});
