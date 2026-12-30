import { readFileSync } from 'node:fs';
import type pg from 'pg';

/**
 * Builds node-pg connection options for local Postgres or Supabase.
 * - SSL is on for any non-local host. Supabase uses its own CA: set DATABASE_SSL_CA to the
 *   downloaded certificate (Dashboard → Database → SSL) for full verification; otherwise the
 *   connection is encrypted but the certificate isn't verified.
 * - `sslmode` is stripped from the URL because node-pg lets it override the `ssl` object.
 */
export function connectionOptions(url: string, opts: { ssl?: string; sslCa?: string } = {}): pg.ClientConfig {
  const u = new URL(url);
  u.searchParams.delete('sslmode');
  const local = ['localhost', '127.0.0.1', '::1', ''].includes(u.hostname) || u.hostname.endsWith('.local');
  const mode = opts.ssl ?? 'auto';
  const useSsl = mode === 'true' || (mode === 'auto' && !local);
  return {
    connectionString: u.toString(),
    ssl: useSsl
      ? opts.sslCa
        ? { ca: readFileSync(opts.sslCa, 'utf8'), rejectUnauthorized: true }
        : { rejectUnauthorized: false }
      : false,
  };
}

/** Our tables live in their own schema (default `ais`), which Supabase's REST API does not expose.
 *  `extensions` is where Supabase installs PostGIS/pg_trgm/etc. */
export function searchPathSql(schema: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`invalid DB_SCHEMA: ${schema}`);
  return `SET search_path TO ${schema}, extensions, public`;
}

/** search_path as a libpq startup option, so it is set before the first query on every pooled connection. */
export function searchPathOption(schema: string): string {
  searchPathSql(schema); // validates the name
  return `-c search_path=${schema},extensions,public`;
}

const CONNECTION_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', '57P01', '08006', '08003']);
const CONNECTION_ERROR_TEXT = /Connection terminated|connection timeout|timeout exceeded when trying to connect/i;

/** True when a query failed because the connection to Postgres was lost, not because of the query. */
export function isConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return Boolean(e && ((e.code && CONNECTION_ERROR_CODES.has(e.code)) || CONNECTION_ERROR_TEXT.test(e.message ?? '')));
}

const isRead = (q: unknown): boolean => {
  const text = typeof q === 'string' ? q : (q as { text?: string } | null)?.text;
  return typeof text === 'string' && /^\s*select\b/i.test(text);
};

/**
 * Wraps a query function so a SELECT that fails because the connection was lost is run once more.
 * Writes are never repeated: they may already have been applied.
 */
export function retryReads<A extends unknown[], R>(
  query: (...args: A) => Promise<R>,
  onRetry: (err: Error) => void = () => {},
): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await query(...args);
    } catch (err) {
      if (!isRead(args[0]) || !isConnectionError(err)) throw err;
      onRetry(err as Error);
      return query(...args);
    }
  };
}
