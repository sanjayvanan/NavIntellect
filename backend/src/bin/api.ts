import type { PoolClient } from 'pg';
import { loadCorpus, syncKnowledge } from '../ai/knowledge.js';
import { createIngestSupervisor } from '../api/ingestSupervisor.js';
import { buildServer, knowledgeEmbedder } from '../api/server.js';
import { startHeartbeat } from '../db/maintenance.js';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { logger } from '../shared/logger.js';
import { createRedis, INGEST_STATS_KEY } from '../shared/redis.js';
import { getSettings } from '../settings/appSettings.js';

const redis = createRedis('api');
const subscriber = createRedis('api-sub');
// The API can run the ingestor itself when none is running (Admin dashboard → Live feed → Start).
const ingest = config.INGESTOR_AUTOSTART ? createIngestSupervisor() : undefined;
const app = await buildServer({ redis, subscriber, ingest });

const dbHost = new URL(config.DATABASE_URL).hostname;
if (config.NODE_ENV === 'production' && !config.DATABASE_SSL_CA && !['localhost', '127.0.0.1'].includes(dbHost)) {
  logger.warn('DATABASE_SSL_CA is not set: the database connection does not verify the server certificate. Download it from Supabase (Database → SSL).');
}

await app.listen({ port: config.PORT, host: config.HOST });
// Supabase free plan: keep the database counted as active even when nobody uses the app.
const stopHeartbeat = startHeartbeat('api');

// Ships should arrive without anyone starting a second process: if the live feed is switched on
// and no ingestor has reported in a little while after start-up (`npm run dev` starts one next to
// the API, and it reports at once), start one from here.
const autostart = setTimeout(async () => {
  try {
    if (!ingest || (await redis.get(INGEST_STATS_KEY))) return;
    if (!(await getSettings('ingest', true)).enabled) return;
    logger.info('no ingestor is running: starting one');
    ingest.start();
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'could not check for a running ingestor');
  }
}, 20_000);

// Knowledge base: write changed notes and embed them (unchanged notes cost nothing). One server at a time.
void (async () => {
  // Connecting is inside the try as well: a slow database at start-up must not stop the API.
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    const db = client;
    const { rows } = await db.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext('knowledge-sync')) AS ok`);
    if (!rows[0]!.ok) return;
    try {
      const r = await syncKnowledge((sql, params) => db.query(sql, params), await loadCorpus(), knowledgeEmbedder());
      if (r.written || r.removed || r.embedded) logger.info(r, 'knowledge base updated');
    } finally {
      await db.query(`SELECT pg_advisory_unlock(hashtext('knowledge-sync'))`);
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'knowledge base sync failed (search falls back to keywords)');
  } finally {
    client?.release();
  }
})();

async function shutdown(signal: string) {
  logger.info({ signal }, 'api shutting down');
  stopHeartbeat();
  clearTimeout(autostart);
  await ingest?.stop();
  await app.close();
  await Promise.allSettled([pool.end(), redis.quit(), subscriber.quit()]);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
