import { describe, expect, it, vi } from 'vitest';
import { Batcher } from '../src/ingest/batcher.js';
import type { AisMsg } from '../src/ingest/types.js';

const msg = (mmsi: number): AisMsg => ({ kind: 'static', mmsi, ts: new Date(), msgType: 5 });

describe('Batcher', () => {
  it('flushes when maxRows is reached', async () => {
    const flushed: number[] = [];
    const b = new Batcher({ flushIntervalMs: 60_000, maxRows: 3, maxBuffer: 100, onFlush: async (x) => void flushed.push(x.length) });
    b.push(msg(1), msg(2), msg(3), msg(4));
    await b.stop();
    expect(flushed).toEqual([3, 1]);
    expect(b.stats.flushed).toBe(4);
  });

  it('re-queues a failed batch and retries it', async () => {
    let fail = true;
    const seen: number[][] = [];
    const b = new Batcher({
      flushIntervalMs: 60_000, maxRows: 10, maxBuffer: 100,
      onFlush: async (x) => {
        if (fail) { fail = false; throw new Error('db down'); }
        seen.push(x.map((m) => m.mmsi));
      },
    });
    b.push(msg(1), msg(2));
    await b.flush();
    expect(b.stats.failedFlushes).toBe(1);
    expect(b.size).toBe(2);
    await b.flush();
    expect(seen).toEqual([[1, 2]]);
  });

  it('pauses automatic retries while the database is failing, then recovers', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      let calls = 0;
      const b = new Batcher({
        flushIntervalMs: 1000, maxRows: 2, maxBuffer: 100,
        onFlush: async () => { calls++; if (fail) throw new Error('db down'); },
      });
      b.start();
      b.push(msg(1), msg(2), msg(3), msg(4));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBeLessThanOrEqual(5); // 0, 1, 3, 7 s
      fail = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(b.size).toBe(0);
      await b.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops oldest messages beyond maxBuffer', () => {
    const b = new Batcher({ flushIntervalMs: 60_000, maxRows: 1000, maxBuffer: 3, onFlush: async () => {} });
    b.push(msg(1), msg(2), msg(3), msg(4), msg(5));
    expect(b.size).toBe(3);
    expect(b.stats.dropped).toBe(2);
  });
});
