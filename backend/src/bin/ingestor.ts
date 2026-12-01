import { config } from '../config.js';
import { startHeartbeat, startMaintenance } from '../db/maintenance.js';
import { pool } from '../db/pool.js';
import { AisStreamClient } from '../ingest/aisstream.js';
import { normalize, SUBSCRIBED_MESSAGE_TYPES } from '../ingest/normalize.js';
import { createPipeline } from '../ingest/pipeline.js';
import { logger } from '../shared/logger.js';
import { createRedis, INGEST_STATS_KEY } from '../shared/redis.js';
import { getSettings } from '../settings/appSettings.js';
import { createWatch, watchStatusKey } from '../watch/index.js';
import { startSimulator } from '../sim/simulator.js';

if (!config.AISSTREAM_API_KEY) {
  const msg = 'AISSTREAM_API_KEY is not set. Get a free key at https://aisstream.io and put it in backend/.env';
  if (config.NODE_ENV === 'production') {
    logger.fatal(msg);
    process.exit(1);
  }
  // In development, run without live AIS: simulated ships (Admin dashboard), alerts, the AI watch
  // and maintenance still work. Edit .env and restart to ingest the live feed.
  logger.error(`${msg} (running without live AIS: simulated ships only)`);
}

const redis = createRedis('ingestor');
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

const stream = config.AISSTREAM_API_KEY ? new AisStreamClient({
  apiKey: config.AISSTREAM_API_KEY,
  boundingBoxes: config.AIS_BBOXES,
  messageTypes: SUBSCRIBED_MESSAGE_TYPES,
  onMessage: (msg, receivedAt) => {
    const out = normalize(msg, receivedAt);
    if (out.length) batcher.push(...out);
  },
}) : null;

batcher.start();
stream?.start();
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

// Stats heartbeat: logged and published to Redis for /api/health and /api/stats.
let lastReceived = 0;
const STATS_EVERY_S = 10;
const statsTimer = setInterval(() => {
  const s = batcher.stats;
  const rate = (s.received - lastReceived) / STATS_EVERY_S;
  lastReceived = s.received;
  const stats = {
    connected: stream?.connected ?? false,
    live_feed: Boolean(stream),
    msgPerSec: Math.round(rate * 10) / 10,
    rawMessages: stream?.messages ?? 0,
    lastMessageAt: stream?.lastMessage || null,
    ...s,
    updatedAt: Date.now(),
  };
  logger.info(stats, 'ingest stats');
  redis.set(INGEST_STATS_KEY, JSON.stringify(stats), 'EX', 60).catch(() => {});
}, STATS_EVERY_S * 1000);

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'ingestor shutting down');
  clearInterval(gapTimer);
  clearInterval(watchTimer);
  clearInterval(statsTimer);
  stopMaintenance();
  stopHeartbeat();
  stopSimulator();
  stream?.stop();
  await batcher.stop().catch((err) => logger.error({ err }, 'final flush failed'));
  await watch.flush();
  await Promise.allSettled([pool.end(), redis.quit()]);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
