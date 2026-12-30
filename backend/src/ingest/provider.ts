import { config } from '../config.js';
import { aisstreamProtocol } from './aisstream.js';
import { FeedSocket } from './feedSocket.js';
import { SUBSCRIBED_MESSAGE_TYPES } from './normalize.js';
import { boxArea, OPENWATERS_CREDIT, openWatersProtocol, type Box, type FeedTier } from './openwaters.js';

/**
 * The live AIS source, chosen in .env (AIS_PROVIDER):
 *   openwaters  Open Waters AIS: works with no account; AIS_API_KEY (a free personal token, or a
 *               paid plan's) raises the area and rate limits. The default.
 *   aisstream   any service that speaks the old aisstream.io format, at AIS_STREAM_URL with
 *               AIS_API_KEY (Open Waters' /v0/stream, AISWire, ...).
 * Both feed the same pipeline. The areas come from the admin's Live feed settings.
 */
export interface LiveFeed {
  socket: FeedSocket;
  /** Follow these areas from now on (reconnects if they changed). */
  setAreas(boxes: Box[]): void;
  /** For the admin dashboard and /api/stats. */
  info(): { provider: string; name: string; credit: string | null; needs_key: boolean; key_set: boolean } & Partial<FeedTier>;
}

const sameBoxes = (a: Box[], b: Box[]) => JSON.stringify(a) === JSON.stringify(b);

export function createLiveFeed(onMessage: (msg: unknown, receivedAt: Date) => void, initial: Box[]): LiveFeed | null {
  let boxes = initial;
  let tier: FeedTier | null = null;
  const key = config.AIS_API_KEY || (config.AIS_PROVIDER === 'aisstream' ? config.AISSTREAM_API_KEY : '');

  if (config.AIS_PROVIDER === 'aisstream') {
    // This format cannot be read without a key, and has no default address any more.
    if (!key || !config.AIS_STREAM_URL) return null;
    const socket = new FeedSocket({
      protocol: () => aisstreamProtocol({ apiKey: key, boundingBoxes: boxes, messageTypes: SUBSCRIBED_MESSAGE_TYPES, url: config.AIS_STREAM_URL }),
      onMessage,
    });
    return {
      socket,
      setAreas(next) {
        if (sameBoxes(next, boxes)) return;
        boxes = next;
        socket.restart();
      },
      info: () => {
        const area = Math.round(boxes.reduce((n, b) => n + boxArea(b), 0) * 10) / 10;
        return { provider: 'aisstream', name: new URL(config.AIS_STREAM_URL!).hostname, credit: null, needs_key: true, key_set: true, boxes, areaRequested: area, areaUsed: area, areaLimit: null, rateLimit: null, role: null };
      },
    };
  }

  const socket = new FeedSocket({
    protocol: () =>
      openWatersProtocol({
        token: key,
        userAgent: config.AIS_USER_AGENT,
        url: config.AIS_STREAM_URL,
        boxes: () => boxes,
        onTier: (t) => {
          tier = t;
        },
      }),
    onMessage,
  });
  return {
    socket,
    setAreas(next) {
      if (sameBoxes(next, boxes)) return;
      boxes = next;
      socket.restart();
    },
    info: () => ({ provider: 'openwaters', name: 'Open Waters AIS', credit: OPENWATERS_CREDIT, needs_key: false, key_set: Boolean(key), ...(tier ?? { boxes, areaRequested: Math.round(boxes.reduce((n, b) => n + boxArea(b), 0) * 10) / 10 }) }),
  };
}
