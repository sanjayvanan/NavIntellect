import { describe, expect, it } from 'vitest';
import type { PositionMsg } from '../src/ingest/types.js';
import { buildScenario, type Scenario } from '../src/sim/scenario.js';
import { sailingMinutes, voyageAt } from '../src/sim/voyage.js';
import { distanceM, WatchEngine, type WatchType } from '../src/watch/detectors.js';

const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const route = { from: [15, 70] as [number, number], to: [15.5, 70.5] as [number, number] }; // ~77 km

const v = (extra: Partial<Parameters<typeof voyageAt>[0]> = {}) => ({
  fromLat: 15, fromLon: 70, toLat: 15.5, toLon: 70.5, speedKn: 12, eventKind: 'none' as const, eventAtMin: 0, eventMin: 0, startedAt: T0, ...extra,
});

describe('simulated voyage', () => {
  it('sails the straight line at the given speed and arrives moored', () => {
    const total = sailingMinutes(v());
    expect(total).toBeGreaterThan(200);
    expect(total).toBeLessThan(220);
    const half = voyageAt(v(), T0 + (total / 2) * MIN);
    expect(half.progress).toBeCloseTo(0.5, 2);
    expect(half).toMatchObject({ sog: 12, navStatus: 0, phase: 'sailing', done: false });
    const end = voyageAt(v(), T0 + (total + 1) * MIN);
    expect(end).toMatchObject({ lat: 15.5, lon: 70.5, sog: 0, navStatus: 5, done: true });
  });

  it('a stop pauses the voyage; dark keeps moving but sends nothing; spoof flags its reports', () => {
    const stop = v({ eventKind: 'stop', eventAtMin: 60, eventMin: 30 });
    const a = voyageAt(stop, T0 + 70 * MIN);
    const b = voyageAt(stop, T0 + 85 * MIN);
    expect(a).toMatchObject({ phase: 'stopped', sog: 0.2 });
    expect(distanceM(a.lat, a.lon, b.lat, b.lon)).toBeLessThan(1);
    expect(voyageAt(stop, T0 + 100 * MIN).progress).toBeCloseTo(voyageAt(v(), T0 + 70 * MIN).progress, 5);

    const dark = voyageAt(v({ eventKind: 'dark', eventAtMin: 60, eventMin: 30 }), T0 + 70 * MIN);
    expect(dark).toMatchObject({ reports: false, phase: 'dark' });
    expect(dark.progress).toBeCloseTo(voyageAt(v(), T0 + 70 * MIN).progress, 5);

    expect(voyageAt(v({ eventKind: 'spoof', eventAtMin: 60, eventMin: 30 }), T0 + 70 * MIN).spoofing).toBe(true);
  });
});

/** Runs a scenario the way the ingestor does (a report every 30 s) through the real AI watch detectors. */
function runThroughWatch(scenario: Scenario, minutes: number): Set<WatchType> {
  const ships = buildScenario({ name: 'SIM 001', shipType: 'cargo', ...route, speedKn: 12, intervalS: 30, scenario, minutes });
  const engine = new WatchEngine({ areas: [[[10, 65], [20, 75]]], warmupMinutes: 0 }, T0);
  const found = new Set<WatchType>();
  const flip = new Map<number, boolean>();
  for (let t = T0; t <= T0 + 6 * 60 * MIN; t += 30_000) {
    const batch: PositionMsg[] = [];
    ships.forEach((s, i) => {
      const st = voyageAt({ ...s, startedAt: T0 }, t);
      if (!st.reports) return;
      const f = st.spoofing ? !flip.get(i) : false;
      flip.set(i, f);
      batch.push({
        kind: 'position', mmsi: 999000001 + i, ts: new Date(t), lat: st.lat + (f ? 0.5 : 0), lon: st.lon, sog: st.sog, cog: st.cog,
        heading: null, rot: 0, navStatus: st.navStatus, msgType: 1, nameHint: s.name,
      });
    });
    for (const r of engine.observe(batch, t).raise) found.add(r.type);
    if ((t - T0) % MIN === 0) for (const r of engine.sweep(t).raise) found.add(r.type);
  }
  return found;
}

describe('simulator scenarios trip the AI watch rules they are meant to test', () => {
  it('a plain voyage raises nothing', () => {
    expect([...runThroughWatch('none', 0)]).toEqual([]);
  });
  it('stop for 130 min -> loitering at sea', () => {
    expect(runThroughWatch('stop', 130)).toContain('loiter_at_sea');
  });
  it('dark for 75 min with escorts -> went dark', () => {
    expect(runThroughWatch('dark', 75)).toContain('dark_gap');
  });
  it('spoof for 20 min -> one MMSI in two places', () => {
    expect(runThroughWatch('spoof', 20)).toContain('position_jump');
  });
  it('meet for 70 min -> meeting at sea', () => {
    expect(runThroughWatch('meet', 70)).toContain('rendezvous');
  });
  it('builds the extra ships each scenario needs', () => {
    const n = (s: Scenario) => buildScenario({ name: 'X', shipType: 'cargo', ...route, speedKn: 12, intervalS: 10, scenario: s, minutes: 30 }).length;
    expect([n('none'), n('stop'), n('dark'), n('spoof'), n('meet')]).toEqual([1, 1, 4, 1, 2]);
  });
});
