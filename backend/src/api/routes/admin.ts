import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { AiBudget } from '../../ai/budget.js';
import { config } from '../../config.js';
import { audit } from '../../db/audit.js';
import { pool, withTransaction } from '../../db/pool.js';
import { maintenanceOptionsFromSettings, pruneVessels, storageMaintenance } from '../../db/maintenance.js';
import { buildScenario, SHIP_TYPES } from '../../sim/scenario.js';
import { toVoyage } from '../../sim/simulator.js';
import { voyageAt } from '../../sim/voyage.js';
import { distanceM } from '../../watch/detectors.js';
import { INGEST_STATS_KEY } from '../../shared/redis.js';
import { envDefaults, getSettings, getSettingsWithMeta, ingestSettingsSchema, resetSettings, saveSettings, settingsKeySchema } from '../../settings/appSettings.js';
import { boxArea, type Box } from '../../ingest/openwaters.js';
import { watchStatusKey } from '../../watch/index.js';
import { requireRole } from '../auth/guard.js';
import type { IngestSupervisor } from '../ingestSupervisor.js';
import { HttpError, parse } from '../errors.js';

/**
 * Admin only.
 *   GET    /api/admin/settings         AI and AI-watch settings, with the .env defaults and who changed them last
 *   PUT    /api/admin/settings/:key    key = ai | watch; the whole group (validated). Applies within a minute, no restart.
 *   DELETE /api/admin/settings/:key    back to the .env values
 *   GET    /api/admin/dashboard?days=14   AI usage and cost, AI watch, system health
 *   GET    /api/admin/simulations                 simulated ships (last 7 days), with progress and live position
 *   POST   /api/admin/simulations                 start one: { name?, ship_type, from: [lat, lon], to, speed_kn, interval_s, scenario, scenario_minutes }
 *   POST   /api/admin/simulations/:group/stop     stop sending reports (the ship stays on the map until it ages out)
 *   DELETE /api/admin/simulations/:group          stop and remove every trace: map, history, alerts, watch events
 *   GET    /api/admin/storage                     database size, what uses it, track history per day
 *   POST   /api/admin/storage/cleanup             { target, keep_days }: delete one kind of data older than keep_days now
 *   POST   /api/admin/storage/maintenance         run the retention rules and size guard now
 *   GET    /api/admin/ingest                      the live AIS feed: state, whether an ingestor runs, message rate
 *   POST   /api/admin/ingest/start                switch the feed on (and start an ingestor if none is running)
 *   PUT    /api/admin/ingest/areas                { areas: [[[lat, lon], [lat, lon]], ...] }: where ships are followed
 *   POST   /api/admin/ingest/stop                 switch the feed off (simulated ships and clean-up keep running)
 */

/** What can be cleaned up by hand, and how. Tables not listed are never deleted from here. */
const CLEANUP_TARGETS = ['tracks', 'map', 'ships', 'alerts', 'watch', 'ai_traces', 'audit'] as const;
const cleanupBody = z.object({ target: z.enum(CLEANUP_TARGETS), keep_days: z.number().int().min(1).max(3650) });
const DELETE_SQL: Record<string, { table: string; sql: string }> = {
  map: { table: 'vessel_latest', sql: `DELETE FROM vessel_latest WHERE ts < now() - make_interval(days => $1)` },
  alerts: { table: 'alerts', sql: `DELETE FROM alerts WHERE created_at < now() - make_interval(days => $1)` },
  watch: { table: 'watch_events', sql: `DELETE FROM watch_events WHERE detected_at < now() - make_interval(days => $1)` },
  ai_traces: { table: 'ai_requests', sql: `DELETE FROM ai_requests WHERE created_at < now() - make_interval(days => $1)` },
  audit: { table: 'audit_log', sql: `DELETE FROM audit_log WHERE created_at < now() - make_interval(days => $1)` },
};
const dbBytes = async () => Number((await pool.query<{ b: string }>(`SELECT pg_database_size(current_database())::text AS b`)).rows[0]!.b);

