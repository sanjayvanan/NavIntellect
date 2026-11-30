import type { Facts, WatchType } from './detectors.js';

/**
 * Score (0-100) of a watch event, built from named facts so it can always be explained without AI:
 * every point added or taken away is listed with the fact behind it. Also drops events that are
 * almost always innocent (harbour craft, ships inside a port or anchorage zone).
 */

export interface Reason {
  fact: string;
  points: number;
}

/** What the database knows around an event (filled in by store.ts). */
export interface EventContext {
  shipType: number | null;
  otherShipType?: number | null;
  /** Inside a shared port or anchorage zone. */
  inHarbour: boolean;
  /** Name of a shared restricted zone within 5 km, if any. */
  nearRestricted: string | null;
}

export type Scored = { score: number; reasons: Reason[]; drop: null } | { score: 0; reasons: []; drop: string };

const FISHING = 30;
const isTanker = (t: number | null | undefined) => t != null && t >= 80 && t <= 89;
/** Towing, pilots, search and rescue, tugs, port tenders, law enforcement: slow and close to others by trade. */
const HARBOUR_CRAFT = new Set([31, 32, 50, 51, 52, 53, 55]);

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function scoreEvent(type: WatchType, facts: Facts, ctx: EventContext): Scored {
  const stopped = type === 'loiter_at_sea' || type === 'rendezvous';
  if (stopped && ctx.inHarbour) return { score: 0, reasons: [], drop: 'inside a port or anchorage zone' };
  if (stopped && (HARBOUR_CRAFT.has(ctx.shipType ?? -1) || HARBOUR_CRAFT.has(ctx.otherShipType ?? -1))) {
    return { score: 0, reasons: [], drop: 'harbour craft (tug, pilot, tender, rescue or patrol)' };
  }

  const reasons: Reason[] = [];
  const add = (fact: string, points: number) => {
    if (points) reasons.push({ fact, points: Math.round(points) });
  };

  switch (type) {
    case 'position_jump': {
      const jumps = num(facts.jumps_last_hour);
      add('One MMSI reported positions further apart than a ship can sail', 35);
      add(`${jumps} impossible jumps in the last hour`, Math.min(25, (jumps - 2) * 8));
      if (num(facts.max_implied_knots) > 200) add(`Implied speed over 200 kn (${num(facts.max_implied_knots)} kn)`, 10);
      break;
    }
    case 'dark_gap': {
      const minutes = num(facts.silent_minutes);
      add('A moving ship that was heard regularly went silent', 40);
      add(`Silent for ${minutes} min`, Math.min(25, (minutes - 60) / 6));
      const near = num(facts.ships_heard_within_20km);
      if (near) add(`${near} other ships within 20 km were still heard`, Math.min(15, near * 2));
      if (num(facts.last_speed_kn) >= 8) add(`Was under way at ${num(facts.last_speed_kn)} kn`, 5);
      break;
    }
    case 'dark_jump': {
      const over = num(facts.implied_knots) - num(facts.plausible_max_kn);
      add('Reappeared further away than it could have sailed while silent', 50);
      add(`Implied ${num(facts.implied_knots)} kn over ${num(facts.moved_km)} km`, Math.min(30, over / 2));
      break;
    }
    case 'loiter_at_sea': {
      const minutes = num(facts.minutes);
      add('Under 2 kn within 1 km, not reporting at anchor or moored', 30);
      add(`Stopped for ${minutes} min`, Math.min(20, (minutes - 120) / 9));
      if (ctx.shipType === FISHING) add('Fishing vessels often work slowly in one place', -15);
      break;
    }
    case 'rendezvous': {
      const minutes = num(facts.minutes);
      add('Two slow ships within 500 m, away from crowds', 45);
      add(`Together for ${minutes} min`, Math.min(25, (minutes - 60) / 6));
      if (isTanker(ctx.shipType) || isTanker(ctx.otherShipType)) add('A tanker is involved (ship-to-ship transfers are mostly between tankers)', 10);
      if (ctx.shipType === FISHING || ctx.otherShipType === FISHING) add('A fishing vessel is involved (often work in pairs)', -10);
      break;
    }
  }
  if (ctx.nearRestricted) add(`Within 5 km of the restricted zone "${ctx.nearRestricted}"`, 15);

  const score = Math.max(0, Math.min(100, reasons.reduce((s, r) => s + r.points, 0)));
  return { score, reasons, drop: null };
}
