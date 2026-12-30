import { z } from 'zod';
import { config } from '../config.js';
import { pool } from '../db/pool.js';

/**
 * Settings an admin edits in the app (GET/PUT /api/admin/settings). Stored in app_settings; the
 * .env values are only the starting defaults (and the fallback when the database cannot be read).
 * Readers cache for a short time, so a change reaches the API within seconds and the ingestor
 * within a minute, with no restart.
 */

/** [[lat, lon], [lat, lon]] corners, like AIS_BBOXES. */
const box = z
  .tuple([z.tuple([z.number().min(-90).max(90), z.number().min(-180).max(180)]), z.tuple([z.number().min(-90).max(90), z.number().min(-180).max(180)])])
  .refine(([[a, b], [c, d]]) => a !== c && b !== d, 'A watch area needs two different corners.');

export const watchSettingsSchema = z.object({
  enabled: z.boolean(),
  areas: z.array(box).min(1).max(10),
  max_events_per_day: z.number().int().min(1).max(5000),
  retention_days: z.number().int().min(1).max(90),
  warmup_minutes: z.number().min(0).max(240),
  dark_minutes: z.number().min(10).max(1440),
  loiter_minutes: z.number().min(10).max(1440),
  meet_minutes: z.number().min(10).max(1440),
});

export const aiSettingsSchema = z.object({
  /** Off: every AI button and the copilot say the AI is switched off (the key stays on the server). */
  enabled: z.boolean(),
  daily_limit: z.number().int().min(1).max(1_000_000),
  user_daily_limit: z.number().int().min(1).max(1_000_000),
  per_minute: z.number().int().min(1).max(10_000),
});

/** How long each kind of data is kept, and the size guard (Admin dashboard → Storage). */
export const storageSettingsSchema = z.object({
  /** Raw positions (the last hours, before they are packed into tracks). */
  raw_hours: z.number().int().min(2).max(48),
  /** Packed track history (ship paths). Usually the biggest table. */
  track_days: z.number().int().min(1).max(60),
  /** Ships not heard for this long leave the live map. */
  latest_days: z.number().int().min(1).max(60),
  /** Ship details (name, type, size) of ships not heard for this long. */
  vessels_days: z.number().int().min(1).max(365),
  alerts_days: z.number().int().min(1).max(365),
  ai_trace_days: z.number().int().min(1).max(365),
  audit_days: z.number().int().min(7).max(3650),
  /** The database plan's size limit (Supabase free plan: 500 MB). */
  db_limit_mb: z.number().int().min(100).max(1_000_000),
  /** Above this share of the limit, the oldest day of tracks is dropped until it is below again. */
  guard_percent: z.number().int().min(50).max(95),
});

/**
 * The live AIS feed (Admin dashboard → Live feed). Off: the ingestor disconnects from the source.
 * `areas`: where ships are followed (the source limits the total area by access level).
 */
export const ingestSettingsSchema = z.object({ enabled: z.boolean(), areas: z.array(box).min(1).max(10) });

export type IngestSettingsValue = z.infer<typeof ingestSettingsSchema>;
export type WatchSettingsValue = z.infer<typeof watchSettingsSchema>;
export type StorageSettingsValue = z.infer<typeof storageSettingsSchema>;
export type AiSettingsValue = z.infer<typeof aiSettingsSchema>;

const SCHEMAS = { watch: watchSettingsSchema, ai: aiSettingsSchema, storage: storageSettingsSchema, ingest: ingestSettingsSchema } as const;
export type SettingsKey = keyof typeof SCHEMAS;
export type SettingsValue<K extends SettingsKey> = z.infer<(typeof SCHEMAS)[K]>;

