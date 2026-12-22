import type { ClientBase, PoolConfig } from 'pg';

/**
 * Applied to every API and worker PostgreSQL connection. The value is a
 * libpq startup option, not a server-wide timezone change.
 */
export const UTC_SESSION_OPTIONS = '-c timezone=UTC';

export function utcPoolConfig<T extends Omit<PoolConfig, 'connectionString' | 'options' | 'onConnect'>>(
  connectionString: string,
  extra: T,
) {
  // pg applies URL startup options after PoolConfig. Keep the URL intact and
  // enforce UTC on the physical session before pg-pool makes it available.
  // The pinned pg-pool awaits this hook and discards a client on rejection.
  return {
    ...extra,
    connectionString,
    options: UTC_SESSION_OPTIONS,
    onConnect: initializeUtcSession,
  };
}

async function initializeUtcSession(client: Pick<ClientBase, 'query'>): Promise<void> {
  await client.query("SET TIME ZONE 'UTC'");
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
