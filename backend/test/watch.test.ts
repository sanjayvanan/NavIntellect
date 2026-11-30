import { describe, expect, it } from 'vitest';
import type { PositionMsg } from '../src/ingest/types.js';
import { WatchEngine, type WatchOutput } from '../src/watch/detectors.js';
import { scoreEvent } from '../src/watch/score.js';

const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const AREA: [[number, number], [number, number]] = [[10, 65], [20, 75]];
const KM_LAT = 1 / 111.2; // degrees of latitude per km

const pos = (mmsi: number, min: number, lat: number, lon: number, sog: number | null = 10, nav: number | null = 0): PositionMsg => ({
  kind: 'position', mmsi, ts: new Date(T0 + min * MIN), lat, lon, sog, cog: 0, heading: null, rot: null, navStatus: nav, msgType: 1, nameHint: null,
});

const engine = (warmupMinutes = 0) => new WatchEngine({ areas: [AREA], warmupMinutes }, T0);

/** Feeds reports minute by minute (each minute's reports in one batch) and sweeps every minute. */
function run(e: WatchEngine, reports: PositionMsg[], untilMin: number): WatchOutput {
  const all: WatchOutput = { raise: [], end: [] };
  const byMin = new Map<number, PositionMsg[]>();
  for (const r of reports) {
    const m = Math.round((r.ts.getTime() - T0) / MIN);
    byMin.set(m, [...(byMin.get(m) ?? []), r]);
  }
  for (let m = 0; m <= untilMin; m++) {
    const now = T0 + m * MIN;
    const o = e.observe(byMin.get(m) ?? [], now);
    const s = e.sweep(now + 30_000);
    all.raise.push(...o.raise, ...s.raise);
    all.end.push(...o.end, ...s.end);
  }
  return all;
}

const every = (from: number, to: number, step: number) => {
  const out: number[] = [];
  for (let m = from; m <= to; m += step) out.push(m);
  return out;
};
/** A ship sailing north at `kn` knots from (lat, lon), reporting every `step` minutes. */
const sailing = (mmsi: number, from: number, to: number, lat: number, lon: number, kn = 10, step = 5) =>
  every(from, to, step).map((m) => pos(mmsi, m, lat + ((m - from) / 60) * kn * 1.852 * KM_LAT, lon, kn));
const parked = (mmsi: number, from: number, to: number, lat: number, lon: number, sog = 0.3, step = 5, nav: number | null = 0) =>
  every(from, to, step).map((m) => pos(mmsi, m, lat, lon, sog, nav));

const types = (o: WatchOutput) => o.raise.map((r) => r.type);

