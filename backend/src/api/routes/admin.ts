import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { AiBudget } from '../../ai/budget.js';
import { config } from '../../config.js';
import { audit } from '../../db/audit.js';
import { pool } from '../../db/pool.js';
import { INGEST_STATS_KEY } from '../../shared/redis.js';
import { envDefaults, getSettings, getSettingsWithMeta, resetSettings, saveSettings, settingsKeySchema } from '../../settings/appSettings.js';
import { watchStatusKey } from '../../watch/index.js';
import { requireRole } from '../auth/guard.js';
import { HttpError, parse } from '../errors.js';

/**
 * Admin only.
 *   GET    /api/admin/settings         AI and AI-watch settings, with the .env defaults and who changed them last
 *   PUT    /api/admin/settings/:key    key = ai | watch; the whole group (validated). Applies within a minute, no restart.
 *   DELETE /api/admin/settings/:key    back to the .env values
 *   GET    /api/admin/dashboard?days=14   AI usage and cost, AI watch, system health
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PACIFIC_DAY = (col: string) => `(${col} AT TIME ZONE 'America/Los_Angeles')::date`;

export async function adminRoutes(app: FastifyInstance, opts: { redis: Redis }) {
  const admin = { preHandler: requireRole('admin') };
  // Same Redis counters as the AI routes, so these are the live numbers.
  const budget = new AiBudget(opts.redis, config.DB_SCHEMA, async () => {
    const s = await getSettings('ai');
    return { daily: s.daily_limit, userDaily: s.user_daily_limit, perMinute: s.per_minute };
  });

  app.get('/api/admin/settings', admin, async () => {
    const [ai, watch] = await Promise.all([getSettingsWithMeta('ai', true), getSettingsWithMeta('watch', true)]);
    const defaults = envDefaults();
    return {
      ai: { ...ai, defaults: defaults.ai },
      watch: { ...watch, defaults: defaults.watch },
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
      ? (await pool.query<{ id: string; email: string; name: string | null; role: string }>(`SELECT id, email, name, role::text FROM users WHERE id = ANY($1::uuid[])`, [top.map((u) => u.user_id)])).rows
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
        db_limit_mb: config.DB_SIZE_LIMIT_MB,
        ships_last_hour: sys.rows[0]!.ships_last_hour,
        open_alerts: sys.rows[0]!.open_alerts,
        users_by_role: sys.rows[0]!.roles ?? {},
      },
    };
  });
}
