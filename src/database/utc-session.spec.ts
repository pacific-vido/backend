import type { ClientBase } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  UTC_SESSION_OPTIONS,
  assertUtcSession,
  isUtcTimezone,
  utcPoolConfig,
} from './utc-session.js';

describe('UTC database session contract', () => {
  it('pins every pool connection to UTC without rewriting the URL', () => {
    const url = 'postgresql://user:secret@127.0.0.1:5432/pacificvido_test';
    const config = utcPoolConfig(url, { connectionTimeoutMillis: 5_000 });
    expect(config.connectionString).toBe(url);
    expect(config.options).toBe(UTC_SESSION_OPTIONS);
    expect(config.connectionTimeoutMillis).toBe(5_000);
    expect(config.connectionString).not.toContain('timezone');
  });

  it('waits for initialization and propagates connection setup errors', async () => {
    const config = utcPoolConfig('postgresql://user@127.0.0.1/test', {});
    const query = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('setup failed'));
    const client = { query } as unknown as ClientBase;
    await expect(config.onConnect(client)).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledWith("SET TIME ZONE 'UTC'");
    await expect(config.onConnect(client)).rejects.toThrow('setup failed');
  });

  it('accepts UTC session names and rejects a regional timezone', async () => {
    expect(isUtcTimezone('UTC')).toBe(true);
    expect(isUtcTimezone('GMT')).toBe(true);
    expect(isUtcTimezone('Etc/UTC')).toBe(true);
    expect(isUtcTimezone('Europe/Moscow')).toBe(false);
    await expect(assertUtcSession(async () => 'UTC')).resolves.toBeUndefined();
    await expect(assertUtcSession(async () => 'Europe/Moscow')).rejects.toThrow(
      /timezone must be UTC/,
    );
  });
});
