import type pg from 'pg';
import { pool, withTransaction } from '../db/pool.js';
import type { WatchEnd, WatchOutput, WatchRaise } from './detectors.js';
import { scoreEvent, type EventContext } from './score.js';

/**
 * Writes what the detectors found to watch_events. Each ongoing (type, ship, other ship) has one
 * row that is updated with fresh facts, never repeated; one that ended less than 2 hours ago is
 * reopened instead of starting a new row (a ship that drops out twice in an hour is one event).
 * New rows are capped per day, so a noisy rule can never fill the 500 MB database.
 */

const REOPEN_HOURS = 2;

export interface PersistResult {
  created: number;
  updated: number;
  ended: number;
  dropped: number;
  capped: number;
}

/** Ship types and nearby shared zones for each new or updated event (two small queries). */
async function contexts(client: pg.ClientBase, raise: WatchRaise[]): Promise<EventContext[]> {
  const mmsis = [...new Set(raise.flatMap((r) => (r.other ? [r.mmsi, r.other] : [r.mmsi])))];
  const [types, zones] = await Promise.all([
    client.query<{ mmsi: number; ship_type: number | null }>(`SELECT mmsi, ship_type FROM vessels WHERE mmsi = ANY($1::int4[])`, [mmsis]),
    client.query<{ i: string; in_harbour: boolean; restricted: string | null }>(
      `SELECT u.i::text AS i,
              COALESCE(bool_or(z.kind IN ('port', 'anchorage') AND ST_Covers(z.geom, u.g)), false) AS in_harbour,
              (array_agg(z.name ORDER BY ST_Distance(z.geom, u.g)) FILTER (WHERE z.kind = 'restricted'))[1] AS restricted
       FROM (SELECT i, ST_SetSRID(ST_MakePoint(lon, lat), 4326)::geography AS g
             FROM unnest($1::float8[], $2::float8[]) WITH ORDINALITY AS t(lat, lon, i)) u
       LEFT JOIN zones z ON z.active AND z.owner_id IS NULL AND ST_DWithin(z.geom, u.g, 5000)
       GROUP BY u.i`,
      [raise.map((r) => r.lat), raise.map((r) => r.lon)],
    ),
  ]);
  const typeOf = new Map(types.rows.map((r) => [r.mmsi, r.ship_type]));
  const zoneOf = new Map(zones.rows.map((r) => [Number(r.i), r]));
  return raise.map((r, idx) => ({
    shipType: typeOf.get(r.mmsi) ?? null,
    otherShipType: r.other ? (typeOf.get(r.other) ?? null) : null,
    inHarbour: zoneOf.get(idx + 1)?.in_harbour ?? false,
    nearRestricted: zoneOf.get(idx + 1)?.restricted ?? null,
  }));
}

async function upsert(client: pg.ClientBase, r: WatchRaise, ctx: EventContext, cap: { left: number }): Promise<'created' | 'updated' | 'dropped' | 'capped'> {
  const scored = scoreEvent(r.type, r.facts, ctx);
  if (scored.drop) return 'dropped';
  const facts = JSON.stringify({ ...r.facts, ...(ctx.nearRestricted ? { near_restricted_zone: ctx.nearRestricted } : {}) });
  const reasons = JSON.stringify(scored.reasons);
  const { rowCount } = await client.query(
    `UPDATE watch_events SET
       ended_at = CASE WHEN $4::boolean THEN now() END,
       updated_at = now(), score = $5, reasons = $6::jsonb, facts = facts || $7::jsonb,
       geom = ST_SetSRID(ST_MakePoint($9::float8, $8::float8), 4326)::geography
     WHERE id = (SELECT id FROM watch_events
                 WHERE type = $1 AND mmsi = $2 AND COALESCE(other_mmsi, 0) = COALESCE($3::int4, 0)
                   AND (ended_at IS NULL OR ended_at > now() - make_interval(hours => ${REOPEN_HOURS}))
                 ORDER BY ended_at DESC NULLS FIRST LIMIT 1)`,
    [r.type, r.mmsi, r.other, Boolean(r.oneOff), scored.score, reasons, facts, r.lat, r.lon],
  );
  if (rowCount) return 'updated';
  if (cap.left <= 0) return 'capped';
  cap.left--;
  await client.query(
    `INSERT INTO watch_events (type, mmsi, other_mmsi, score, geom, facts, reasons, started_at, ended_at)
     VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($6::float8, $5::float8), 4326)::geography, $7::jsonb, $8::jsonb, $9, CASE WHEN $10::boolean THEN now() END)`,
    [r.type, r.mmsi, r.other, scored.score, r.lat, r.lon, facts, reasons, r.startedAt, Boolean(r.oneOff)],
  );
  return 'created';
}

async function end(client: pg.ClientBase, e: WatchEnd): Promise<number> {
  const { rowCount } = await client.query(
    `UPDATE watch_events SET ended_at = now(), updated_at = now(), facts = facts || $4::jsonb
     WHERE type = $1 AND mmsi = $2 AND COALESCE(other_mmsi, 0) = COALESCE($3::int4, 0) AND ended_at IS NULL`,
    [e.type, e.mmsi, e.other, JSON.stringify(e.facts)],
  );
  return rowCount ?? 0;
}

export async function persistWatch(out: WatchOutput, maxPerDay: number): Promise<PersistResult> {
  const res: PersistResult = { created: 0, updated: 0, ended: 0, dropped: 0, capped: 0 };
  if (!out.raise.length && !out.end.length) return res;
  return withTransaction(async (client) => {
    // Ends first: a ship heard again ends its dark_gap before a dark_jump for it is written.
    for (const e of out.end) res.ended += await end(client, e);
    if (out.raise.length) {
      const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM watch_events WHERE detected_at > now() - interval '24 hours'`);
      const cap = { left: Math.max(0, maxPerDay - rows[0]!.n) };
      const ctxs = await contexts(client, out.raise);
      for (let i = 0; i < out.raise.length; i++) res[await upsert(client, out.raise[i]!, ctxs[i]!, cap)]++;
    }
    return res;
  });
}

/** Ends every ongoing event (the watch was switched off or its areas changed: nobody watches them now). */
export async function endAllOngoing(reason: string): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE watch_events SET ended_at = now(), updated_at = now(), facts = facts || jsonb_build_object('ended_because', $1::text)
     WHERE ended_at IS NULL`,
    [reason],
  );
  return rowCount ?? 0;
}
