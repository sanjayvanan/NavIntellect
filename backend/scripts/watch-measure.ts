/**
 * AI watch, phase 0 (docs/AI_WATCH.md): how many events would each detector raise in a region?
 *   npm run watch:measure -- [minLat minLon maxLat maxLon]     (default: seas around India)
 * Reads the stored track history. Writes only temporary tables, and the work is done in Postgres so
 * that little data leaves the database. These are rough first versions of the rules, for sizing.
 */
import { pool } from '../src/db/pool.js';

const args = process.argv.slice(2).map(Number);
const [minLat, minLon, maxLat, maxLon] = args.length ? args : [5, 65, 24, 90];
if ([minLat, minLon, maxLat, maxLon].some((v) => !Number.isFinite(v))) {
  throw new Error('Usage: npm run watch:measure -- [minLat minLon maxLat maxLon]');
}
/** Degrees read beyond the region, so a ship sailing out of it is not mistaken for one gone silent. */
const PAD = 1;
const box = [minLat!, minLon!, maxLat!, maxLon!];
const inRegion = (t: string) =>
  `${t}.lat BETWEEN ${box[0]} AND ${box[2]} AND ${t}.lon BETWEEN ${box[1]} AND ${box[3]}`;

const db = await pool.connect();
const rows = async (sql: string) => (await db.query(sql)).rows;

