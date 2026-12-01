import { pool } from '../db/pool.js';
import type { AisMsg } from '../ingest/types.js';
import { shipTypeLabel } from '../shared/shipTypes.js';
import { logger } from '../shared/logger.js';
import { voyageAt, type Voyage } from './voyage.js';

/**
 * Runs the simulations an admin started (table `simulations`) inside the ingestor: every ship sends
 * position reports at its interval and static data (name, type) every few minutes, pushed into the
 * same batcher as live AIS. So a simulated ship is written, shown on the map, checked against zones
 * and watched by the AI watch exactly like a real one. Stopping or removing happens in the API; this
 * notices within 3 seconds.
 */

interface SimRow {
  id: string;
  mmsi: number;
  name: string;
  ship_type: number;
  from_lat: number;
  from_lon: number;
  to_lat: number;
  to_lon: number;
  speed_kn: number;
  interval_s: number;
  event_kind: Voyage['eventKind'];
  event_at_min: number;
  event_min: number;
  started_at: Date;
}

export const toVoyage = (r: SimRow): Voyage => ({
  fromLat: r.from_lat, fromLon: r.from_lon, toLat: r.to_lat, toLon: r.to_lon, speedKn: Number(r.speed_kn),
  eventKind: r.event_kind, eventAtMin: Number(r.event_at_min), eventMin: Number(r.event_min), startedAt: r.started_at.getTime(),
});

const STATIC_EVERY_MS = 6 * 60_000;
const SPOOF_DEG = 0.5; // ~55 km north

export function startSimulator(push: (...msgs: AisMsg[]) => void) {
  let sims: SimRow[] = [];
  const sent = new Map<number, { report: number; static: number; flip: boolean }>();

  const load = async () => {
    try {
      const { rows } = await pool.query<SimRow>(
        `SELECT id, mmsi, name, ship_type, from_lat, from_lon, to_lat, to_lon, speed_kn, interval_s,
                event_kind, event_at_min, event_min, started_at
         FROM simulations WHERE finished_at IS NULL AND stopped_at IS NULL`,
      );
      sims = rows;
      const live = new Set(rows.map((r) => r.mmsi));
      for (const m of sent.keys()) if (!live.has(m)) sent.delete(m);
    } catch (err) {
      // Table missing before migration 018, or the database is down: try again later.
      logger.debug({ err: (err as Error).message }, 'simulator: could not load simulations');
    }
  };

  const tick = () => {
    const now = Date.now();
    for (const s of sims) {
      const st = voyageAt(toVoyage(s), now);
      const last = sent.get(s.mmsi) ?? { report: 0, static: 0, flip: false };
      if (now - last.report < s.interval_s * 1000 && !st.done) continue;
      const msgs: AisMsg[] = [];
      if (now - last.static >= STATIC_EVERY_MS) {
        msgs.push({
          kind: 'static', mmsi: s.mmsi, ts: new Date(now), msgType: 5, name: s.name, callsign: 'SIMTEST',
          shipType: s.ship_type, shipTypeLabel: shipTypeLabel(s.ship_type), destination: 'SIMULATION', dimA: 120, dimB: 30, dimC: 12, dimD: 12,
        });
        last.static = now;
      }
      last.report = now;
      if (st.reports) {
        last.flip = st.spoofing ? !last.flip : false;
        msgs.push({
          kind: 'position', mmsi: s.mmsi, ts: new Date(now), lat: st.lat + (last.flip ? SPOOF_DEG : 0), lon: st.lon,
          sog: st.sog, cog: st.cog, heading: Math.round(st.cog), rot: 0, navStatus: st.navStatus, msgType: 1, nameHint: s.name,
        });
      }
      sent.set(s.mmsi, last);
      if (msgs.length) push(...msgs);
      if (st.done) {
        sims = sims.filter((x) => x.id !== s.id);
        pool
          .query(`UPDATE simulations SET finished_at = now() WHERE id = $1 AND finished_at IS NULL`, [s.id])
          .then(() => logger.info({ mmsi: s.mmsi, name: s.name }, 'simulated ship arrived'))
          .catch((err) => logger.warn({ err: (err as Error).message }, 'simulator: could not mark finished'));
      }
    }
  };

  void load();
  const loadTimer = setInterval(() => void load(), 3000);
  const tickTimer = setInterval(() => {
    try {
      tick();
    } catch (err) {
      logger.error({ err }, 'simulator tick failed');
    }
  }, 1000);
  return () => {
    clearInterval(loadTimer);
    clearInterval(tickTimer);
  };
}
