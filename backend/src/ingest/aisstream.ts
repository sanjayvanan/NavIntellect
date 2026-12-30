import { FeedSocket, type FeedProtocol } from './feedSocket.js';

export interface AisStreamOptions {
  apiKey: string;
  /** [[[lat, lon], [lat, lon]], ...] — latitude first. */
  boundingBoxes: [[number, number], [number, number]][];
  messageTypes?: string[];
  onMessage: (msg: unknown, receivedAt: Date) => void;
  url?: string;
  /** Reconnect if nothing arrives for this long. */
  idleTimeoutMs?: number;
}

/**
 * The aisstream.io wire format: one subscription message right after connecting (the server
 * closes sockets that don't subscribe within 3 s), then one JSON envelope per AIS message.
 * aisstream.io itself shut down on 31 December 2026, but other services speak the same format
 * (Open Waters AIS at /v0/stream, AISWire), so this stays as the "aisstream" provider with
 * AIS_STREAM_URL pointing at one of them.
 */
export function aisstreamProtocol(o: Pick<AisStreamOptions, 'apiKey' | 'boundingBoxes' | 'messageTypes' | 'url'>, name = 'aisstream-compatible feed'): FeedProtocol {
  return {
    name,
    url: o.url ?? 'wss://stream.aisstream.io/v0/stream',
    onOpen(send) {
      send({
        APIKey: o.apiKey,
        BoundingBoxes: o.boundingBoxes,
        ...(o.messageTypes?.length ? { FilterMessageTypes: o.messageTypes } : {}),
      });
    },
    onFrame(frame) {
      const p = frame as { error?: string; MessageType?: string } | null;
      if (p?.error) return { error: `The feed rejected the subscription: ${String(p.error)}` };
      if (p?.MessageType === 'SubscriptionConfirmation') return;
      return { messages: [frame] };
    },
  };
}

/** A FeedSocket speaking the aisstream.io format. */
export class AisStreamClient extends FeedSocket {
  constructor(opts: AisStreamOptions) {
    super({ protocol: () => aisstreamProtocol(opts), onMessage: opts.onMessage, idleTimeoutMs: opts.idleTimeoutMs });
  }
}
