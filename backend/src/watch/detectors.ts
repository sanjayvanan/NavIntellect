import type { PositionMsg } from '../ingest/types.js';

/**
 * AI watch detectors (docs/AI_WATCH.md). Plain rules over the live AIS feed: they decide what is
 * flagged, cheaply and repeatably, with no AI involved. Gemini only explains an event later, when a
 * user asks. State is kept in memory, per ship, and only for ships inside the watch areas:
 *
 *  - position_jump  one MMSI reports positions further apart than any ship can sail, twice in an hour
 *  - dark_gap       a moving ship that was heard regularly goes silent, while ships near it are still heard
 *  - dark_jump      a silent ship reappears further away than it could have sailed
 *  - loiter_at_sea  under 2 kn within 1 km for 2 h, not reporting "at anchor" or "moored"
 *  - rendezvous     two slow ships within 500 m of each other for 1 h, away from crowds
 *
 * Time comes from the AIS reports for each ship's history and from `now` for silences. A restart
 * forgets everything, and nothing is flagged during a short warm-up after it.
 */

export type WatchType = 'position_jump' | 'dark_gap' | 'dark_jump' | 'loiter_at_sea' | 'rendezvous';
export const WATCH_TYPES: readonly WatchType[] = ['position_jump', 'dark_gap', 'dark_jump', 'loiter_at_sea', 'rendezvous'];

export type Facts = Record<string, number | string | boolean | null>;

/** A new event, or fresh facts for one still going on (same type, ship and other ship). */
export interface WatchRaise {
  type: WatchType;
  mmsi: number;
  other: number | null;
  lat: number;
  lon: number;
  startedAt: Date;
  facts: Facts;
  /** Over as soon as it is seen (a dark_jump): stored already ended. */
  oneOff?: boolean;
}

/** The behaviour stopped (ship heard again, moved on, ships parted). */
export interface WatchEnd {
  type: WatchType;
  mmsi: number;
  other: number | null;
  facts: Facts;
}

export interface WatchOutput {
  raise: WatchRaise[];
  end: WatchEnd[];
}

/** [[lat, lon], [lat, lon]] corners, the same format as AIS_BBOXES. */
export type LatLonBox = [[number, number], [number, number]];

export interface WatchSettings {
  areas: LatLonBox[];
  warmupMinutes: number;
  darkMinutes: number;
  jumpKnots: number;
  jumpKm: number;
  slowKnots: number;
  loiterMinutes: number;
  loiterRadiusM: number;
  meetMeters: number;
  meetMinutes: number;
  /** Most ships tracked at once (memory bound). */
  maxShips: number;
}

