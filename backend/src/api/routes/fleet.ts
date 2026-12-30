import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, withTransaction } from '../../db/pool.js';
import { requireRole } from '../auth/guard.js';
import { visibleSql } from '../auth/scope.js';
import { HttpError, mmsiParam, notFound, parse } from '../errors.js';

/**
 * My fleet: the ships a signed-in user follows as their own. Personal to each user.
 *   GET    /api/fleet          { limit, vessels }: each ship with its live position, status and open alerts
 *   POST   /api/fleet          { mmsi, label?, notes? } add a ship (it may not have been heard yet)
 *   PATCH  /api/fleet/:mmsi    { label?, notes? } (null clears)
 *   DELETE /api/fleet/:mmsi
 */

/** Per user: keeps the table small on the free-tier database. */
export const FLEET_LIMIT = 200;
/** No report for this long: the ship is listed as silent. */
const SILENT_MINUTES = 60;

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => s || null)
    .nullable();
const addBody = z.object({ mmsi: mmsiParam.shape.mmsi, label: text(60).optional(), notes: text(500).optional() });
const editBody = z
  .object({ label: text(60).optional(), notes: text(500).optional() })
  .refine((b) => b.label !== undefined || b.notes !== undefined, 'Nothing to change');

/**
 * One fleet ship in the map's ship shape (so the UI can open it like any other ship) plus the
 * fleet fields. Position fields are null until the ship has been heard. $1 = user id.
 */
const FLEET_SELECT = `
  SELECT f.mmsi::int4 AS mmsi, v.uuid::text AS uuid,
         COALESCE(v.name, f.name, 'MMSI ' || f.mmsi) AS track_name,
         COALESCE(v.ship_type_label, 'Vessel') AS type,
         l.lat::float8 AS latitude, l.lon::float8 AS longitude,
         round(COALESCE(l.sog, 0)::numeric, 1)::float8 AS speed_over_ground,
         round(COALESCE(l.cog, 0)::numeric, 1)::float8 AS course_over_ground,
         COALESCE(l.heading, round(l.cog), 0)::float8 AS true_heading,
         (extract(epoch FROM l.ts) * 1000)::float8 AS sensor_timestamp,
         l.msg_type::int4 AS message_type__id,
         v.imo, v.callsign, v.destination, l.nav_status::int4 AS nav_status,
         f.label, f.notes, f.added_at,
         CASE WHEN l.mmsi IS NULL THEN 'no_position'
              WHEN l.ts < now() - make_interval(mins => ${SILENT_MINUTES}) THEN 'silent'
              WHEN COALESCE(l.sog, 0) >= 0.5 THEN 'underway'
              ELSE 'stopped' END AS status,
         (SELECT count(*) FROM alerts a LEFT JOIN zones z ON z.id = a.zone_id
           WHERE a.mmsi = f.mmsi AND a.acknowledged_at IS NULL AND (z.id IS NULL OR ${visibleSql('z', 1)}))::int AS open_alerts,
         (SELECT count(*) FROM watch_events w
           WHERE (w.mmsi = f.mmsi OR w.other_mmsi = f.mmsi) AND w.verdict IS NULL AND w.updated_at > now() - interval '72 hours')::int AS watch_events
  FROM fleet_vessels f
  LEFT JOIN vessels v ON v.mmsi = f.mmsi
  LEFT JOIN vessel_latest l ON l.mmsi = f.mmsi
  WHERE f.user_id = $1`;

export async function fleetRoutes(app: FastifyInstance) {
  const viewer = { preHandler: requireRole('viewer') };

  const one = async (userId: string, mmsi: number) =>
    (await pool.query(`${FLEET_SELECT} AND f.mmsi = $2`, [userId, mmsi])).rows[0];

  app.get('/api/fleet', viewer, async (req) => {
    const { rows } = await pool.query(
      `${FLEET_SELECT} ORDER BY lower(COALESCE(f.label, v.name, f.name)) NULLS LAST, f.mmsi`,
      [req.user!.id],
    );
    return { limit: FLEET_LIMIT, vessels: rows };
  });

  app.post('/api/fleet', viewer, async (req, reply) => {
    const b = parse(addBody, req.body ?? {});
    const userId = req.user!.id;
    await withTransaction(async (c) => {
      // Serialises concurrent adds by one user, so the cap cannot be passed.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('fleet:' || $1::text))`, [userId]);
      const { rows } = await c.query<{ n: number; has: boolean }>(
        `SELECT count(*)::int AS n, COALESCE(bool_or(mmsi = $2), false) AS has FROM fleet_vessels WHERE user_id = $1`,
        [userId, b.mmsi],
      );
      if (rows[0]!.has) throw new HttpError(409, 'This ship is already in your fleet');
      if (rows[0]!.n >= FLEET_LIMIT) throw new HttpError(409, `Your fleet can hold at most ${FLEET_LIMIT} ships. Remove one first.`);
      await c.query(
        `INSERT INTO fleet_vessels (user_id, mmsi, label, notes, name)
         VALUES ($1, $2::int4, $3, $4, (SELECT name FROM vessels WHERE mmsi = $2::int4))`,
        [userId, b.mmsi, b.label ?? null, b.notes ?? null],
      );
    });
    return reply.status(201).send(await one(userId, b.mmsi));
  });

  app.patch('/api/fleet/:mmsi', viewer, async (req) => {
    const { mmsi } = parse(mmsiParam, req.params);
    const b = parse(editBody, req.body ?? {});
    // A field left out keeps its value; null (or an empty string) clears it.
    const { rowCount } = await pool.query(
      `UPDATE fleet_vessels SET label = CASE WHEN $3::boolean THEN $4::text ELSE label END,
                               notes = CASE WHEN $5::boolean THEN $6::text ELSE notes END
       WHERE user_id = $1 AND mmsi = $2`,
      [req.user!.id, mmsi, b.label !== undefined, b.label ?? null, b.notes !== undefined, b.notes ?? null],
    );
    if (!rowCount) throw notFound('Fleet ship');
    return one(req.user!.id, mmsi);
  });

  app.delete('/api/fleet/:mmsi', viewer, async (req, reply) => {
    const { mmsi } = parse(mmsiParam, req.params);
    const { rowCount } = await pool.query(`DELETE FROM fleet_vessels WHERE user_id = $1 AND mmsi = $2`, [req.user!.id, mmsi]);
    if (!rowCount) throw notFound('Fleet ship');
    return reply.status(204).send();
  });
}