const areaOf = (areas: Box[]) => Math.round(areas.reduce((n, b) => n + boxArea(b), 0) * 10) / 10;

const MAX_ACTIVE_SIM_SHIPS = 20;
const latLon = z.tuple([z.number().min(-85).max(85), z.number().min(-180).max(180)]);
const simBody = z
  .object({
    name: z.string().trim().toUpperCase().regex(/^[A-Z0-9 -]{1,14}$/, 'Name: up to 14 letters, digits, spaces or dashes').optional(),
    ship_type: z.enum(Object.keys(SHIP_TYPES) as [keyof typeof SHIP_TYPES, ...(keyof typeof SHIP_TYPES)[]]).default('cargo'),
    from: latLon,
    to: latLon,
    speed_kn: z.number().min(1).max(40).default(12),
    interval_s: z.number().int().min(2).max(60).default(10),
    scenario: z.enum(['none', 'stop', 'dark', 'spoof', 'meet']).default('none'),
    scenario_minutes: z.number().min(1).max(600).default(30),
  })
  .refine((b) => distanceM(b.from[0], b.from[1], b.to[0], b.to[1]) >= 1000, 'Start and end must be at least 1 km apart.')
  .refine((b) => distanceM(b.from[0], b.from[1], b.to[0], b.to[1]) <= 2_000_000, 'Keep the route under 2,000 km.');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PACIFIC_DAY = (col: string) => `(${col} AT TIME ZONE 'America/Los_Angeles')::date`;

