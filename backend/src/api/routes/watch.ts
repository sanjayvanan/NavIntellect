import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { config } from '../../config.js';
import { audit } from '../../db/audit.js';
import { pool, withTransaction } from '../../db/pool.js';
import { getSettings } from '../../settings/appSettings.js';
import { WATCH_TYPES } from '../../watch/detectors.js';
import { watchStatusKey } from '../../watch/index.js';
import { requireRole } from '../auth/guard.js';
import { bboxParam, bboxSql, notFound, parse, uuidParam } from '../errors.js';

/**
 * AI watch events (docs/AI_WATCH.md). Signed-in users read them; operators mark each one useful or
 * a false alarm (the share marked useful is how the rules are judged and tuned).
 *   GET  /api/watch/events?status=open|reviewed|all&ongoing=&type=&mmsi=&bbox=&hours=&min_score=&sort=score|recent&limit=
 *   GET  /api/watch/events/:id
 *   POST /api/watch/events/:id/verdict  { verdict: 'useful' | 'false_alarm', note? }   (operator)
 *   GET  /api/watch/summary   status of the detectors, open counts, verdicts so far
 */

const COLUMNS = `
  e.id, e.type, e.mmsi, v.name AS vessel_name, v.ship_type_label AS vessel_type,
  e.other_mmsi, o.name AS other_vessel_name, o.ship_type_label AS other_vessel_type,
  e.score, e.lat AS latitude, e.lon AS longitude, e.facts, e.reasons,
  e.started_at, e.detected_at, e.updated_at, e.ended_at,
  e.verdict, e.verdict_note, e.verdict_at, u.email AS verdict_by_email`;
const FROM = `
  (SELECT w.*, ST_Y(w.geom::geometry)::float8 AS lat, ST_X(w.geom::geometry)::float8 AS lon FROM watch_events w) e
  LEFT JOIN vessels v ON v.mmsi = e.mmsi
  LEFT JOIN vessels o ON o.mmsi = e.other_mmsi
  LEFT JOIN users u ON u.id = e.verdict_by`;

const listQuery = z.object({
  status: z.enum(['open', 'reviewed', 'all']).default('open'),
  /** true: still going on; false: ended. */
  ongoing: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  type: z.enum(WATCH_TYPES as [string, ...string[]]).optional(),
  mmsi: z.coerce.number().int().positive().optional(),
  bbox: bboxParam.optional(),
  hours: z.coerce.number().min(1).max(24 * 30).default(72),
  min_score: z.coerce.number().int().min(0).max(100).optional(),
  sort: z.enum(['score', 'recent']).default('score'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const verdictBody = z.object({
  verdict: z.enum(['useful', 'false_alarm']),
  note: z.string().trim().max(500).optional(),
});

export async function watchRoutes(app: FastifyInstance, opts: { redis: Redis }) {
  const viewer = { preHandler: requireRole('viewer') };

  app.get('/api/watch/events', viewer, async (req) => {
    const q = parse(listQuery, req.query);
    const params: unknown[] = [];
    const where: string[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.status === 'open') where.push('e.verdict IS NULL');
    if (q.status === 'reviewed') where.push('e.verdict IS NOT NULL');
    if (q.ongoing === true) where.push('e.ended_at IS NULL');
    if (q.ongoing === false) where.push('e.ended_at IS NOT NULL');
    if (q.type) add('e.type = ?', q.type);
    if (q.mmsi) add('(e.mmsi = ? OR e.other_mmsi = ?)', q.mmsi);
    if (q.min_score !== undefined) add('e.score >= ?', q.min_score);
    add(`e.updated_at > now() - make_interval(hours => ?::int)`, Math.round(q.hours));
    if (q.bbox) {
      params.push(...q.bbox);
      where.push(bboxSql('e', params.length - 3));
    }
    params.push(q.limit);
    const order = q.sort === 'recent' ? 'e.detected_at DESC' : '(e.ended_at IS NULL) DESC, e.score DESC, e.detected_at DESC';
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM ${FROM} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT $${params.length}`,
      params,
    );
    return rows;
  });

  app.get('/api/watch/events/:id', viewer, async (req) => {
    const { id } = parse(uuidParam, req.params);
    const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${FROM} WHERE e.id = $1`, [id]);
    if (!rows[0]) throw notFound('Watch event');
    return rows[0];
  });

  app.post('/api/watch/events/:id/verdict', { preHandler: requireRole('operator') }, async (req) => {
    const { id } = parse(uuidParam, req.params);
    const body = parse(verdictBody, req.body ?? {});
    return withTransaction(async (c) => {
      const { rowCount } = await c.query(
        `UPDATE watch_events SET verdict = $2, verdict_note = $3, verdict_by = $4, verdict_at = now() WHERE id = $1`,
        [id, body.verdict, body.note || null, req.user!.id],
      );
      if (!rowCount) throw notFound('Watch event');
      await audit(req.user!.id, 'watch.verdict', 'watch_event', id, { verdict: body.verdict, ...(body.note ? { note: body.note } : {}) }, c);
      const { rows } = await c.query(`SELECT ${COLUMNS} FROM ${FROM} WHERE e.id = $1`, [id]);
      return rows[0];
    });
  });

  app.get('/api/watch/summary', viewer, async () => {
    const [status, open, verdicts] = await Promise.all([
      opts.redis.get(watchStatusKey(config.DB_SCHEMA)).catch(() => null),
      pool.query<{ type: string; open: number; ongoing: number; high: number }>(
        `SELECT type, count(*)::int AS open,
                (count(*) FILTER (WHERE ended_at IS NULL))::int AS ongoing,
                (count(*) FILTER (WHERE score >= 60))::int AS high
         FROM watch_events WHERE verdict IS NULL AND updated_at > now() - interval '72 hours'
         GROUP BY type ORDER BY type`,
      ),
      pool.query<{ type: string; useful: number; false_alarm: number }>(
        `SELECT type, (count(*) FILTER (WHERE verdict = 'useful'))::int AS useful,
                (count(*) FILTER (WHERE verdict = 'false_alarm'))::int AS false_alarm
         FROM watch_events WHERE verdict IS NOT NULL GROUP BY type ORDER BY type`,
      ),
    ]);
    const useful = verdicts.rows.reduce((n, r) => n + r.useful, 0);
    const reviewed = useful + verdicts.rows.reduce((n, r) => n + r.false_alarm, 0);
    return {
      // null: the ingestor has not reported yet (not running, or just started)
      status: status ? JSON.parse(status) : null,
      configured_areas: (await getSettings('watch')).areas,
      open: {
        total: open.rows.reduce((n, r) => n + r.open, 0),
        high: open.rows.reduce((n, r) => n + r.high, 0),
        by_type: open.rows,
      },
      verdicts: { reviewed, useful, useful_share: reviewed ? Math.round((useful / reviewed) * 100) / 100 : null, by_type: verdicts.rows },
    };
  });
}
