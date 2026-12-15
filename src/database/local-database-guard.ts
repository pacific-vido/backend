const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Shared by integration tests and the worker queue. A URL is usable only when
 * it is PostgreSQL on a local host, the database name contains "test", the
 * name does not contain "prod", and it is not the application DATABASE_URL.
 */
export function assertLocalTestDatabase(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const identity = databaseIdentity(url);
  if (!identity) {
    throw new Error(
      'Refusing integration tests: connection URL is not PostgreSQL',
    );
  }
  if (!LOCAL_HOSTS.has(identity.host)) {
    throw new Error('Refusing integration tests: host must be local');
  }
  if (!identity.name.includes('test')) {
    throw new Error(
      'Refusing integration tests: database name must include "test"',
    );
  }
  if (identity.name.includes('prod')) {
    throw new Error(
      'Refusing integration tests: database name looks like production',
    );
  }
  const application = env.DATABASE_URL;
  if (typeof application === 'string' && application.length > 0) {
    const current = databaseIdentity(application);
    if (
      current &&
      current.host === identity.host &&
      current.port === identity.port &&
      current.name === identity.name
    ) {
      throw new Error(
        'Refusing integration tests: INTEGRATION_DATABASE_URL must not be the application DATABASE_URL',
      );
    }
  }
}

function databaseIdentity(
  value: string,
): { host: string; port: string; name: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    return undefined;
  }
  const name = decodeURIComponent(
    parsed.pathname.replace(/^\//, ''),
  ).toLowerCase();
  if (name.length === 0 || name.includes('/')) {
    return undefined;
  }
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase(),
    port: parsed.port || '5432',
    name,
  };
}
