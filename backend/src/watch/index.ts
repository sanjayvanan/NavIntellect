import type { Redis } from 'ioredis';
import type { PositionMsg } from '../ingest/types.js';
import { logger } from '../shared/logger.js';
import type { WatchSettingsValue } from '../settings/appSettings.js';
import { WatchEngine, type WatchOutput, type WatchSettings } from './detectors.js';
import { endAllOngoing, persistWatch } from './store.js';

export { WatchEngine } from './detectors.js';

/** Redis key with the watch's live status (the API reads it for GET /api/watch/summary). */
export const watchStatusKey = (schema: string) => `${schema}:watch:status`;

export interface WatchServiceOptions {
  /** Current settings (an admin edits them in the app); read at start and before every sweep. */
  load: () => Promise<WatchSettingsValue>;
  redis?: Redis;
  statusKey?: string;
}

const thresholds = (s: WatchSettingsValue): Partial<Omit<WatchSettings, 'areas'>> => ({
  warmupMinutes: s.warmup_minutes,
  darkMinutes: s.dark_minutes,
  loiterMinutes: s.loiter_minutes,
  meetMinutes: s.meet_minutes,
});

/**
 * Runs the detectors inside the ingestor. `observe` never blocks or fails the position pipeline:
 * detection is synchronous and in memory, and writes are queued one after another (so two writes
 * never race on the same event) with every error caught and logged.
 *
 * Settings are reloaded every sweep (a minute). New thresholds apply at once and keep what the
 * detectors have learned; switching the watch off or changing its areas ends the ongoing events
 * and starts the detectors afresh (with their warm-up).
 */
export async function createWatch(opts: WatchServiceOptions) {
  let current = await opts.load();
  const build = (s: WatchSettingsValue) => (s.enabled ? new WatchEngine({ ...thresholds(s), areas: s.areas }) : null);
  let engine = build(current);
  let queue: Promise<void> = Promise.resolve();
  let cappedLogged = 0;

  const enqueue = (job: () => Promise<void>) => {
    queue = queue.then(job).catch((err) => logger.error({ err }, 'watch: could not store events'));
  };

  const persist = (out: WatchOutput) => {
    if (!out.raise.length && !out.end.length) return;
    const max = current.max_events_per_day;
    enqueue(async () => {
      const r = await persistWatch(out, max);
      if (r.created || r.ended) logger.info({ watch: r }, 'watch events');
      if (r.capped && Date.now() - cappedLogged > 3_600_000) {
        cappedLogged = Date.now();
        logger.warn({ max }, 'watch: daily event cap reached; new events are not stored');
      }
    });
  };

  const reload = async () => {
    let next: WatchSettingsValue;
    try {
      next = await opts.load();
    } catch {
      return;
    }
    const restart = next.enabled !== current.enabled || JSON.stringify(next.areas) !== JSON.stringify(current.areas);
    if (restart) {
      const reason = !next.enabled ? 'watch switched off' : 'watch areas changed';
      enqueue(async () => {
        const n = await endAllOngoing(reason);
        logger.info({ ended: n, reason }, 'watch restarted with new settings');
      });
      engine = build(next);
    } else if (engine && JSON.stringify(thresholds(next)) !== JSON.stringify(thresholds(current))) {
      engine.update(thresholds(next));
      logger.info({ settings: thresholds(next) }, 'watch thresholds changed');
    }
    current = next;
  };

  return {
    get engine() {
      return engine;
    },
    observe(positions: readonly PositionMsg[]) {
      if (!engine) return;
      try {
        persist(engine.observe(positions));
      } catch (err) {
        logger.error({ err }, 'watch: detector failed');
      }
    },
    async sweep() {
      await reload();
      if (engine) {
        try {
          persist(engine.sweep());
        } catch (err) {
          logger.error({ err }, 'watch: sweep failed');
        }
      }
      if (opts.redis && opts.statusKey) {
        const status = engine
          ? { enabled: true, areas: current.areas, ...engine.status(), updated_at: new Date().toISOString() }
          : { enabled: false, areas: current.areas, updated_at: new Date().toISOString() };
        await opts.redis.set(opts.statusKey, JSON.stringify(status), 'EX', 180).catch(() => {});
      }
    },
    /** Waits for queued writes (shutdown, tests). */
    flush: () => queue,
  };
}

export type WatchService = Awaited<ReturnType<typeof createWatch>>;
