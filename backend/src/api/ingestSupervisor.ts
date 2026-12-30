import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logger } from '../shared/logger.js';

/**
 * Lets the API run the ingestor itself, as a child process, when no ingestor is running: an admin
 * presses Start in the dashboard (or the API starts with the live feed switched on) and ships
 * begin to arrive, without a second terminal or service. The child is the ordinary ingestor
 * (bin/ingestor), so it behaves exactly like one started with `npm run dev:ingestor`; if another
 * ingestor is running after all, the child just waits (see the lock in bin/ingestor.ts).
 */
export interface IngestSupervisor {
  /** Starts the ingestor unless this API already runs one. Returns false if it was running. */
  start(): boolean;
  /** Whether this API is running an ingestor child now. */
  running(): boolean;
  /** Stops the child (API shutdown). */
  stop(): Promise<void>;
}

const RESTART_MS = 5000;
/** A child that keeps dying right after it starts is not restarted for ever. */
const MAX_QUICK_EXITS = 5;

export function createIngestSupervisor(): IngestSupervisor {
  // Same runtime as this process: src/bin/ingestor.ts under tsx, dist/bin/ingestor.js when built.
  const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const script = fileURLToPath(new URL(`../bin/ingestor.${ext}`, import.meta.url));
  // The loader flags (tsx) are needed again; a watch flag would restart the child on its own.
  const execArgv = process.execArgv.filter((a) => !a.startsWith('--watch') && !a.startsWith('--inspect'));

  let child: ChildProcess | null = null;
  let stopping = false;
  let quickExits = 0;
  let restart: NodeJS.Timeout | null = null;

  const launch = () => {
    const startedAt = Date.now();
    const c = spawn(process.execPath, [...execArgv, script], { stdio: 'inherit', env: process.env });
    child = c;
    logger.info({ pid: c.pid }, 'ingestor started by the API');
    c.on('error', (err) => logger.error({ err: err.message }, 'could not start the ingestor'));
    c.on('exit', (code, signal) => {
      if (child === c) child = null;
      if (stopping) return;
      quickExits = Date.now() - startedAt < 30_000 ? quickExits + 1 : 0;
      if (quickExits >= MAX_QUICK_EXITS) {
        logger.error({ code, signal }, 'the ingestor keeps stopping right after it starts; not starting it again (press Start in the admin dashboard to retry)');
        quickExits = 0;
        return;
      }
      logger.warn({ code, signal }, 'the ingestor stopped; starting it again');
      restart = setTimeout(() => {
        restart = null;
        if (!stopping && !child) launch();
      }, RESTART_MS);
    });
  };

  // If the API is killed without a clean shutdown, do not leave the child behind.
  process.on('exit', () => child?.kill('SIGTERM'));

  return {
    start() {
      if (child || restart) return false;
      stopping = false;
      launch();
      return true;
    },
    running: () => Boolean(child),
    async stop() {
      stopping = true;
      if (restart) clearTimeout(restart);
      restart = null;
      const c = child;
      if (!c) return;
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => c.kill('SIGKILL'), 8000);
        c.once('exit', () => {
          clearTimeout(force);
          resolve();
        });
        c.kill('SIGTERM');
      });
    },
  };
}
