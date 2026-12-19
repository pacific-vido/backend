import { describe, expect, it } from 'vitest';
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
