import { config } from '../config.js';
import { startHeartbeat, startMaintenance } from '../db/maintenance.js';
import { pool } from '../db/pool.js';
import { normalize } from '../ingest/normalize.js';
import { createLiveFeed } from '../ingest/provider.js';
import { createPipeline } from '../ingest/pipeline.js';
import { logger } from '../shared/logger.js';
import { createRedis, INGEST_LOCK_KEY, INGEST_STATS_KEY } from '../shared/redis.js';
import { getSettings } from '../settings/appSettings.js';
import { createWatch, watchStatusKey } from '../watch/index.js';
import { startSimulator } from '../sim/simulator.js';

const redis = createRedis('ingestor');

// One ingestor at a time: a second one (started by hand, or by the API while this one was
// starting) would write every report twice and raise every alert twice. The lock expires on its
// own if this process dies; a waiting ingestor then takes over.
const LOCK_TTL_S = 30;
const lockId = `${process.pid}:${Date.now()}`;
const takeLock = () => redis.set(INGEST_LOCK_KEY, lockId, 'EX', LOCK_TTL_S, 'NX').then((r) => r === 'OK', () => true); // Redis down: don't block
let waiting = false;
while (!(await takeLock())) {
  if (!waiting) logger.warn('another ingestor is already running; waiting to take over if it stops');
  waiting = true;
  await new Promise((r) => setTimeout(r, 3000));
}
const lockTimer = setInterval(() => {
  redis.set(INGEST_LOCK_KEY, lockId, 'EX', LOCK_TTL_S).catch(() => {});
}, 10_000);

const startedAt = Date.now();
// Before any database work: the API starts an ingestor of its own when it hears of none.
redis
  .set(INGEST_STATS_KEY, JSON.stringify({ connected: false, live_feed: true, feed_enabled: true, msgPerSec: 0, pid: process.pid, startedAt, updatedAt: startedAt }), 'EX', 60)
  .catch(() => {});
/** Switched in the Admin dashboard (Live feed → Start / Stop); read again every few seconds. */
let feedEnabled = true;
// AI watch: rules over the live feed (docs/AI_WATCH.md). Settings come from the admin dashboard
// (app_settings, .env as the default) and are reloaded every minute.
const watch = await createWatch({
  load: () => getSettings('watch', true),
  redis,
  statusKey: watchStatusKey(config.DB_SCHEMA),
});
const { batcher, sweepGaps } = createPipeline({
  redis,
  flushIntervalMs: config.FLUSH_INTERVAL_MS,
  maxRows: config.FLUSH_MAX_ROWS,
  maxBuffer: config.MAX_BUFFER,
  alertCooldownMinutes: config.ALERT_COOLDOWN_MINUTES,
  historySampleSeconds: config.POSITIONS_SAMPLE_SECONDS,
  historyTurnDegrees: config.POSITIONS_TURN_DEGREES,
  watch,
});

// The live AIS source (src/ingest/provider.ts), following the areas an admin chose.
const feed = createLiveFeed((msg, receivedAt) => {
  const out = normalize(msg, receivedAt);
  if (out.length) batcher.push(...out);
}, (await getSettings('ingest', true)).areas);
const stream = feed?.socket ?? null;
if (!feed) {
  // Simulated ships (Admin dashboard), alerts, the AI watch and maintenance still work.
  logger.error('No live AIS source: AIS_PROVIDER=aisstream needs AIS_STREAM_URL and AIS_API_KEY in backend/.env (running with simulated ships only)');
}

// Stats heartbeat: logged every 10 s and published to Redis for /api/health, /api/stats and the
// admin dashboard, which also reads it to know that an ingestor is running at all.
let lastReceived = 0;
let lastRateAt = Date.now();
let rate = 0;
const publishStats = (log = false) => {
  const s = batcher.stats;
  const stats = {
    connected: stream?.connected ?? false,
    live_feed: Boolean(stream),
    feed_enabled: feedEnabled,
    feedError: feedEnabled ? (stream?.lastError ?? null) : null,
    feed: feed?.info() ?? null,
    msgPerSec: rate,
    rawMessages: stream?.messages ?? 0,
    lastMessageAt: stream?.lastMessage || null,
    ...s,
    pid: process.pid,
    startedAt,
    updatedAt: Date.now(),
  };
  if (log) logger.info(stats, 'ingest stats');
  redis.set(INGEST_STATS_KEY, JSON.stringify(stats), 'EX', 60).catch(() => {});
};

