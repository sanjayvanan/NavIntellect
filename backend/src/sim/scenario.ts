import { distanceM } from '../watch/detectors.js';
import { along, sailingMinutes, sideways, type Voyage } from './voyage.js';

/**
 * Turns an admin's request ("a tanker from A to B at 12 kn that goes dark halfway for 75 min")
 * into the simulated ships to run. Some scenarios need more than one ship, because the AI watch
 * rules are about ships among other ships:
 *   none   one ship sailing A → B: tests the live map, tracks and zone alerts
 *   stop   stops halfway, under way (not anchored): tests "loitering at sea"
 *   dark   goes silent halfway, with 3 escort ships alongside still reporting: tests "went dark"
 *          (the rule only counts silence while ships nearby are still heard)
 *   spoof  halfway, every other report is ~55 km away: tests "one MMSI in two places"
 *   meet   a second ship (a tanker) comes alongside halfway and both stop: tests "meeting at sea"
 */

export const SHIP_TYPES = { cargo: 70, tanker: 80, passenger: 60, fishing: 30, tug: 52 } as const;
export type ShipTypeName = keyof typeof SHIP_TYPES;
export type Scenario = 'none' | 'stop' | 'dark' | 'spoof' | 'meet';

export interface ScenarioInput {
  name: string;
  shipType: ShipTypeName;
  from: [number, number]; // [lat, lon]
  to: [number, number];
  speedKn: number;
  intervalS: number;
  scenario: Scenario;
  /** How long the stop / silence / spoofing / meeting lasts. */
  minutes: number;
}

export interface SimShip extends Omit<Voyage, 'startedAt'> {
  role: 'main' | 'escort' | 'partner';
  name: string;
  shipType: number;
  intervalS: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function buildScenario(input: ScenarioInput): SimShip[] {
  const route = { fromLat: input.from[0], fromLon: input.from[1], toLat: input.to[0], toLon: input.to[1] };
  const total = sailingMinutes({ ...route, speedKn: input.speedKn });
  const half = total / 2;
  const base = { ...route, speedKn: input.speedKn, intervalS: input.intervalS };
  const eventKind = input.scenario === 'meet' ? 'stop' : input.scenario;
  const main: SimShip = {
    ...base,
    role: 'main',
    name: input.name,
    shipType: SHIP_TYPES[input.shipType],
    eventKind,
    eventAtMin: eventKind === 'none' ? 0 : half,
    eventMin: eventKind === 'none' ? 0 : input.minutes,
  };
  const ships = [main];

  if (input.scenario === 'dark') {
    // Escorts on parallel routes 3-7 km away, so the rule sees that the area is still heard.
    [3, -4, 7].forEach((km, i) => {
      const a = sideways(route, route.fromLat, route.fromLon, km);
      const b = sideways(route, route.toLat, route.toLon, km);
      ships.push({
        ...base, fromLat: a.lat, fromLon: a.lon, toLat: b.lat, toLon: b.lon, role: 'escort',
        name: `${input.name} E${i + 1}`, shipType: SHIP_TYPES.cargo, eventKind: 'none', eventAtMin: 0, eventMin: 0,
      });
    });
  }

  if (input.scenario === 'meet') {
    // The partner reaches a point 200 m beside the main ship's halfway point when the main ship
    // stops there, then both stay stopped for `minutes`.
    const mid = along(route, 0.5);
    const meet = sideways(route, mid.lat, mid.lon, 0.2);
    const km = clamp((input.speedKn * 1.852 * half) / 60, 1, 15);
    const start = sideways(route, meet.lat, meet.lon, -km);
    const partnerRoute = { fromLat: start.lat, fromLon: start.lon, toLat: meet.lat, toLon: meet.lon };
    const speed = clamp(distanceM(start.lat, start.lon, meet.lat, meet.lon) / 1852 / Math.max(half / 60, 1 / 60), 1, 40);
    ships.push({
      ...partnerRoute, speedKn: speed, intervalS: input.intervalS, role: 'partner', name: `${input.name} B`,
      shipType: SHIP_TYPES.tanker, eventKind: 'stop', eventAtMin: sailingMinutes({ ...partnerRoute, speedKn: speed }), eventMin: input.minutes,
    });
  }
  return ships;
}