try {
  await db.query(`SET statement_timeout = '5min'`);
  await db.query(
    `CREATE TEMP TABLE pts AS
     SELECT t.mmsi, p.ts, p.lat, p.lon, p.sog,
            ST_SetSRID(ST_MakePoint(p.lon, p.lat), 4326)::geography AS g
     FROM vessel_tracks t, track_points(t.pts, t.block_start) p
     WHERE box(point(t.min_lon, t.min_lat), point(t.max_lon, t.max_lat))
           && box(point($2::float8, $1::float8), point($4::float8, $3::float8))
       AND p.lat BETWEEN $1 AND $3 AND p.lon BETWEEN $2 AND $4
       AND NOT (p.lat = 0 AND p.lon = 0)`,
    [minLat! - PAD, minLon! - PAD, maxLat! + PAD, maxLon! + PAD],
  );
  await db.query(`CREATE INDEX ON pts (mmsi, ts); CREATE INDEX ON pts USING gist (g); ANALYZE pts`);

  // ---- coverage: is there enough data to detect anything?
  const [cov] = await rows(
    `SELECT count(*)::int AS points, count(DISTINCT mmsi)::int AS ships,
            count(DISTINCT date_trunc('hour', ts))::int AS hours_with_data,
            min(ts) AS first, max(ts) AS last
     FROM pts p WHERE ${inRegion('p')}`,
  );
  console.log(`region lat ${minLat}..${maxLat}, lon ${minLon}..${maxLon}`);
  console.table([cov]);
  if (!cov.points) {
    console.log('No data in this region: nothing can be measured.');
  } else {
    // 10-minute slots in which the region was being received at all (tells outages from silence).
    await db.query(
      `CREATE TEMP TABLE heard AS SELECT DISTINCT date_bin('10 minutes', ts, 'epoch') AS slot FROM pts`,
    );

    // ---- position_jump: > 60 kn and > 5 km between two reports at least 10 s apart
    await db.query(
      `CREATE TEMP TABLE jumps AS
       SELECT mmsi, ts, lat, lon, round((m / 1000)::numeric, 1) AS km, round((m / secs * 1.94384)::numeric) AS knots
       FROM (SELECT mmsi, ts, lat, lon,
                    ST_Distance(g, lag(g) OVER w) AS m,
                    extract(epoch FROM ts - lag(ts) OVER w) AS secs
             FROM pts WINDOW w AS (PARTITION BY mmsi ORDER BY ts)) s
       WHERE secs >= 10 AND m > 5000 AND m / secs * 1.94384 > 60 AND ${inRegion('s')}`,
    );

    // ---- dark_gap: moving ship silent 60 min, although the area near it was still being received
    await db.query(
      `CREATE TEMP TABLE silent AS
       SELECT mmsi, ts, lat, lon, g, round((extract(epoch FROM coalesce(next_ts, end_ts) - ts) / 60)::numeric) AS minutes,
              next_ts IS NOT NULL AS reappeared
       FROM (SELECT *, lead(ts) OVER (PARTITION BY mmsi ORDER BY ts) AS next_ts,
                    (SELECT max(ts) FROM pts) AS end_ts
             FROM pts) s
       WHERE sog >= 2 AND coalesce(next_ts, end_ts) - ts >= interval '60 minutes' AND ${inRegion('s')}`,
    );
    await db.query(
      `CREATE TEMP TABLE dark AS
       SELECT s.mmsi, s.ts, s.lat, s.lon, s.minutes, s.reappeared FROM silent s
       WHERE (SELECT count(*) FROM heard h WHERE h.slot > s.ts AND h.slot <= s.ts + interval '60 minutes') >= 6
         AND (SELECT count(DISTINCT o.mmsi) FROM pts o
              WHERE o.mmsi <> s.mmsi AND o.ts > s.ts + interval '10 minutes' AND o.ts <= s.ts + interval '60 minutes'
                AND ST_DWithin(o.g, s.g, 20000)) >= 3`,
    );

    // ---- slow runs: consecutive reports under 2 kn, broken by speed or by 30 min of silence
    await db.query(
      `CREATE TEMP TABLE runs AS
       WITH marked AS (
         SELECT *, CASE WHEN sog < 2 AND lag(sog) OVER w < 2 AND ts - lag(ts) OVER w <= interval '30 minutes'
                        THEN 0 ELSE 1 END AS brk
         FROM pts WINDOW w AS (PARTITION BY mmsi ORDER BY ts)
       ),
       grouped AS (
         SELECT *, sum(brk) OVER (PARTITION BY mmsi ORDER BY ts) AS run FROM marked
       )
       SELECT mmsi, min(ts) AS ts, avg(lat) AS lat, avg(lon) AS lon,
              round((extract(epoch FROM max(ts) - min(ts)) / 60)::numeric) AS minutes,
              greatest(max(lat) - min(lat), (max(lon) - min(lon)) * cos(radians(avg(lat)))) * 111000 AS span_m
       FROM grouped WHERE sog < 2 GROUP BY mmsi, run`,
    );
    // ---- loiter: 2 h within a 1 km radius, not reporting "at anchor" (1) or "moored" (5)
    await db.query(
      `CREATE TEMP TABLE loiter AS
       SELECT r.mmsi, r.ts, r.lat, r.lon, r.minutes FROM runs r LEFT JOIN vessel_latest l USING (mmsi)
       WHERE r.minutes >= 120 AND r.span_m <= 2000 AND coalesce(l.nav_status, 15) NOT IN (1, 5)
         AND ${inRegion('r')}`,
    );

    // ---- rendezvous: two slow ships within 500 m in at least 6 consecutive 10-minute slots
    await db.query(
      `CREATE TEMP TABLE slow AS
       SELECT p.mmsi, date_bin('10 minutes', p.ts, 'epoch') AS slot, avg(p.lat) AS lat, avg(p.lon) AS lon,
              ST_SetSRID(ST_MakePoint(avg(p.lon), avg(p.lat)), 4326)::geography AS g
       FROM pts p
       LEFT JOIN vessels v USING (mmsi) LEFT JOIN vessel_latest l USING (mmsi)
       WHERE p.sog < 2 AND coalesce(v.ship_type, 0) NOT IN (50, 52)  -- pilot boats and tugs
         AND coalesce(l.nav_status, 15) NOT IN (1, 5) AND ${inRegion('p')}
       GROUP BY 1, 2;
       CREATE INDEX ON slow (slot);
       CREATE INDEX ON slow USING gist (g)`,
    );
    await db.query(
      `CREATE TEMP TABLE meet AS
       WITH uncrowded AS (  -- more than 3 slow ships within 1 km looks like an anchorage
         SELECT s.* FROM slow s
         WHERE (SELECT count(*) FROM slow o WHERE o.slot = s.slot AND o.mmsi <> s.mmsi AND ST_DWithin(o.g, s.g, 1000)) <= 3
       ),
       pairs AS (
         SELECT a.mmsi, b.mmsi AS other, a.slot, a.lat, a.lon
         FROM uncrowded a JOIN uncrowded b
           ON b.slot = a.slot AND b.mmsi > a.mmsi AND ST_DWithin(a.g, b.g, 500)
       ),
       islands AS (
         SELECT *, slot - row_number() OVER (PARTITION BY mmsi, other ORDER BY slot) * interval '10 minutes' AS island
         FROM pairs
       )
       SELECT mmsi, other, min(slot) AS ts, avg(lat) AS lat, avg(lon) AS lon, count(*)::int * 10 AS minutes
       FROM islands GROUP BY mmsi, other, island HAVING count(*) >= 6`,
    );

    const detectors = [
      ['position_jump', 'jumps'],
      ['dark_gap', 'dark'],
      ['loiter_at_sea', 'loiter'],
      ['rendezvous', 'meet'],
    ] as const;
    const days = cov.hours_with_data / 24;
    const summary = [];
    for (const [name, table] of detectors) {
      const [r] = await rows(`SELECT count(*)::int AS events, count(DISTINCT mmsi)::int AS ships FROM ${table}`);
      summary.push({ detector: name, ...r, per_day: Math.round(r.events / days) });
    }
    const [raw] = await rows(`SELECT count(*)::int AS n FROM silent`);
    console.log(`\ncandidates over ${cov.hours_with_data} h of data`);
    console.table(summary);
    console.log(`silent for 60 min before the "were others still heard?" check: ${raw.n}`);
    const [back] = await rows(
      `SELECT count(*) FILTER (WHERE reappeared)::int AS back,
              count(*) FILTER (WHERE reappeared AND minutes <= 180)::int AS back_soon FROM dark`,
    );
    console.log(`dark_gap ships heard again later: ${back.back} (within 3 h: ${back.back_soon})`);

    for (const [name, table] of detectors) {
      const sample = await rows(
        `SELECT e.*, v.name FROM ${table} e LEFT JOIN vessels v USING (mmsi) ORDER BY random() LIMIT 3`,
      );
      if (!sample.length) continue;
      console.log(`\n${name}: samples to check by hand`);
      console.table(
        sample.map((s) => ({ ...s, ts: s.ts.toISOString().slice(0, 16), lat: Number(s.lat).toFixed(3), lon: Number(s.lon).toFixed(3) })),
      );
    }
  }
} finally {
  db.release(true); // drops the temporary tables with the connection
  await pool.end();
}
