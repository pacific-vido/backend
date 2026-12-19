import type { PoolConfig } from 'pg';

/**
 * Applied to every API and worker PostgreSQL connection. The value is a
 * libpq startup option, not a server-wide timezone change.
 */
export const UTC_SESSION_OPTIONS = '-c timezone=UTC';

export function utcPoolConfig(
  connectionString: string,
  extra: Omit<PoolConfig, 'connectionString' | 'options'> = {},
): PoolConfig {
  return {
    ...extra,
    connectionString,
    options: UTC_SESSION_OPTIONS,
  };
}

export function isUtcTimezone(value: string): boolean {
  const normalized = value.trim().toUpperCase();
  return normalized === 'UTC' || normalized === 'GMT' || normalized === 'ETC/UTC';
}

export async function assertUtcSession(
  readTimezone: () => Promise<string>,
): Promise<void> {
  const timezone = await readTimezone();
  if (!isUtcTimezone(timezone)) {
    throw new Error('Database session timezone must be UTC');
  }
}

export async function readSessionTimezone(client: {
  $queryRaw: <T>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
}): Promise<string> {
  const rows = await client.$queryRaw<Array<{ timezone: string }>>`
    SELECT current_setting('timezone') AS timezone
  `;
  return rows[0]?.timezone ?? '';
}
