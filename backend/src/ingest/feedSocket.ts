import WebSocket from 'ws';
import { logger } from '../shared/logger.js';

/**
 * What a live AIS source needs to say on its WebSocket: where to connect, what to send, and what
 * its frames mean. The socket itself (reconnecting, the idle watchdog, start/stop) is FeedSocket.
 */
export interface FeedProtocol {
  /** Name for the logs and the admin dashboard, e.g. "Open Waters AIS". */
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** The socket opened: send the subscription now, if the source expects it straight away. */
  onOpen?(send: (data: unknown) => void): void;
  /**
   * One parsed frame. Returns the AIS messages in it (in the aisstream.io envelope shape that
   * ingest/normalize.ts reads) and/or why the source is not delivering.
   */
  onFrame(frame: unknown, send: (data: unknown) => void): { messages?: unknown[]; error?: string } | void;
}

export interface FeedSocketOptions {
  /** Asked again for every connection, so a changed subscription applies on the next one. */
  protocol: () => FeedProtocol;
  onMessage: (msg: unknown, receivedAt: Date) => void;
  /** Reconnect if nothing arrives for this long. */
  idleTimeoutMs?: number;
}

/**
 * A resilient WebSocket to a live AIS source: connects, lets the protocol subscribe, reconnects
 * with jittered exponential backoff, and restarts a connection that has gone quiet. start() and
 * stop() may be called at any time (the admin's switch); a stopped socket stays stopped.
 */
export class FeedSocket {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private stopped = false;
  private running = false;
  private watchdog: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  private name = 'ais feed';
  connected = false;
  messages = 0;
  /** Why the feed is not delivering (cannot connect, subscription refused), for the admin dashboard; null when it is. */
  lastError: string | null = null;

  constructor(private readonly opts: FeedSocketOptions) {}

  /** Connects (and keeps reconnecting). Does nothing when already started. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.attempt = 0;
    this.lastError = null;
    this.connect();
  }

  /** Disconnects and stays disconnected until start() is called again. */
  stop(): void {
    this.running = false;
    this.stopped = true;
    this.connected = false;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.watchdog = null;
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null; // its late events are ignored (see connect), so a quick restart never connects twice
    if (ws) {
      // Still connecting: close() would throw, terminate() drops the handshake.
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else ws.close(1000);
    }
  }

  /** Drops the connection and makes a new one at once (a changed subscription). */
  restart(): void {
    if (!this.running) return;
    this.stop();
    this.start();
  }

  get started(): boolean {
    return this.running;
  }

  get lastMessage(): number {
    return this.lastMessageAt;
  }

  private connect(): void {
    const protocol = this.opts.protocol();
    this.name = protocol.name;
    // A source normally answers in under a second, but now and then a handshake hangs; give up
    // quickly and try again instead of showing an empty map for a minute or more.
    const ws = new WebSocket(protocol.url, { perMessageDeflate: true, handshakeTimeout: 10_000, headers: protocol.headers });
    this.ws = ws;
    const send = (data: unknown) => {
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
    };

    ws.on('open', () => {
      if (this.ws !== ws) return ws.close(1000); // stopped while connecting
      protocol.onOpen?.(send);
      this.connected = true;
      this.lastMessageAt = Date.now();
      logger.info({ feed: this.name }, 'ais feed connected');
      this.armWatchdog();
    });

    ws.on('message', (data) => {
      if (this.ws !== ws) return;
      const receivedAt = new Date();
      this.lastMessageAt = receivedAt.getTime();
      this.attempt = 0;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      const out = protocol.onFrame(parsed, send);
      if (!out) return;
      if (out.error) {
        this.lastError = out.error.slice(0, 300);
        logger.error({ feed: this.name, error: out.error }, 'ais feed refused the request');
      }
      if (out.messages?.length) {
        this.lastError = null;
        for (const m of out.messages) {
          this.messages++;
          this.opts.onMessage(m, receivedAt);
        }
      }
    });

    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return; // a socket stop() already let go of
      this.connected = false;
      logger.warn({ feed: this.name, code, reason: reason.toString() }, 'ais feed disconnected');
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      if (this.ws === ws) this.lastError = err.message.slice(0, 300);
      logger.warn({ feed: this.name, err: err.message }, 'ais feed socket error');
    });
  }

  private armWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    const idle = this.opts.idleTimeoutMs ?? 180_000;
    this.watchdog = setInterval(() => {
      if (this.ws && this.connected && Date.now() - this.lastMessageAt > idle) {
        logger.warn({ feed: this.name, idleMs: Date.now() - this.lastMessageAt }, 'ais feed idle, forcing reconnect');
        this.ws.terminate();
      }
    }, 5_000);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const base = Math.min(30_000, 1_000 * 2 ** this.attempt++);
    const delay = Math.round(base / 2 + Math.random() * (base / 2));
    logger.info({ feed: this.name, delay }, 'ais feed reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}