/** Connects to or disconnects from the source to match the admin's switch, and follows the chosen areas. */
let feedShape = '';
const applyFeed = async () => {
  const { enabled, areas } = await getSettings('ingest', true);
  feed?.setAreas(areas);
  // The areas the source accepted (and its limits) arrive after it connects: tell the dashboard.
  const shape = JSON.stringify(feed?.info() ?? null);
  if (shape !== feedShape) {
    feedShape = shape;
    publishStats();
  }
  if (enabled === feedEnabled && (!stream || stream.started === enabled)) return;
  feedEnabled = enabled;
  if (enabled) stream?.start();
  else stream?.stop();
  logger.info({ enabled }, enabled ? 'live AIS feed started' : 'live AIS feed stopped (Admin dashboard)');
  publishStats();
};

batcher.start();
await applyFeed();
publishStats(); // at once, so the API sees that an ingestor is running
const feedTimer = setInterval(() => void applyFeed().catch(() => {}), 3000);
// Tell the dashboard quickly when the feed connects or drops, not only at the next heartbeat.
let wasConnected = false;
let wasError: string | null = null;
const connectTimer = setInterval(() => {
  const now = stream?.connected ?? false;
  const error = stream?.lastError ?? null;
  if (now !== wasConnected || error !== wasError) publishStats();
  wasConnected = now;
  wasError = error;
}, 1000);
// Simulated ships an admin started (Admin dashboard → Simulator), through the same pipeline.
const stopSimulator = startSimulator((...msgs) => batcher.push(...msgs));
// Replaces TimescaleDB background jobs: daily partitions, retention, 1-minute track rollup.
const stopMaintenance = startMaintenance({
  rawRetentionHours: config.RAW_RETENTION_HOURS,
  tracksRetentionDays: config.TRACKS_RETENTION_DAYS,
  latestRetentionDays: config.LATEST_RETENTION_DAYS,
  vesselsRetentionDays: config.VESSELS_RETENTION_DAYS,
  dbSizeLimitMb: config.DB_SIZE_LIMIT_MB,
  aiTraceRetentionDays: config.AI_TRACE_RETENTION_DAYS,
});
const stopHeartbeat = startHeartbeat('ingestor');

// AIS-gap sweep every minute.
const gapTimer = setInterval(() => {
  sweepGaps(config.AIS_GAP_MINUTES).catch((err) => logger.error({ err }, 'ais gap sweep failed'));
}, 60_000);

// AI watch: silences and meetings, every minute.
const watchTimer = setInterval(() => void watch.sweep(), 60_000);
void watch.sweep();

const statsTimer = setInterval(() => {
  const received = batcher.stats.received;
  const now = Date.now();
  rate = Math.round(((received - lastReceived) / Math.max(1, (now - lastRateAt) / 1000)) * 10) / 10;
  lastReceived = received;
  lastRateAt = now;
  publishStats(true);
}, 10_000);

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'ingestor shutting down');
  clearInterval(gapTimer);
  clearInterval(watchTimer);
  clearInterval(statsTimer);
  clearInterval(feedTimer);
  clearInterval(connectTimer);
  clearInterval(lockTimer);
  stopMaintenance();
  stopHeartbeat();
  stopSimulator();
  stream?.stop();
  await batcher.stop().catch((err) => logger.error({ err }, 'final flush failed'));
  await watch.flush();
  // Gone at once, so the dashboard shows "not running" and a waiting ingestor can take over.
  await redis.del(INGEST_STATS_KEY).catch(() => {});
  await redis.get(INGEST_LOCK_KEY).then((v) => (v === lockId ? redis.del(INGEST_LOCK_KEY) : 0)).catch(() => {});
  await Promise.allSettled([pool.end(), redis.quit()]);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
