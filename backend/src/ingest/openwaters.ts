import type { FeedProtocol } from './feedSocket.js';

/**
 * Open Waters AIS (https://openwaters.io/ais/): an open network of volunteer receivers and
 * government feeds, streamed over a WebSocket. It works without an account (the anonymous tier),
 * and a free personal token raises the limits; the tier's limits arrive in the first frame.
 *
 *   -> { type: 'subscribe', bbox: [[minLat, minLon, maxLat, maxLon], ...], snapshot: true }
 *   <- { type: 'welcome', role, limits: { area (sq. degrees), rate (messages/s), ... } }
 *   <- { type: 'event', mmsi, msg_type, time, lat, lon, message: { ...decoded AIS... } }
 *   <- { type: 'error', error }
 *
 * `message` uses the same field names as aisstream.io did, so an event is rewrapped as an
 * aisstream envelope and goes through the same normalizer as before.
 */

export const OPENWATERS_URL = 'wss://ais.openwaters.io/v1/stream';
export const OPENWATERS_CREDIT = 'Open Waters AIS (openwaters.io/ais) and its sources';

/** [[lat, lon], [lat, lon]] corners, in either order (the app's box shape, like AIS_BBOXES). */
export type Box = [[number, number], [number, number]];

/** What the source told us about this connection (shown in the admin dashboard). */
export interface FeedTier {
  /** "anonymous", "personal", "contributor", or a paid plan's role. */
  role: string | null;
  /** Most square degrees that can be subscribed; null = no limit. */
  areaLimit: number | null;
  /** Messages a second before the source thins the stream; null = no limit. */
  rateLimit: number | null;
  /** Square degrees asked for by the admin's areas, and what was actually subscribed. */
  areaRequested: number;
  areaUsed: number;
  /** The boxes subscribed, after fitting them to the limit. */
  boxes: Box[];
}

const norm = ([[a, b], [c, d]]: Box) => ({ south: Math.min(a, c), north: Math.max(a, c), west: Math.min(b, d), east: Math.max(b, d) });

/** Area of a box in square degrees, as the source counts it (a 10° x 10° box is 100). */
export const boxArea = (box: Box): number => {
  const b = norm(box);
  return (b.north - b.south) * (b.east - b.west);
};

/**
 * The boxes that fit in `limit` square degrees: taken in order while they fit; the first that
 * does not is shrunk about its centre (same shape) to what is left, and the rest are dropped.
 * So the admin's first area always wins, and nothing is refused by the source.
 */
export function fitBoxes(boxes: Box[], limit: number | null): Box[] {
  if (limit == null) return boxes;
  const out: Box[] = [];
  let left = limit;
  for (const box of boxes) {
    const area = boxArea(box);
    if (area <= 0) continue;
    if (area <= left + 1e-9) {
      out.push(box);
      left -= area;
      continue;
    }
    if (left >= 1) {
      const b = norm(box);
      const k = Math.sqrt((left * 0.999) / area); // a hair inside the limit: rounding must not tip it over
      const lat = (b.south + b.north) / 2;
      const lon = (b.west + b.east) / 2;
      const h = ((b.north - b.south) * k) / 2;
      const w = ((b.east - b.west) * k) / 2;
      const r = (n: number) => Math.round(n * 1000) / 1000;
      out.push([[r(lat - h), r(lon - w)], [r(lat + h), r(lon + w)]]);
    }
    break;
  }
  return out;
}

/** An Open Waters event as the aisstream.io envelope that ingest/normalize.ts reads. */
export function eventToEnvelope(ev: Record<string, unknown>): unknown | null {
  const type = ev.msg_type;
  if (typeof type !== 'string' || typeof ev.message !== 'object' || ev.message === null) return null;
  return {
    MessageType: type,
    // position_at: lat/lon are from an earlier report (a static message placed on the map), so
    // they must not be stored as a position heard at this message's time.
    MetaData: { MMSI: ev.mmsi, ShipName: '', ...(ev.position_at ? {} : { latitude: ev.lat, longitude: ev.lon }), time_utc: ev.time },
    Message: { [type]: ev.message },
  };
}

const ERROR_HELP: Record<string, string> = {
  'bbox not allowed for this key': 'The area asked for is larger than this access level allows. Make the live feed areas smaller, or add a free Open Waters token (AIS_API_KEY) for a larger area.',
};

export interface OpenWatersOptions {
  /** Personal or plan token; empty = anonymous access. */
  token?: string;
  /** Names this app to the service (it asks every client for one). */
  userAgent: string;
  /** The areas to follow; fitted to the tier's limit. */
  boxes: () => Box[];
  url?: string;
  /** Told about the tier and the fitted areas after each welcome. */
  onTier?: (tier: FeedTier) => void;
}

export function openWatersProtocol(o: OpenWatersOptions): FeedProtocol {
  return {
    name: 'Open Waters AIS',
    url: o.url ?? OPENWATERS_URL,
    headers: { 'User-Agent': o.userAgent, ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}) },
    onFrame(frame, send) {
      const f = frame as Record<string, unknown> | null;
      if (!f || typeof f !== 'object') return;
      if (f.type === 'event') {
        const envelope = eventToEnvelope(f);
        return envelope ? { messages: [envelope] } : undefined;
      }
      if (f.type === 'welcome') {
        // The limits of this connection: subscribe to as much of the wanted areas as they allow.
        const limits = (f.limits ?? {}) as { area?: number; rate?: number };
        const wanted = o.boxes();
        const boxes = fitBoxes(wanted, limits.area ?? null);
        o.onTier?.({
          role: typeof f.role === 'string' ? f.role : null,
          areaLimit: limits.area ?? null,
          rateLimit: limits.rate ?? null,
          areaRequested: Math.round(wanted.reduce((n, b) => n + boxArea(b), 0) * 10) / 10,
          areaUsed: Math.round(boxes.reduce((n, b) => n + boxArea(b), 0) * 10) / 10,
          boxes,
        });
        if (!boxes.length) return { error: 'No live feed area is set. Choose one in the Admin dashboard (Live feed).' };
        send({
          type: 'subscribe',
          bbox: boxes.map((b) => {
            const n = norm(b);
            return [n.south, n.west, n.north, n.east];
          }),
          // Ships already in the area arrive at once, with their names, instead of one by one.
          snapshot: true,
        });
        return;
      }
      if (f.type === 'error' || typeof f.error === 'string') {
        const text = String(f.error ?? 'unknown error');
        return { error: ERROR_HELP[text] ?? `Open Waters AIS: ${text}` };
      }
    },
  };
}