/** The .env values: the defaults until an admin saves something. */
export function envDefaults(): { watch: WatchSettingsValue; ai: AiSettingsValue; storage: StorageSettingsValue; ingest: IngestSettingsValue } {
  return {
    ingest: { enabled: true, areas: config.AIS_BBOXES },
    watch: {
      enabled: config.WATCH_ENABLED,
      areas: config.WATCH_BBOXES,
      max_events_per_day: config.WATCH_MAX_EVENTS_PER_DAY,
      retention_days: config.WATCH_RETENTION_DAYS,
      warmup_minutes: config.WATCH_WARMUP_MINUTES,
      dark_minutes: config.WATCH_DARK_MINUTES,
      loiter_minutes: config.WATCH_LOITER_MINUTES,
      meet_minutes: config.WATCH_MEET_MINUTES,
    },
    ai: {
      enabled: true,
      daily_limit: config.AI_DAILY_LIMIT,
      user_daily_limit: config.AI_USER_DAILY_LIMIT,
      per_minute: config.AI_RPM,
    },
    storage: {
      raw_hours: config.RAW_RETENTION_HOURS,
      track_days: config.TRACKS_RETENTION_DAYS,
      latest_days: config.LATEST_RETENTION_DAYS,
      vessels_days: config.VESSELS_RETENTION_DAYS,
      alerts_days: config.ALERTS_RETENTION_DAYS,
      ai_trace_days: config.AI_TRACE_RETENTION_DAYS,
      audit_days: config.AUDIT_RETENTION_DAYS,
      db_limit_mb: config.DB_SIZE_LIMIT_MB,
      guard_percent: 85,
    },
  };
}

/** The groups edited through the generic settings routes ('ingest' has its own start/stop routes). */
export const settingsKeySchema = z.enum(['ai', 'watch', 'storage']);

const CACHE_MS = 10_000;
const cache = new Map<SettingsKey, { at: number; value: unknown; meta: Meta }>();

export interface Meta {
  updated_at: string | null;
  updated_by_email: string | null;
}

/** Stored values merged over the .env defaults; anything invalid in the table is ignored key by key. */
function merge<K extends SettingsKey>(key: K, stored: Record<string, unknown> | null): SettingsValue<K> {
  const base = envDefaults()[key] as Record<string, unknown>;
  const out: Record<string, unknown> = { ...base };
  const shape = SCHEMAS[key].shape as Record<string, z.ZodType>;
  for (const [k, v] of Object.entries(stored ?? {})) {
    if (k in shape && shape[k]!.safeParse(v).success) out[k] = v;
  }
  const parsed = SCHEMAS[key].safeParse(out);
  return (parsed.success ? parsed.data : base) as SettingsValue<K>;
}

/** Current settings (cached briefly). Falls back to .env if the table cannot be read. */
export async function getSettings<K extends SettingsKey>(key: K, fresh = false): Promise<SettingsValue<K>> {
  return (await getSettingsWithMeta(key, fresh)).value;
}

export async function getSettingsWithMeta<K extends SettingsKey>(key: K, fresh = false): Promise<{ value: SettingsValue<K>; meta: Meta }> {
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return { value: hit.value as SettingsValue<K>, meta: hit.meta };
  try {
    const { rows } = await pool.query<{ value: Record<string, unknown>; updated_at: Date; email: string | null }>(
      `SELECT s.value, s.updated_at, u.email FROM app_settings s LEFT JOIN users u ON u.id = s.updated_by WHERE s.key = $1`,
      [key],
    );
    const value = merge(key, rows[0]?.value ?? null);
    const meta = { updated_at: rows[0]?.updated_at?.toISOString() ?? null, updated_by_email: rows[0]?.email ?? null };
    cache.set(key, { at: Date.now(), value, meta });
    return { value, meta };
  } catch {
    // Table missing (migration not run yet) or database down: keep the last known value, else .env.
    return { value: (hit?.value as SettingsValue<K>) ?? (envDefaults()[key] as SettingsValue<K>), meta: hit?.meta ?? { updated_at: null, updated_by_email: null } };
  }
}

/** Validates and saves a whole settings group (the caller audits it). Returns the saved value. */
export async function saveSettings<K extends SettingsKey>(key: K, value: unknown, userId: string, client = pool): Promise<SettingsValue<K>> {
  const parsed = SCHEMAS[key].parse(value) as SettingsValue<K>;
  await client.query(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, JSON.stringify(parsed), userId],
  );
  cache.delete(key);
  return parsed;
}

/** Back to the .env values. */
export async function resetSettings(key: SettingsKey): Promise<void> {
  await pool.query(`DELETE FROM app_settings WHERE key = $1`, [key]);
  cache.delete(key);
}