describe('AI watch detectors', () => {
  it('flags a moving ship that goes silent while ships near it are still heard, and ends it when heard again', () => {
    const e = engine();
    const target = sailing(1, 0, 60, 15, 70);
    // Slow ships near where the target falls silent, heard all along.
    const others = [2, 3, 4, 5].flatMap((m, i) => sailing(m, 0, 140, 15.12 + 0.02 * i, 70.05, 3));
    const back = [pos(1, 140, 15.2, 70, 10)];
    const out = run(e, [...target, ...others, ...back], 140);
    const dark = out.raise.filter((r) => r.type === 'dark_gap');
    expect(dark.length).toBeGreaterThanOrEqual(1);
    expect(dark[0]!.mmsi).toBe(1);
    expect(dark[0]!.facts.ships_heard_within_20km).toBe(4);
    expect(dark[0]!.startedAt.getTime()).toBe(T0 + 60 * MIN);
    const end = out.end.find((x) => x.type === 'dark_gap');
    expect(end?.facts).toMatchObject({ heard_again: true, silent_minutes: 80 });
  });

  it('flags nothing when the whole feed goes quiet (our outage, not a dark ship)', () => {
    const e = engine();
    const ships = [1, 2, 3, 4, 5].flatMap((m, i) => sailing(m, 0, 60, 15 + 0.02 * i, 70));
    const out = run(e, ships, 180);
    expect(types(out)).not.toContain('dark_gap');
  });

  it('does not flag silence from a ship that was not heard regularly, or was stopped', () => {
    const e = engine();
    const rare = [pos(1, 0, 15, 70), pos(1, 50, 15.1, 70)]; // two reports only
    const stopped = parked(6, 0, 60, 15.05, 70.1, 0.2);
    const others = [2, 3, 4, 5].flatMap((m, i) => sailing(m, 0, 150, 15 + 0.02 * i, 70.05));
    const out = run(e, [...rare, ...stopped, ...others], 150);
    expect(out.raise.filter((r) => r.type === 'dark_gap')).toEqual([]);
  });

  it('flags a silent ship that reappears further away than it could have sailed', () => {
    const e = engine();
    const out = run(e, [...sailing(1, 0, 30, 15, 70), pos(1, 120, 17, 70, 10)], 120); // 200+ km in 90 min
    const jump = out.raise.find((r) => r.type === 'dark_jump');
    expect(jump).toBeDefined();
    expect(jump!.oneOff).toBe(true);
    expect(Number(jump!.facts.implied_knots)).toBeGreaterThan(70);
  });

  it('flags one MMSI in two places only after repeated impossible jumps', () => {
    const once = run(engine(), [pos(1, 0, 15, 70), pos(1, 1, 15.5, 70), pos(1, 6, 15.51, 70)], 10);
    expect(types(once)).not.toContain('position_jump');

    const flip = every(0, 10, 1).map((m) => pos(1, m, m % 2 ? 15.5 : 15, 70)); // two transmitters, one MMSI
    const out = run(engine(), flip, 10);
    const ev = out.raise.find((r) => r.type === 'position_jump');
    expect(ev).toBeDefined();
    expect(Number(ev!.facts.jumps_last_hour)).toBeGreaterThanOrEqual(2);
  });

  it('flags loitering at sea after 2 h within 1 km, but not a ship reporting at anchor', () => {
    const out = run(engine(), parked(1, 0, 130, 15, 70), 130);
    const loiter = out.raise.filter((r) => r.type === 'loiter_at_sea');
    expect(loiter).toHaveLength(1);
    expect(Number(loiter[0]!.facts.minutes)).toBeGreaterThanOrEqual(120);

    const anchored = run(engine(), parked(1, 0, 130, 15, 70, 0.1, 5, 1), 130);
    expect(types(anchored)).not.toContain('loiter_at_sea');
  });

  it('ends loitering when the ship moves on', () => {
    const out = run(engine(), [...parked(1, 0, 130, 15, 70), ...sailing(1, 135, 150, 15, 70)], 150);
    expect(out.end.find((x) => x.type === 'loiter_at_sea')?.facts.ended_because).toBe('moving again');
  });

  it('does not flag loitering or meetings in a crowd of slow ships (an anchorage)', () => {
    const crowd = [1, 2, 3, 4, 5, 6].flatMap((m, i) => parked(m, 0, 130, 15 + 0.001 * i, 70));
    const out = run(engine(), crowd, 130);
    expect(types(out)).not.toContain('loiter_at_sea');
    expect(types(out)).not.toContain('rendezvous');
  });

  it('flags two slow ships side by side for an hour once, lower MMSI first, and ends it when they part', () => {
    const a = parked(20, 0, 70, 15, 70, 0.5);
    const b = parked(10, 0, 70, 15 + 0.2 * KM_LAT, 70, 0.4); // 200 m apart
    const out = run(engine(), [...a, ...b, ...sailing(20, 75, 120, 15, 70)], 120);
    const meet = out.raise.filter((r) => r.type === 'rendezvous');
    expect(meet).toHaveLength(1);
    expect(meet[0]).toMatchObject({ mmsi: 10, other: 20 });
    expect(Number(meet[0]!.facts.distance_m)).toBeLessThan(250);
    expect(out.end.some((x) => x.type === 'rendezvous' && x.mmsi === 10 && x.other === 20)).toBe(true);
  });

  it('ignores ships outside the watch areas and flags nothing while warming up', () => {
    const outside = run(engine(), parked(1, 0, 130, 40, 10), 130);
    expect(outside.raise).toEqual([]);
    const warming = run(engine(600), parked(1, 0, 130, 15, 70), 130);
    expect(warming.raise).toEqual([]);
  });

  it('reports its status', () => {
    const e = engine(5);
    e.observe([pos(1, 0, 15, 70)], T0);
    expect(e.status(T0 + MIN)).toMatchObject({ ships_tracked: 1, warming_up: true });
  });
});

describe('AI watch score', () => {
  const ctx = { shipType: 70, otherShipType: null, inHarbour: false, nearRestricted: null };

  it('explains every point with a named fact', () => {
    const s = scoreEvent('dark_gap', { silent_minutes: 120, ships_heard_within_20km: 4, last_speed_kn: 12 }, ctx);
    expect(s.drop).toBeNull();
    expect(s.score).toBe(s.reasons.reduce((n, r) => n + r.points, 0));
    expect(s.reasons.map((r) => r.fact).join(' ')).toMatch(/120 min/);
  });

  it('adds points near a restricted zone and stays within 0-100', () => {
    const near = scoreEvent('dark_jump', { implied_knots: 900, plausible_max_kn: 30, moved_km: 400 }, { ...ctx, nearRestricted: 'Mumbai Port' });
    expect(near.score).toBe(95);
    expect(near.reasons.some((r) => r.fact.includes('Mumbai Port'))).toBe(true);
  });

  it('drops stops inside port or anchorage zones and harbour craft', () => {
    expect(scoreEvent('loiter_at_sea', { minutes: 200 }, { ...ctx, inHarbour: true }).drop).toMatch(/port or anchorage/);
    expect(scoreEvent('rendezvous', { minutes: 90 }, { ...ctx, otherShipType: 52 }).drop).toMatch(/harbour craft/);
    expect(scoreEvent('dark_gap', { silent_minutes: 90 }, { ...ctx, inHarbour: true }).drop).toBeNull();
  });

  it('scores fishing boats loitering lower and tanker meetings higher', () => {
    const cargo = scoreEvent('loiter_at_sea', { minutes: 180 }, ctx).score;
    const fishing = scoreEvent('loiter_at_sea', { minutes: 180 }, { ...ctx, shipType: 30 }).score;
    expect(fishing).toBeLessThan(cargo);
    const tanker = scoreEvent('rendezvous', { minutes: 90 }, { ...ctx, otherShipType: 84 }).score;
    expect(tanker).toBeGreaterThan(scoreEvent('rendezvous', { minutes: 90 }, ctx).score);
  });
});
