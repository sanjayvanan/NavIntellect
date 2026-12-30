import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

// [[[lat, lon], [lat, lon]], ...] — aisstream uses latitude first.
const bboxes = z
  .string()
  .transform((s) => JSON.parse(s) as unknown)
  .pipe(z.array(z.tuple([z.tuple([z.number(), z.number()]), z.tuple([z.number(), z.number()])])).min(1));

/** India's west coast, the Singapore Strait and the Strait of Hormuz: 78 square degrees in all. */
const DEFAULT_FEED_AREAS: [[number, number], [number, number]][] = [
  [[14, 68.5], [24, 74.5]],
  [[0.5, 102.5], [2.5, 105.5]],
  [[24.5, 54], [27.5, 58]],
];

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  LOG_LEVEL: z.string().default('info'),

  /**
   * The live AIS source (src/ingest/provider.ts). `openwaters`: Open Waters AIS, which works with no
   * account and takes an optional token in AIS_API_KEY for higher limits. `aisstream`: a service
   * that speaks the old aisstream.io format, at AIS_STREAM_URL with AIS_API_KEY.
   */
  AIS_PROVIDER: z.enum(['openwaters', 'aisstream']).default('openwaters'),
  /** Token or key for the source. Optional for Open Waters (anonymous access). */
  AIS_API_KEY: z.string().default(''),
  /** Overrides the source's address (required for AIS_PROVIDER=aisstream). */
  AIS_STREAM_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  /**
   * How this app names itself to the source. Open Waters asks for the app's name and version and
   * a URL or email to reach whoever runs it, e.g. "my-app/1.0 (https://example.org)".
   */
  AIS_USER_AGENT: z.string().min(3).default('coastal-surveillance/1.0'),
  /** aisstream.io's key. That service shut down on 31 December 2026; kept so old .env files still load. */
  AISSTREAM_API_KEY: z.string().default(''),
  /**
   * The areas followed until an admin sets them in the app (Live feed): [[lat, lon], [lat, lon]]
   * corners. Free access to live AIS is limited by area, so the default is three busy stretches
   * (India's west coast, the Singapore Strait, the Strait of Hormuz: 78 square degrees in all).
   */
  AIS_BBOXES: bboxes.default(DEFAULT_FEED_AREAS).transform((boxes) => {
    // "The whole world" was the setting for aisstream.io; no free source allows it now, and cut
    // to the limit it would be a patch of open ocean. Treated as "not chosen".
    const area = boxes.reduce((n, [[a, b], [c, d]]) => n + Math.abs(a - c) * Math.abs(b - d), 0);
    return area > 20_000 ? DEFAULT_FEED_AREAS : boxes;
  }),

  // Supabase: use the *Session pooler* URI (IPv4, supports session state). Not the transaction pooler (:6543).
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required (Supabase → Connect → Session pooler)'),
  DATABASE_SSL: z.enum(['auto', 'true', 'false']).default('auto'),
  DATABASE_SSL_CA: z.string().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),
  DB_SCHEMA: z.string().default('ais'),
  /** Raw per-message rows (hot tail). Packed into vessel_tracks hourly, then dropped. */
  RAW_RETENTION_HOURS: z.coerce.number().int().min(2).default(3),
  /** Packed track history. ~3 days of worldwide AIS fits the 500 MB Supabase free tier. */
  TRACKS_RETENTION_DAYS: z.coerce.number().int().positive().default(3),
  /** Ships not heard from in this long disappear from the live map (static data is kept). */
  LATEST_RETENTION_DAYS: z.coerce.number().int().positive().default(7),
  /** Ships (name, type, size…) not heard for this many days are forgotten (they come back when heard). */
  VESSELS_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  /** Database plan limit; above 85 % the oldest track day is dropped (Supabase free tier = 500). */
  DB_SIZE_LIMIT_MB: z.coerce.number().int().positive().default(500),
  /** History sampling: at most one stored point per vessel per N seconds (0 = keep every message). */
  POSITIONS_SAMPLE_SECONDS: z.coerce.number().int().min(0).default(120),
  /** Also store a point when a moving ship's course changes this much (degrees; 0 = off). */
  POSITIONS_TURN_DEGREES: z.coerce.number().min(0).max(180).default(20),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  /**
   * Whose X-Forwarded-For is believed (it decides the client address used by rate limits): `false`,
   * a comma-separated list of proxy addresses/CIDRs/names (loopback, linklocal, uniquelocal), or the
   * number of proxies in front. Never trust everyone: a client could then invent its address.
   */
  TRUST_PROXY: z.string().default('loopback').transform((s): string | number | false => {
    const v = s.trim();
    if (v === '' || v === 'false' || v === '0') return false;
    return /^\d+$/.test(v) ? Number(v) : v;
  }).refine((v) => v !== 'true', 'use the proxy address or the number of proxies, not "true"'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  AUTH_REQUIRED_FOR_READS: bool.default(false),
  ALLOW_REGISTRATION: bool.default(true), // self-service sign-up (always as viewer)
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(14),

  FLUSH_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  FLUSH_MAX_ROWS: z.coerce.number().int().positive().default(2000),
  MAX_BUFFER: z.coerce.number().int().positive().default(50000),
  /**
   * The API starts the ingestor itself (as a child process) when none is running and the live feed
   * is switched on: at start-up and when an admin presses Start. Set false when the ingestor always
   * runs as its own service.
   */
  INGESTOR_AUTOSTART: bool.default(true),
  AIS_GAP_MINUTES: z.coerce.number().positive().default(30),
  ALERT_COOLDOWN_MINUTES: z.coerce.number().nonnegative().default(15),

  // AI copilot (Gemini). Without a key the AI features are switched off; the rest works as before.
  GEMINI_API_KEY: z.string().default(''),
  /** Fast, cheap stable model; change it here when Google retires it (see docs/AI_FEATURES.md). */
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  /**
   * Free-tier budget, counted in Gemini requests (one copilot question = 1-4 requests).
   * Set these at or below your project's limits shown in Google AI Studio (aistudio.google.com/rate-limit).
   */
  AI_DAILY_LIMIT: z.coerce.number().int().min(1).default(100),
  AI_USER_DAILY_LIMIT: z.coerce.number().int().min(1).default(30),
  AI_RPM: z.coerce.number().int().min(1).default(8),
  /** Tool rounds per question before the model must answer (each round is one more request). */
  AI_MAX_TOOL_ROUNDS: z.coerce.number().int().min(1).max(5).default(3),
  /**
   * List prices in US$ per million tokens, used to show what the AI would cost on the paid tier
   * (the free tier is billed $0). Set them to your model's prices from ai.google.dev/pricing.
   */
  AI_PRICE_INPUT_PER_M: z.coerce.number().min(0).default(0.1),
  AI_PRICE_OUTPUT_PER_M: z.coerce.number().min(0).default(0.4),
  /** Embedding model for the knowledge base (RAG); 768-dimension vectors. */
  GEMINI_EMBED_MODEL: z.string().default('gemini-embedding-001'),
  /** Zone alerts are kept this many days (admins can change it in the app). */
  ALERTS_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  /** Audit log entries (who changed what) are kept this many days. */
  AUDIT_RETENTION_DAYS: z.coerce.number().int().positive().default(180),
  /** AI request traces (ai_requests) are kept this many days. */
  AI_TRACE_RETENTION_DAYS: z.coerce.number().int().positive().default(30),

  // AI watch (docs/AI_WATCH.md): rules flag unusual behaviour in these areas; Gemini only explains.
  WATCH_ENABLED: bool.default(true),
  /** [[lat, lon], [lat, lon]] corners, like AIS_BBOXES. Default: the seas around India. */
  WATCH_BBOXES: bboxes.default([[[5, 65], [24, 90]]]),
  /** Most new watch events stored per 24 h (a noisy rule can never fill the database). */
  WATCH_MAX_EVENTS_PER_DAY: z.coerce.number().int().min(1).default(300),
  WATCH_RETENTION_DAYS: z.coerce.number().int().positive().default(7),
  /** Nothing is flagged this long after the ingestor starts (it has no history yet). */
  WATCH_WARMUP_MINUTES: z.coerce.number().min(0).default(10),
  /** A moving ship silent this long is "dark" (if ships near it are still heard). */
  WATCH_DARK_MINUTES: z.coerce.number().min(10).default(60),
  /** Slow within 1 km this long is loitering. */
  WATCH_LOITER_MINUTES: z.coerce.number().min(10).default(120),
  /** Two slow ships within 500 m this long is a rendezvous. */
  WATCH_MEET_MINUTES: z.coerce.number().min(10).default(60),

  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

function load(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}

export const config = load();