export async function adminRoutes(app: FastifyInstance, opts: { redis: Redis; ingest?: IngestSupervisor }) {
  const admin = { preHandler: requireRole('admin') };

  // ---------------------------------------------------------------- live feed

  /**
   * state: 'running' (connected to aisstream), 'connecting', 'paused' (switched off here),
   * 'stopped' (no ingestor process), 'no_key' (the chosen source needs a key the server lacks). While
   * 'connecting', `error` says why it has not connected yet.
   */
  const ingestStatus = async () => {
    const [settings, raw] = await Promise.all([getSettings('ingest', true), opts.redis.get(INGEST_STATS_KEY).catch(() => null)]);
    const stats = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    // Only the aisstream-format provider cannot run without a key (and an address).
    const key = config.AIS_API_KEY || (config.AIS_PROVIDER === 'aisstream' ? config.AISSTREAM_API_KEY : '');
    const configured = config.AIS_PROVIDER === 'openwaters' || Boolean(key && config.AIS_STREAM_URL);
    const feed = (stats?.feed ?? null) as Record<string, unknown> | null;
    const state = !stats ? 'stopped' : !settings.enabled || stats.feed_enabled === false ? 'paused' : !configured ? 'no_key' : stats.connected ? 'running' : 'connecting';
    return {
      state,
      enabled: settings.enabled,
      key_set: Boolean(key),
      /** Where the ships come from, and what that source allows this server. */
      provider: {
        id: config.AIS_PROVIDER,
        name: (feed?.name as string | undefined) ?? (config.AIS_PROVIDER === 'openwaters' ? 'Open Waters AIS' : 'aisstream-compatible feed'),
        credit: (feed?.credit as string | null | undefined) ?? null,
        tier: (feed?.role as string | null | undefined) ?? null,
        area_limit: (feed?.areaLimit as number | null | undefined) ?? null,
        rate_limit: (feed?.rateLimit as number | null | undefined) ?? null,
        area_requested: (feed?.areaRequested as number | undefined) ?? null,
        area_used: (feed?.areaUsed as number | undefined) ?? null,
        /** The areas the source is actually sending (the wanted ones, cut to its limit). */
        boxes: (feed?.boxes as unknown[] | undefined) ?? null,
      },
      /** The areas the admin asked for: [[lat, lon], [lat, lon]] corners. */
      areas: settings.areas,
      process_running: Boolean(stats),
      /** The API runs the ingestor itself (it was not started separately). */
      managed: opts.ingest?.running() ?? false,
      can_start_process: Boolean(opts.ingest),
      connected: Boolean(stats?.connected),
      /** Why the feed is not delivering (e.g. aisstream cannot be reached); the ingestor keeps retrying. */
      error: state === 'running' || state === 'connecting' ? ((stats?.feedError as string | null | undefined) ?? null) : null,
      messages_per_second: Number(stats?.msgPerSec ?? 0),
      last_message_at: stats?.lastMessageAt ? new Date(Number(stats.lastMessageAt)).toISOString() : null,
      started_at: stats?.startedAt ? new Date(Number(stats.startedAt)).toISOString() : null,
    };
  };
  /** Waits (briefly) for the ingestor to act on a switch, so the answer already shows the result. */
  const settled = async (done: (s: Awaited<ReturnType<typeof ingestStatus>>) => boolean, ms: number) => {
    const until = Date.now() + ms;
    for (;;) {
      const s = await ingestStatus();
      if (done(s) || Date.now() >= until) return s;
      await new Promise((r) => setTimeout(r, 500));
    }
  };

  app.get('/api/admin/ingest', admin, async () => ingestStatus());

  app.post('/api/admin/ingest/start', admin, async (req) => {
    await saveSettings('ingest', { ...(await getSettings('ingest', true)), enabled: true }, req.user!.id);
    // No ingestor heard from: run one from here (it reads the switch when it starts).
    const before = await ingestStatus();
    const spawned = !before.process_running && Boolean(opts.ingest?.start());
    await audit(req.user!.id, 'ingest.start', 'ingest', null, { spawned });
    // Nothing to wait for when there is no ingestor and this API cannot start one.
    if (!before.process_running && !spawned) return ingestStatus();
    return settled((s) => s.state === 'running' || s.state === 'no_key' || Boolean(s.error), before.process_running ? 8000 : 15_000);
  });

  // Where ships are followed. The source limits the total area; what fits is in provider.boxes.
  app.put('/api/admin/ingest/areas', admin, async (req) => {
    const { areas } = parse(ingestSettingsSchema.pick({ areas: true }), req.body ?? {});
    const before = await ingestStatus();
    await saveSettings('ingest', { enabled: before.enabled, areas }, req.user!.id);
    await audit(req.user!.id, 'ingest.areas', 'ingest', null, { areas });
    if (!before.process_running || !before.enabled) return ingestStatus();
    // The ingestor reconnects with the new areas within a few seconds.
    const want = JSON.stringify(areas);
    return settled((s) => JSON.stringify(s.areas) === want && s.connected && s.provider.area_requested != null && Math.abs(s.provider.area_requested - areaOf(areas)) < 0.2, 9000);
  });

  app.post('/api/admin/ingest/stop', admin, async (req) => {
    await saveSettings('ingest', { ...(await getSettings('ingest', true)), enabled: false }, req.user!.id);
    await audit(req.user!.id, 'ingest.stop', 'ingest', null, {});
    return settled((s) => !s.process_running || !s.connected, 8000);
  });

  // Same Redis counters as the AI routes, so these are the live numbers.
  const budget = new AiBudget(opts.redis, config.DB_SCHEMA, async () => {
    const s = await getSettings('ai');
    return { daily: s.daily_limit, userDaily: s.user_daily_limit, perMinute: s.per_minute };
  });

  app.get('/api/admin/settings', admin, async () => {
    const [ai, watch, storage] = await Promise.all([getSettingsWithMeta('ai', true), getSettingsWithMeta('watch', true), getSettingsWithMeta('storage', true)]);
    const defaults = envDefaults();
    return {
      ai: { ...ai, defaults: defaults.ai },
      watch: { ...watch, defaults: defaults.watch },
      storage: { ...storage, defaults: defaults.storage },
      // Read-only here: secrets and the model stay in .env.
      server: { gemini_key_set: Boolean(config.GEMINI_API_KEY), model: config.GEMINI_MODEL, embed_model: config.GEMINI_EMBED_MODEL },
    };
  });

  app.put('/api/admin/settings/:key', admin, async (req) => {
    const { key } = parse(z.object({ key: settingsKeySchema }), req.params);
    let saved: unknown;
    try {
      saved = await saveSettings(key, req.body, req.user!.id);
    } catch (err) {
      if (err instanceof z.ZodError) throw new HttpError(400, err.issues[0]?.message ?? 'Invalid settings', err.issues);
      throw err;
    }
    await audit(req.user!.id, 'settings.update', 'settings', null, { key, value: saved });
    return getSettingsWithMeta(key, true);
  });

  app.delete('/api/admin/settings/:key', admin, async (req) => {
    const { key } = parse(z.object({ key: settingsKeySchema }), req.params);
    await resetSettings(key);
    await audit(req.user!.id, 'settings.reset', 'settings', null, { key });
    return getSettingsWithMeta(key, true);
  });

  // ---------------------------------------------------------------- simulator

  app.get('/api/admin/simulations', admin, async () => {
    const { rows } = await pool.query(
      `SELECT s.*, u.email AS created_by_email, l.lat AS last_lat, l.lon AS last_lon, l.ts AS last_report,
              (SELECT count(*) FROM alerts a WHERE a.mmsi = s.mmsi AND a.created_at >= s.started_at)::int AS alerts,
              (SELECT count(*) FROM watch_events w WHERE (w.mmsi = s.mmsi OR w.other_mmsi = s.mmsi) AND w.detected_at >= s.started_at)::int AS watch_events
       FROM simulations s LEFT JOIN users u ON u.id = s.created_by LEFT JOIN vessel_latest l ON l.mmsi = s.mmsi
       WHERE s.created_at > now() - interval '7 days'
       ORDER BY s.created_at DESC, s.role, s.mmsi LIMIT 200`,
    );
    const now = Date.now();
    return rows.map((r) => {
      const st = voyageAt(toVoyage(r), now);
      const status = r.stopped_at ? 'stopped' : r.finished_at || st.done ? 'arrived' : st.phase;
      return {
        id: r.id, group_id: r.group_id, role: r.role, mmsi: r.mmsi, name: r.name, ship_type: r.ship_type,
        from: [r.from_lat, r.from_lon], to: [r.to_lat, r.to_lon], speed_kn: Number(r.speed_kn), interval_s: r.interval_s,
        scenario: r.scenario, event_kind: r.event_kind, event_at_min: Number(r.event_at_min), event_min: Number(r.event_min),
        started_at: r.started_at, finished_at: r.finished_at, stopped_at: r.stopped_at, created_by_email: r.created_by_email,
        status,
        progress: r.stopped_at ? null : Math.round(st.progress * 100),
        minutes_left: r.stopped_at || status === 'arrived' ? 0 : Math.round(st.minutesLeft),
        position: r.last_lat != null ? { lat: r.last_lat, lon: r.last_lon, at: r.last_report } : null,
        alerts: r.alerts,
        watch_events: r.watch_events,
      };
    });
  });

  app.post('/api/admin/simulations', admin, async (req) => {
    const b = parse(simBody, req.body ?? {});
    return withTransaction(async (c) => {
      await c.query(`LOCK TABLE simulations IN SHARE ROW EXCLUSIVE MODE`);
      const { rows: counts } = await c.query<{ active: number; next: number }>(
        `SELECT (count(*) FILTER (WHERE finished_at IS NULL AND stopped_at IS NULL))::int AS active,
                COALESCE(max(mmsi), 999000000)::int + 1 AS next
         FROM simulations`,
      );
      const name = b.name ?? `SIM ${String(counts[0]!.next - 999000000).padStart(3, '0')}`;
      const ships = buildScenario({
        name, shipType: b.ship_type, from: b.from, to: b.to, speedKn: b.speed_kn, intervalS: b.interval_s,
        scenario: b.scenario, minutes: b.scenario_minutes,
      });
      if (counts[0]!.active + ships.length > MAX_ACTIVE_SIM_SHIPS) {
        throw new HttpError(409, `At most ${MAX_ACTIVE_SIM_SHIPS} simulated ships at once. Stop or remove some first.`);
      }
      const { rows: g } = await c.query<{ id: string }>(`SELECT gen_random_uuid() AS id`);
      const group = g[0]!.id;
      let mmsi = counts[0]!.next;
      for (const s of ships) {
        await c.query(
          `INSERT INTO simulations (group_id, role, mmsi, name, ship_type, from_lat, from_lon, to_lat, to_lon, speed_kn, interval_s,
                                    scenario, event_kind, event_at_min, event_min, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
          [group, s.role, mmsi++, s.name.slice(0, 20), s.shipType, s.fromLat, s.fromLon, s.toLat, s.toLon, s.speedKn, s.intervalS,
           b.scenario, s.eventKind, s.eventAtMin, s.eventMin, req.user!.id],
        );
      }
      await audit(req.user!.id, 'simulation.start', 'simulation', group, { name, scenario: b.scenario, ships: ships.length }, c);
      return { group_id: group, ships: ships.length, first_mmsi: mmsi - ships.length };
    });
  });

  const groupParam = z.object({ group: z.uuid() });

  app.post('/api/admin/simulations/:group/stop', admin, async (req) => {
    const { group } = parse(groupParam, req.params);
    const { rowCount } = await pool.query(
      `UPDATE simulations SET stopped_at = now() WHERE group_id = $1 AND stopped_at IS NULL AND finished_at IS NULL`,
      [group],
    );
    await audit(req.user!.id, 'simulation.stop', 'simulation', group);
    return { stopped: rowCount ?? 0 };
  });

  app.delete('/api/admin/simulations/:group', admin, async (req) => {
    const { group } = parse(groupParam, req.params);
    // Stop first and give the ingestor time to notice (it reloads every 3 s and flushes every
    // second), so no report already on its way brings the ship back after it is deleted.
    const { rows: found } = await pool.query<{ running: boolean }>(
      `UPDATE simulations SET stopped_at = COALESCE(stopped_at, now()) WHERE group_id = $1
       RETURNING (finished_at IS NULL AND stopped_at = now()) AS running`,
      [group],
    );
    if (!found.length) throw new HttpError(404, 'Simulation not found');
    if (found.some((r) => r.running)) await new Promise((r) => setTimeout(r, 5000));
    return withTransaction(async (c) => {
      const { rows } = await c.query<{ mmsi: number }>(`SELECT mmsi FROM simulations WHERE group_id = $1`, [group]);
      if (!rows.length) throw new HttpError(404, 'Simulation not found');
      const mmsis = rows.map((r) => r.mmsi).filter((m) => m >= 999_000_000); // never anything but simulated ships
      await c.query(`DELETE FROM watch_events WHERE mmsi = ANY($1::int4[]) OR other_mmsi = ANY($1::int4[])`, [mmsis]);
      await c.query(`DELETE FROM alerts WHERE mmsi = ANY($1::int4[])`, [mmsis]);
      await c.query(`DELETE FROM zone_presence WHERE mmsi = ANY($1::int4[])`, [mmsis]);
      await c.query(`DELETE FROM vessel_positions WHERE mmsi = ANY($1::int4[])`, [mmsis]);
      await c.query(`DELETE FROM vessel_tracks WHERE mmsi = ANY($1::int4[])`, [mmsis]);
      await c.query(`DELETE FROM vessels WHERE mmsi = ANY($1::int4[])`, [mmsis]); // vessel_latest cascades
      await c.query(`DELETE FROM simulations WHERE group_id = $1`, [group]);
      await audit(req.user!.id, 'simulation.remove', 'simulation', group, { mmsis }, c);
      return { removed: mmsis.length };
    });
  });

  // ---------------------------------------------------------------- storage

  app.get('/api/admin/storage', admin, async () => {
    const [total, tables, days, counts, settings] = await Promise.all([
      dbBytes(),
      pool.query<{ grp: string; bytes: string }>(
        `SELECT CASE WHEN c.relname ~ '^vessel_positions' THEN 'vessel_positions'
                     WHEN c.relname ~ '^vessel_tracks' THEN 'vessel_tracks' ELSE c.relname END AS grp,
                sum(pg_total_relation_size(c.oid))::text AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema() AND c.relkind = 'r'
         GROUP BY 1 ORDER BY sum(pg_total_relation_size(c.oid)) DESC`,
      ),
      pool.query<{ day: Date; bytes: string }>(`SELECT day, bytes::text FROM track_partitions() ORDER BY day`),
      pool.query(
        `SELECT (SELECT count(*) FROM vessel_latest)::int AS map_ships,
                (SELECT min(ts) FROM vessel_latest) AS map_oldest,
                (SELECT count(*) FROM vessels)::int AS ships,
                (SELECT count(*) FROM alerts)::int AS alerts, (SELECT min(created_at) FROM alerts) AS alerts_oldest,
                (SELECT count(*) FROM watch_events)::int AS watch, (SELECT min(detected_at) FROM watch_events) AS watch_oldest,
                (SELECT count(*) FROM ai_requests)::int AS ai_traces, (SELECT min(created_at) FROM ai_requests) AS ai_traces_oldest,
                (SELECT count(*) FROM audit_log)::int AS audit, (SELECT min(created_at) FROM audit_log) AS audit_oldest`,
      ),
      getSettings('storage'),
    ]);
    const schemaBytes = tables.rows.reduce((n, r) => n + Number(r.bytes), 0);
    return {
      total_bytes: total,
      limit_mb: settings.db_limit_mb,
      guard_percent: settings.guard_percent,
      tables: [
        ...tables.rows.map((r) => ({ table: r.grp, bytes: Number(r.bytes) })),
        // Supabase's own schemas (auth, storage, extensions) and Postgres internals count too.
        { table: '_other', bytes: Math.max(0, total - schemaBytes) },
      ],
      track_days: days.rows.map((r) => ({ day: r.day.toISOString().slice(0, 10), bytes: Number(r.bytes) })),
      counts: counts.rows[0],
    };
  });

  app.post('/api/admin/storage/cleanup', admin, async (req) => {
    const { target, keep_days } = parse(cleanupBody, req.body ?? {});
    const before = await dbBytes();
    let deleted = 0;
    let unit = 'rows';
    if (target === 'tracks') {
      // Whole days of history: dropping a partition gives the space back at once. Today is always kept.
      const { rows } = await pool.query<{ n: number }>(
        `SELECT drop_track_partitions_before(date_trunc('day', now(), 'UTC') - make_interval(days => $1 - 1)) AS n`,
        [keep_days],
      );
      deleted = rows[0]!.n;
      unit = 'days';
    } else if (target === 'ships') {
      deleted = await pruneVessels(keep_days);
    } else {
      const d = DELETE_SQL[target]!;
      deleted = (await pool.query(d.sql, [keep_days])).rowCount ?? 0;
      // Lets Postgres reuse the space at once (the file itself only shrinks with VACUUM FULL).
      if (deleted) await pool.query(`VACUUM (ANALYZE) ${d.table}`).catch(() => {});
    }
    if (target === 'ships' && deleted) await pool.query(`VACUUM (ANALYZE) vessels`).catch(() => {});
    const after = await dbBytes();
    await audit(req.user!.id, 'storage.cleanup', 'storage', null, { target, keep_days, deleted, unit });
    return { target, keep_days, deleted, unit, before_bytes: before, after_bytes: after };
  });

  app.post('/api/admin/storage/maintenance', admin, async (req) => {
    const before = await dbBytes();
    await storageMaintenance(await maintenanceOptionsFromSettings());
    const after = await dbBytes();
    await audit(req.user!.id, 'storage.maintenance', 'storage', null, {});
    return { before_bytes: before, after_bytes: after };
  });

  app.get('/api/admin/dashboard', admin, async (req) => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(30).default(14) }), req.query);
    const [aiSettings, watchSettings, totals, perUser, daily, features, tools, watchStatus, watchOpen, watchVerdicts, watchDaily, ingest, sys] =
      await Promise.all([
        getSettings('ai'),
        getSettings('watch'),
        budget.totals(),
        budget.perUserToday(),
        pool.query(
          `WITH d AS (
             SELECT generate_series(${PACIFIC_DAY('now()')} - ($1::int - 1), ${PACIFIC_DAY('now()')}, interval '1 day')::date AS day
           )
           SELECT d.day::text AS day,
                  (count(r.id) FILTER (WHERE r.outcome <> 'cache_hit'))::int AS requests,
                  (count(r.id) FILTER (WHERE r.outcome = 'cache_hit'))::int AS cache_hits,
                  (count(r.id) FILTER (WHERE r.outcome = 'error'))::int AS errors,
                  COALESCE(sum(r.prompt_tokens), 0)::int AS input_tokens,
                  COALESCE(sum(r.output_tokens), 0)::int AS output_tokens,
                  round(COALESCE(sum(r.cost_usd), 0), 4)::float8 AS cost_usd
           FROM d LEFT JOIN ai_requests r ON ${PACIFIC_DAY('r.created_at')} = d.day
           GROUP BY d.day ORDER BY d.day`,
          [days],
        ),
        pool.query(
          `SELECT feature,
                  count(DISTINCT run_id)::int AS runs,
                  (count(*) FILTER (WHERE outcome <> 'cache_hit'))::int AS requests,
                  (count(*) FILTER (WHERE outcome = 'cache_hit'))::int AS cache_hits,
                  (count(*) FILTER (WHERE outcome = 'error'))::int AS errors,
                  round(percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE outcome <> 'cache_hit'))::int AS p50_ms,
                  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE outcome <> 'cache_hit'))::int AS p95_ms,
                  sum(prompt_tokens + output_tokens)::int AS tokens,
                  round(sum(cost_usd), 4)::float8 AS cost_usd
           FROM ai_requests WHERE created_at > now() - make_interval(days => $1)
           GROUP BY feature ORDER BY requests DESC`,
          [days],
        ),
        pool.query(
          `SELECT t->>'name' AS tool, count(*)::int AS calls,
                  (count(*) FILTER (WHERE (t->>'ok')::boolean IS FALSE))::int AS failures,
                  round(avg((t->>'ms')::numeric))::int AS avg_ms
           FROM ai_requests, jsonb_array_elements(tool_calls) t
           WHERE created_at > now() - make_interval(days => $1)
           GROUP BY 1 ORDER BY calls DESC`,
          [days],
        ),
        opts.redis.get(watchStatusKey(config.DB_SCHEMA)).catch(() => null),
        pool.query(
          `SELECT type, count(*)::int AS open, (count(*) FILTER (WHERE ended_at IS NULL))::int AS ongoing,
                  (count(*) FILTER (WHERE score >= 60))::int AS high
           FROM watch_events WHERE verdict IS NULL AND updated_at > now() - interval '72 hours'
           GROUP BY type ORDER BY type`,
        ),
        pool.query(
          `SELECT type, (count(*) FILTER (WHERE verdict = 'useful'))::int AS useful,
                  (count(*) FILTER (WHERE verdict = 'false_alarm'))::int AS false_alarm
           FROM watch_events WHERE verdict IS NOT NULL GROUP BY type ORDER BY type`,
        ),
        pool.query(
          `WITH d AS (SELECT generate_series(current_date - ($1::int - 1), current_date, interval '1 day')::date AS day)
           SELECT d.day::text AS day,
                  (count(w.id) FILTER (WHERE w.type = 'dark_gap'))::int AS dark_gap,
                  (count(w.id) FILTER (WHERE w.type = 'dark_jump'))::int AS dark_jump,
                  (count(w.id) FILTER (WHERE w.type = 'position_jump'))::int AS position_jump,
                  (count(w.id) FILTER (WHERE w.type = 'loiter_at_sea'))::int AS loiter_at_sea,
                  (count(w.id) FILTER (WHERE w.type = 'rendezvous'))::int AS rendezvous
           FROM d LEFT JOIN watch_events w ON w.detected_at::date = d.day
           GROUP BY d.day ORDER BY d.day`,
          [days],
        ),
        opts.redis.get(INGEST_STATS_KEY).catch(() => null),
        pool.query<{ db_mb: number; ships_last_hour: number; open_alerts: number; roles: Record<string, number> | null }>(
          `SELECT round(pg_database_size(current_database()) / 1048576.0)::int AS db_mb,
                  (SELECT count(*) FROM vessel_latest WHERE ts > now() - interval '1 hour')::int AS ships_last_hour,
                  (SELECT count(*) FROM alerts WHERE acknowledged_at IS NULL)::int AS open_alerts,
                  (SELECT jsonb_object_agg(role, n) FROM (SELECT role::text, count(*)::int AS n FROM users GROUP BY role) r) AS roles`,
        ),
      ]);

    // Names for today's top users (Redis keeps only ids).
    const top = perUser.filter((u) => UUID.test(u.user_id)).slice(0, 10);
    const users = top.length
      ? (await pool.query<{ id: string; email: string; name: string | null; role: string }>(`SELECT id, email::text AS email, display_name AS name, role::text AS role FROM users WHERE id = ANY($1::uuid[])`, [top.map((u) => u.user_id)])).rows
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    const others = perUser.filter((u) => !UUID.test(u.user_id)).reduce((n, u) => n + u.used, 0);

    const useful = watchVerdicts.rows.reduce((n, r) => n + r.useful, 0);
    const reviewed = useful + watchVerdicts.rows.reduce((n, r) => n + r.false_alarm, 0);
    const sum = (rows: Record<string, number>[], k: string) => rows.reduce((n, r) => n + Number(r[k] ?? 0), 0);

    return {
      days,
      ai: {
        key_set: Boolean(config.GEMINI_API_KEY),
        enabled: aiSettings.enabled && Boolean(config.GEMINI_API_KEY),
        model: config.GEMINI_MODEL,
        today: {
          day_pacific: totals.day,
          used: totals.used_today,
          limit: totals.limits.daily,
          left: Math.max(0, totals.limits.daily - totals.used_today),
          this_minute: totals.used_this_minute,
          per_minute_limit: totals.limits.perMinute,
          user_daily_limit: totals.limits.userDaily,
        },
        users_today: [
          ...top.map((u) => ({ user_id: u.user_id, email: byId.get(u.user_id)?.email ?? null, name: byId.get(u.user_id)?.name ?? null, role: byId.get(u.user_id)?.role ?? null, used: u.used })),
          ...(others ? [{ user_id: null, email: null, name: 'Evals and scripts', role: null, used: others }] : []),
        ],
        daily: daily.rows,
        period: {
          requests: sum(daily.rows, 'requests'),
          cache_hits: sum(daily.rows, 'cache_hits'),
          errors: sum(daily.rows, 'errors'),
          tokens: sum(daily.rows, 'input_tokens') + sum(daily.rows, 'output_tokens'),
          cost_usd: Math.round(sum(daily.rows, 'cost_usd') * 10_000) / 10_000,
          price: { input_per_m: config.AI_PRICE_INPUT_PER_M, output_per_m: config.AI_PRICE_OUTPUT_PER_M },
        },
        by_feature: features.rows,
        tools: tools.rows,
        quota_note:
          "These are the app's own limits and counts. Google does not report the free-tier quota left through the API; check it at aistudio.google.com/rate-limit and keep the daily limit at or below it.",
      },
      watch: {
        settings: watchSettings,
        status: watchStatus ? JSON.parse(watchStatus) : null,
        open: { total: sum(watchOpen.rows, 'open'), high: sum(watchOpen.rows, 'high'), by_type: watchOpen.rows },
        verdicts: { reviewed, useful, useful_share: reviewed ? Math.round((useful / reviewed) * 100) / 100 : null, by_type: watchVerdicts.rows },
        daily: watchDaily.rows,
      },
      system: {
        ingest: ingest ? JSON.parse(ingest) : null,
        db_mb: sys.rows[0]!.db_mb,
        db_limit_mb: (await getSettings('storage')).db_limit_mb,
        ships_last_hour: sys.rows[0]!.ships_last_hour,
        open_alerts: sys.rows[0]!.open_alerts,
        users_by_role: sys.rows[0]!.roles ?? {},
      },
    };
  });
}
