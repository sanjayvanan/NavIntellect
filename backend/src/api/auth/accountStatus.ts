import { pool } from '../../db/pool.js';
import { logger } from '../../shared/logger.js';
import type { Role } from './tokens.js';

/**
 * Current role of each signed-in account, so disabling or demoting someone takes effect within
 * CACHE_MS instead of when their access token expires. Database trouble keeps the last known answer.
 */
const CACHE_MS = 30_000;
const MAX_ENTRIES = 5000;
export type AccountStatus = { active: true; role: Role } | { active: false };

const cache = new Map<string, { at: number; value: Promise<AccountStatus | null> }>();

async function load(id: string): Promise<AccountStatus> {
  const { rows } = await pool.query<{ role: Role; disabled: boolean }>(`SELECT role, disabled FROM users WHERE id = $1`, [id]);
  return rows[0] && !rows[0].disabled ? { active: true, role: rows[0].role } : { active: false };
}

/** null: unknown (the database cannot be read and there is no earlier answer). */
export function accountStatus(id: string): Promise<AccountStatus | null> {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = load(id).catch((err) => {
    logger.warn({ err: (err as Error).message }, 'could not check the account status');
    return hit ? hit.value : null;
  });
  cache.delete(id);
  cache.set(id, { at: Date.now(), value });
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  return value;
}

/** After an admin changes an account: this instance notices at once, others within CACHE_MS. */
export const forgetAccountStatus = (id: string) => void cache.delete(id);

/** Which of these users no longer exist or are disabled (one query for all open WebSockets). */
export async function inactiveUsers(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await pool.query<{ id: string }>(`SELECT id FROM users WHERE id = ANY($1::uuid[]) AND NOT disabled`, [ids]);
  const active = new Set(rows.map((r) => r.id));
  return new Set(ids.filter((id) => !active.has(id)));
}