export const DEFAULT_SETTINGS: Omit<WatchSettings, 'areas'> = {
  warmupMinutes: 10,
  darkMinutes: 60,
  jumpKnots: 60,
  jumpKm: 5,
  slowKnots: 2,
  loiterMinutes: 120,
  loiterRadiusM: 1000,
  meetMeters: 500,
  meetMinutes: 60,
  maxShips: 100_000,
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const KNOT = 1852 / 3600; // m/s
/** Ships are tracked this far beyond a watch area, so one sailing out is not taken for one gone silent. */
const PAD_DEG = 0.5;
const CELL_DEG = 0.05;
/** Navigational status "at anchor" and "moored". */
const PARKED = new Set([1, 5]);
/** A dark ship counts only if this many other ships near it were heard during its silence... */
const DARK_NEIGHBOURS = 3;
const DARK_NEIGHBOUR_M = 20_000;
/** ...and only if it had been heard regularly before: this many reports over at least half an hour. */
const REGULAR_REPORTS = 6;
/** More slow ships than this within 1 km looks like an anchorage, not a meeting. */
const CROWD = 3;
/** Ongoing events get fresh facts (longer silence, longer stop) this often. */
const REFRESH_MS = 30 * MIN;

export function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r;
  const dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

const round = (v: number, d = 0) => Math.round(v * 10 ** d) / 10 ** d;

interface Slow {
  since: number;
  last: number;
  lat: number;
  lon: number;
}

interface Ship {
  mmsi: number;
  lat: number;
  lon: number;
  t: number;
  sog: number | null;
  nav: number | null;
  cell: string;
  inArea: boolean;
  /** Report times in the hour before the latest one. */
  recent: number[];
  /** Times of impossible jumps in the last hour. */
  jumps: number[];
  maxJumpKnots: number;
  slow: Slow | null;
  dark: { since: number; refreshed: number } | null;
  /** Most other ships heard near it so far during its current silence (neighbours sail away). */
  heardNear: number;
  jumpOpen: { refreshed: number } | null;
  loiter: { refreshed: number } | null;
}

interface Pair {
  since: number;
  last: number;
  open: boolean;
  refreshed: number;
}

export class WatchEngine {
  settings: WatchSettings;
  private readonly ships = new Map<number, Ship>();
  private readonly cells = new Map<string, Set<number>>();
  private readonly pairs = new Map<string, Pair>();
  /** Messages received in the watch areas, per minute: tells our own outages from a ship's silence. */
  private readonly heard = new Map<number, number>();
  private readonly startedAt: number;

  constructor(settings: Partial<WatchSettings> & { areas: LatLonBox[] }, now = Date.now()) {
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.startedAt = now;
  }

  /** New thresholds (an admin changed them); state is kept. Changing the areas needs a new engine. */
  update(settings: Partial<Omit<WatchSettings, 'areas'>>) {
    this.settings = { ...this.settings, ...settings, areas: this.settings.areas };
  }

  // ---------------------------------------------------------------- areas and the spatial index

  private inBoxes(lat: number, lon: number, pad: number): boolean {
    return this.settings.areas.some(([[la1, lo1], [la2, lo2]]) => {
      const [s, n] = la1 < la2 ? [la1, la2] : [la2, la1];
      const [w, e] = lo1 < lo2 ? [lo1, lo2] : [lo2, lo1];
      return lat >= s - pad && lat <= n + pad && lon >= w - pad && lon <= e + pad;
    });
  }

  private cellOf(lat: number, lon: number) {
    return `${Math.floor(lat / CELL_DEG)}:${Math.floor(lon / CELL_DEG)}`;
  }

  private place(s: Ship) {
    const cell = this.cellOf(s.lat, s.lon);
    if (cell === s.cell) return;
    this.cells.get(s.cell)?.delete(s.mmsi);
    let set = this.cells.get(cell);
    if (!set) this.cells.set(cell, (set = new Set()));
    set.add(s.mmsi);
    s.cell = cell;
  }

  private forget(s: Ship) {
    const set = this.cells.get(s.cell);
    set?.delete(s.mmsi);
    if (set && !set.size) this.cells.delete(s.cell);
    this.ships.delete(s.mmsi);
  }

  /** Ships within `radiusM` of a point (the ship itself excluded). */
  private near(lat: number, lon: number, radiusM: number, except: number): Ship[] {
    const dLat = Math.ceil(radiusM / 111_000 / CELL_DEG);
    const dLon = Math.min(60, Math.ceil(radiusM / (111_000 * Math.max(0.05, Math.cos((lat * Math.PI) / 180))) / CELL_DEG));
    const ci = Math.floor(lat / CELL_DEG);
    const cj = Math.floor(lon / CELL_DEG);
    const out: Ship[] = [];
    for (let i = ci - dLat; i <= ci + dLat; i++) {
      for (let j = cj - dLon; j <= cj + dLon; j++) {
        const set = this.cells.get(`${i}:${j}`);
        if (!set) continue;
        for (const m of set) {
          if (m === except) continue;
          const o = this.ships.get(m);
          if (o && distanceM(lat, lon, o.lat, o.lon) <= radiusM) out.push(o);
        }
      }
    }
    return out;
  }

  private slowNow(s: Ship, now: number) {
    return s.slow !== null && now - s.slow.last <= 15 * MIN;
  }

  private ready(now: number) {
    return now - this.startedAt >= this.settings.warmupMinutes * MIN;
  }

  /** Every 10-minute slot between two times had messages from the watch areas (our feed was up). */
  private feedUp(from: number, to: number) {
    for (let slot = Math.floor(from / MIN); slot + 10 <= Math.floor(to / MIN); slot += 10) {
      let any = false;
      for (let m = slot; m < slot + 10 && !any; m++) any = (this.heard.get(m) ?? 0) > 0;
      if (!any) return false;
    }
    return true;
  }

  // ---------------------------------------------------------------- live reports

  /** Feed one batch of position reports (any order). */
  observe(positions: readonly PositionMsg[], now = Date.now()): WatchOutput {
    const out: WatchOutput = { raise: [], end: [] };
    const st = this.settings;
    const sorted = [...positions].sort((a, b) => a.ts.getTime() - b.ts.getTime());
    for (const p of sorted) {
      if (!this.inBoxes(p.lat, p.lon, PAD_DEG)) continue;
      const t = p.ts.getTime();
      const minute = Math.floor(now / MIN);
      this.heard.set(minute, (this.heard.get(minute) ?? 0) + 1);
      const inArea = this.inBoxes(p.lat, p.lon, 0);

      let s = this.ships.get(p.mmsi);
      if (!s) {
        if (this.ships.size >= st.maxShips) continue;
        s = {
          mmsi: p.mmsi, lat: p.lat, lon: p.lon, t, sog: p.sog, nav: p.navStatus, cell: '', inArea,
          recent: [t], jumps: [], maxJumpKnots: 0, slow: null, dark: null, heardNear: 0, jumpOpen: null, loiter: null,
        };
        this.ships.set(p.mmsi, s);
        this.place(s);
        this.trackSlow(s, p, t, now, out);
        continue;
      }
      if (t <= s.t) continue; // duplicate or out of order

      const dt = t - s.t;
      const moved = distanceM(s.lat, s.lon, p.lat, p.lon);
      const knots = moved / (dt / 1000) / KNOT;
      const counts = (s.inArea || inArea) && this.ready(now);

      // Heard again after a silence.
      if (s.dark) {
        out.end.push({
          type: 'dark_gap', mmsi: s.mmsi, other: null,
          facts: { heard_again: true, silent_minutes: round(dt / MIN), moved_km: round(moved / 1000, 1), reappeared_lat: round(p.lat, 4), reappeared_lon: round(p.lon, 4) },
        });
        s.dark = null;
      }

      if (dt >= st.darkMinutes * MIN) {
        // Reappeared further than it could have sailed while silent.
        const limit = Math.max(30, (s.sog ?? 0) * 1.5 + 10);
        if (counts && moved > st.jumpKm * 1000 && knots > limit) {
          out.raise.push({
            type: 'dark_jump', mmsi: s.mmsi, other: null, lat: p.lat, lon: p.lon, startedAt: new Date(s.t), oneOff: true,
            facts: {
              silent_minutes: round(dt / MIN), moved_km: round(moved / 1000, 1), implied_knots: round(knots),
              speed_before_kn: s.sog === null ? null : round(s.sog, 1), plausible_max_kn: round(limit),
              from_lat: round(s.lat, 4), from_lon: round(s.lon, 4),
            },
          });
        }
      } else if (dt >= 10_000 && moved > st.jumpKm * 1000 && knots > st.jumpKnots) {
        // An impossible jump between two reports close in time.
        s.jumps = s.jumps.filter((j) => j > t - HOUR);
        s.jumps.push(t);
        s.maxJumpKnots = Math.max(s.maxJumpKnots, knots);
        if (counts && s.jumps.length >= 2 && (!s.jumpOpen || now - s.jumpOpen.refreshed >= 5 * MIN)) {
          out.raise.push({
            type: 'position_jump', mmsi: s.mmsi, other: null, lat: p.lat, lon: p.lon, startedAt: new Date(s.jumps[0]!),
            facts: {
              jumps_last_hour: s.jumps.length, last_jump_km: round(moved / 1000, 1), last_jump_seconds: round(dt / 1000),
              max_implied_knots: round(s.maxJumpKnots), from_lat: round(s.lat, 4), from_lon: round(s.lon, 4),
            },
          });
          s.jumpOpen = { refreshed: now };
        }
      }

      s.heardNear = 0;
      s.recent = s.recent.filter((r) => r >= t - HOUR);
      if (s.recent.length < 60) s.recent.push(t);
      s.lat = p.lat;
      s.lon = p.lon;
      s.t = t;
      s.sog = p.sog;
      s.nav = p.navStatus ?? s.nav;
      s.inArea = inArea;
      this.place(s);
      this.trackSlow(s, p, t, now, out);
    }
    return out;
  }

  /** Slow runs and loitering, for one report already applied to `s`. */
  private trackSlow(s: Ship, p: PositionMsg, t: number, now: number, out: WatchOutput) {
    const st = this.settings;
    const parked = s.nav !== null && PARKED.has(s.nav);
    const slow = p.sog !== null && p.sog < st.slowKnots && !parked;
    const endLoiter = (why: string) => {
      if (s.loiter && s.slow) {
        out.end.push({ type: 'loiter_at_sea', mmsi: s.mmsi, other: null, facts: { ended_because: why, minutes: round((s.slow.last - s.slow.since) / MIN) } });
      }
      s.loiter = null;
    };
    if (!slow) {
      if (s.slow) endLoiter(parked ? 'reported at anchor or moored' : 'moving again');
      s.slow = null;
      return;
    }
    if (!s.slow || t - s.slow.last > 30 * MIN || distanceM(s.slow.lat, s.slow.lon, p.lat, p.lon) > st.loiterRadiusM) {
      if (s.slow) endLoiter(t - s.slow.last > 30 * MIN ? 'not heard for 30 min' : 'moved more than 1 km');
      s.slow = { since: t, last: t, lat: p.lat, lon: p.lon };
      return;
    }
    s.slow.last = t;
    const minutes = (s.slow.last - s.slow.since) / MIN;
    if (minutes < st.loiterMinutes || !s.inArea || !this.ready(now)) return;
    if (s.loiter && now - s.loiter.refreshed < REFRESH_MS) return;
    const crowd = this.near(p.lat, p.lon, 1000, s.mmsi).filter((o) => this.slowNow(o, now)).length;
    if (crowd > CROWD) return; // an anchorage, most likely
    out.raise.push({
      type: 'loiter_at_sea', mmsi: s.mmsi, other: null, lat: s.slow.lat, lon: s.slow.lon, startedAt: new Date(s.slow.since),
      facts: {
        minutes: round(minutes), within_m: st.loiterRadiusM, speed_kn: round(p.sog ?? 0, 1),
        nav_status: s.nav, slow_ships_within_1km: crowd,
      },
    });
    s.loiter = { refreshed: now };
  }

  // ---------------------------------------------------------------- every minute

  /** Silences and meetings: run about once a minute. */
  sweep(now = Date.now()): WatchOutput {
    const out: WatchOutput = { raise: [], end: [] };
    const st = this.settings;
    const ready = this.ready(now);

    for (const m of this.heard.keys()) if (m < Math.floor((now - 6 * HOUR) / MIN)) this.heard.delete(m);

    for (const s of [...this.ships.values()]) {
      const silent = now - s.t;
      if (silent > 24 * HOUR) {
        if (s.dark) out.end.push({ type: 'dark_gap', mmsi: s.mmsi, other: null, facts: { heard_again: false, silent_minutes: round(silent / MIN) } });
        if (s.jumpOpen) out.end.push({ type: 'position_jump', mmsi: s.mmsi, other: null, facts: { ended_because: 'not heard for a day' } });
        this.forget(s);
        continue;
      }
      if (s.jumpOpen && (s.jumps.at(-1) ?? 0) < now - 2 * HOUR) {
        out.end.push({ type: 'position_jump', mmsi: s.mmsi, other: null, facts: { ended_because: 'no jumps for 2 h' } });
        s.jumpOpen = null;
        s.jumps = [];
        s.maxJumpKnots = 0;
      }
      // During a silence, keep the most ships heard near it after it went quiet: by the time the
      // silence is long enough to flag, ships that were sailing beside it may have moved on.
      if (silent >= 10 * MIN && !s.dark && s.inArea && (s.sog ?? 0) >= st.slowKnots) {
        const near = this.near(s.lat, s.lon, DARK_NEIGHBOUR_M, s.mmsi).filter((o) => o.t > s.t + 10 * MIN).length;
        s.heardNear = Math.max(s.heardNear, near);
      }
      if (silent < st.darkMinutes * MIN || !s.inArea || !ready) continue;
      if (s.dark) {
        if (now - s.dark.refreshed >= REFRESH_MS) {
          out.raise.push({ type: 'dark_gap', mmsi: s.mmsi, other: null, lat: s.lat, lon: s.lon, startedAt: new Date(s.t), facts: { silent_minutes: round(silent / MIN) } });
          s.dark.refreshed = now;
        }
        continue;
      }
      const moving = (s.sog ?? 0) >= st.slowKnots;
      const regular = s.recent.length >= REGULAR_REPORTS && s.t - s.recent[0]! >= 30 * MIN;
      if (!moving || !regular) continue;
      const heardNear = Math.max(s.heardNear, this.near(s.lat, s.lon, DARK_NEIGHBOUR_M, s.mmsi).filter((o) => o.t > s.t + 10 * MIN).length);
      if (heardNear < DARK_NEIGHBOURS || !this.feedUp(s.t + 10 * MIN, now)) continue;
      out.raise.push({
        type: 'dark_gap', mmsi: s.mmsi, other: null, lat: s.lat, lon: s.lon, startedAt: new Date(s.t),
        facts: {
          silent_minutes: round(silent / MIN), last_speed_kn: round(s.sog ?? 0, 1), ships_heard_within_20km: heardNear,
          reports_in_hour_before: s.recent.length,
        },
      });
      s.dark = { since: s.t, refreshed: now };
    }

    // Meetings: pairs of slow ships close together, away from crowds.
    const seen = new Set<string>();
    for (const a of this.ships.values()) {
      if (!this.slowNow(a, now) || !a.inArea) continue;
      const close = this.near(a.lat, a.lon, 1000, a.mmsi).filter((o) => this.slowNow(o, now));
      if (close.length > CROWD) continue;
      for (const b of close) {
        if (b.mmsi < a.mmsi) continue; // each pair once, lower MMSI first
        const d = distanceM(a.lat, a.lon, b.lat, b.lon);
        if (d > st.meetMeters) continue;
        const key = `${a.mmsi}:${b.mmsi}`;
        seen.add(key);
        let pair = this.pairs.get(key);
        if (!pair) this.pairs.set(key, (pair = { since: now, last: now, open: false, refreshed: 0 }));
        pair.last = now;
        const minutes = (now - pair.since) / MIN;
        if (!ready || minutes < st.meetMinutes || (pair.open && now - pair.refreshed < REFRESH_MS)) continue;
        out.raise.push({
          type: 'rendezvous', mmsi: a.mmsi, other: b.mmsi, lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2, startedAt: new Date(pair.since),
          facts: {
            minutes: round(minutes), distance_m: round(d), speed_kn: round(a.sog ?? 0, 1), other_speed_kn: round(b.sog ?? 0, 1),
            slow_ships_within_1km: close.length,
          },
        });
        pair.open = true;
        pair.refreshed = now;
      }
    }
    for (const [key, pair] of this.pairs) {
      if (seen.has(key) || now - pair.last <= 20 * MIN) continue;
      if (pair.open) {
        const [a, b] = key.split(':').map(Number) as [number, number];
        out.end.push({ type: 'rendezvous', mmsi: a, other: b, facts: { ended_because: 'ships apart or moving', minutes: round((pair.last - pair.since) / MIN) } });
      }
      this.pairs.delete(key);
    }
    return out;
  }

  /** For the status line in the UI. */
  status(now = Date.now()) {
    let ongoing = 0;
    for (const s of this.ships.values()) ongoing += Number(Boolean(s.dark)) + Number(Boolean(s.loiter)) + Number(Boolean(s.jumpOpen));
    for (const p of this.pairs.values()) ongoing += Number(p.open);
    const lastMinute = Math.floor(now / MIN);
    let perMin = 0;
    for (let m = lastMinute - 5; m < lastMinute; m++) perMin += this.heard.get(m) ?? 0;
    return {
      ships_tracked: this.ships.size,
      ongoing,
      messages_per_minute: Math.round(perMin / 5),
      warming_up: !this.ready(now),
      started_at: new Date(this.startedAt).toISOString(),
    };
  }
}
