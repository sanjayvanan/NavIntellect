import { describe, expect, it, vi } from 'vitest';
import { isConnectionError, retryReads } from '../src/db/connection.js';

const reset = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });

describe('isConnectionError', () => {
  it('recognises a lost connection', () => {
    expect(isConnectionError(reset())).toBe(true);
    expect(isConnectionError(new Error('Connection terminated due to connection timeout'))).toBe(true);
    expect(isConnectionError(new Error('timeout exceeded when trying to connect'))).toBe(true);
  });

  it('does not mistake a query error for one', () => {
    expect(isConnectionError(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(false);
    expect(isConnectionError(null)).toBe(false);
  });
});

describe('retryReads', () => {
  it('runs a SELECT again after a lost connection', async () => {
    const query = vi.fn().mockRejectedValueOnce(reset()).mockResolvedValueOnce({ rows: [1] });
    const onRetry = vi.fn();
    await expect(retryReads(query, onRetry)('  select 1')).resolves.toEqual({ rows: [1] });
    expect(query).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('accepts a query config object', async () => {
    const query = vi.fn().mockRejectedValueOnce(reset()).mockResolvedValueOnce({ rows: [] });
    await retryReads(query)({ text: 'SELECT now()' });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('never repeats a write', async () => {
    const query = vi.fn().mockRejectedValue(reset());
    await expect(retryReads(query)('INSERT INTO t VALUES (1)')).rejects.toThrow('ECONNRESET');
    await expect(retryReads(query)('WITH x AS (DELETE FROM t RETURNING 1) SELECT * FROM x')).rejects.toThrow('ECONNRESET');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a SELECT that failed for another reason, or more than once', async () => {
    const bad = vi.fn().mockRejectedValue(new Error('syntax error'));
    await expect(retryReads(bad)('SELECT oops')).rejects.toThrow('syntax error');
    expect(bad).toHaveBeenCalledTimes(1);
    const down = vi.fn().mockRejectedValue(reset());
    await expect(retryReads(down)('SELECT 1')).rejects.toThrow('ECONNRESET');
    expect(down).toHaveBeenCalledTimes(2);
  });
});
