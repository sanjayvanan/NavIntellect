/** Runs before `npm run dev`: checks Postgres (Supabase) and Redis are reachable, then applies migrations. */
import { Redis } from 'ioredis';
import { config } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { pool } from '../src/db/pool.js';

const host = (() => { try { return new URL(config.DATABASE_URL).host; } catch { return '(invalid DATABASE_URL)'; } })();

// Never print the password (Upstash URLs carry it).
const redisLabel = config.REDIS_URL.replace(/\/\/([^:@/]*):[^@]*@/, '//$1:***@');
const redis = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
redis.on('error', () => {});
try {
  await redis.connect();
  await redis.ping();
  console.log(`✔ redis ${redisLabel}`);
} catch {
  console.error(`✖ Redis is not reachable at ${redisLabel}\n  Start it with: brew services start redis   (or: redis-server --daemonize yes)`);
  process.exit(1);
} finally {
  redis.disconnect();
}

let client;
// The first connection to a hosted database sometimes times out; try a few times before giving up.
const ATTEMPTS = 3;
for (let attempt = 1; !client; attempt++) {
  try {
    client = await pool.connect();
    const { rows } = await client.query<{ v: string }>(`SELECT current_setting('server_version') AS v`);
    console.log(`✔ postgres ${host} (v${rows[0]!.v})`);
  } catch (err) {
    client?.release(true);
    client = undefined;
    if (attempt < ATTEMPTS) {
      console.log(`… postgres not answering (${(err as Error).message}), trying again (${attempt + 1}/${ATTEMPTS})`);
      continue;
    }
    console.error(`✖ Cannot connect to Postgres at ${host}: ${(err as Error).message}`);
    console.error('  Check DATABASE_URL in backend/.env (Supabase → Connect → Session pooler URI).');
    process.exit(1);
  }
}
try {
  const applied = await migrate(client, config.DB_SCHEMA, (m) => console.log(`  ${m}`));
  console.log(`✔ schema "${config.DB_SCHEMA}" ${applied.length ? `migrated (${applied.length})` : 'up to date'}`);
} finally {
  client.release();
  await pool.end();
}
