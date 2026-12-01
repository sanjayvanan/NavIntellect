import { distanceM } from '../watch/detectors.js';

/**
 * Where a simulated ship is at a given time. Pure: the ingestor uses it to send reports, the API to
 * show progress. A voyage is a straight line from `from` to `to` at a constant speed, with at most
 * one event on the way (after `eventAtMin` minutes of sailing, lasting `eventMin` minutes):
 *   stop   stopped (0.2 kn, under way, not anchored) and the voyage resumes afterwards
 *   dark   keeps sailing but sends no reports
 *   spoof  every other report is placed about 55 km north (one MMSI in two places)
 * At the end the ship reports itself moored and the simulation is finished.
 */

export interface Voyage {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  speedKn: number;
  eventKind: 'none' | 'stop' | 'dark' | 'spoof';
  eventAtMin: number;
  eventMin: number;
  startedAt: number; // epoch ms
}

export interface VoyageState {
  lat: number;
  lon: number;
  sog: number;
  cog: number;
  navStatus: number; // 0 under way, 5 moored
  /** false while the ship is dark (no report should be sent). */
  reports: boolean;
  /** Spoofing: the report should be shifted (the caller alternates). */
  spoofing: boolean;
  /** 0..1 of the distance sailed. */
  progress: number;
  done: boolean;
  phase: 'sailing' | 'stopped' | 'dark' | 'spoofing' | 'arrived';
  /** Minutes until the voyage ends (including the event). */
  minutesLeft: number;
}

/** Minutes of sailing for the whole route. */
export const sailingMinutes = (v: Pick<Voyage, 'fromLat' | 'fromLon' | 'toLat' | 'toLon' | 'speedKn'>) =>
  (distanceM(v.fromLat, v.fromLon, v.toLat, v.toLon) / 1852 / v.speedKn) * 60;

export function bearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
  const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
  return ((Math.atan2(y, x) / r) + 360) % 360;
}

/** Straight line in lat/lon (fine for test routes of up to a few hundred km). */
export const along = (v: Pick<Voyage, 'fromLat' | 'fromLon' | 'toLat' | 'toLon'>, f: number) => ({
  lat: v.fromLat + (v.toLat - v.fromLat) * f,
  lon: v.fromLon + (v.toLon - v.fromLon) * f,
});

export function voyageAt(v: Voyage, nowMs: number): VoyageState {
  const total = sailingMinutes(v);
  const t = Math.max(0, (nowMs - v.startedAt) / 60_000);
  const cog = Math.round(bearing(v.fromLat, v.fromLon, v.toLat, v.toLon) * 10) / 10;
  const hasEvent = v.eventKind !== 'none' && v.eventMin > 0;
  const inEvent = hasEvent && t >= v.eventAtMin && t < v.eventAtMin + v.eventMin;

  // Sailing time so far: a stop pauses the clock, the other events do not.
  const sailed = v.eventKind === 'stop' && hasEvent ? (t < v.eventAtMin ? t : t < v.eventAtMin + v.eventMin ? v.eventAtMin : t - v.eventMin) : t;
  const f = total > 0 ? Math.min(1, sailed / total) : 1;
  const pos = along(v, f);
  const end = total + (v.eventKind === 'stop' && hasEvent ? v.eventMin : 0);
  const done = t >= end && !(inEvent && v.eventKind === 'stop');

  if (done) return { ...pos, sog: 0, cog, navStatus: 5, reports: true, spoofing: false, progress: 1, done: true, phase: 'arrived', minutesLeft: 0 };
  const stopped = inEvent && v.eventKind === 'stop';
  return {
    ...pos,
    sog: stopped ? 0.2 : v.speedKn,
    cog,
    navStatus: 0,
    reports: !(inEvent && v.eventKind === 'dark'),
    spoofing: inEvent && v.eventKind === 'spoof',
    progress: f,
    done: false,
    phase: stopped ? 'stopped' : inEvent ? (v.eventKind === 'dark' ? 'dark' : 'spoofing') : 'sailing',
    minutesLeft: Math.max(0, end - t),
  };
}

/** A point `km` to the side (right of the route direction) of a point on the route. */
export function sideways(v: Pick<Voyage, 'fromLat' | 'fromLon' | 'toLat' | 'toLon'>, lat: number, lon: number, km: number) {
  const b = ((bearing(v.fromLat, v.fromLon, v.toLat, v.toLon) + 90) * Math.PI) / 180;
  const dLat = (km / 111.2) * Math.cos(b);
  const dLon = (km / (111.2 * Math.max(0.05, Math.cos((lat * Math.PI) / 180)))) * Math.sin(b);
  return { lat: lat + dLat, lon: lon + dLon };
}
