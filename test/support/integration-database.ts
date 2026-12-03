import { execFileSync } from 'node:child_process';
import path from 'node:path';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

export type IntegrationDatabase =
  { status: 'skipped' } | { status: 'ready'; url: string };

/**
 * Reads only INTEGRATION_DATABASE_URL. Application DATABASE_URL is never a fallback.
 * The caller must also set INTEGRATION_DATABASE_CONFIRM=pacificvido-integration.
 */
export function resolveIntegrationDatabase(
  env: NodeJS.ProcessEnv = process.env,
): IntegrationDatabase {
  const url = env.INTEGRATION_DATABASE_URL;
  const confirm = env.INTEGRATION_DATABASE_CONFIRM;
  if (
    (url === undefined || url === '') &&
    (confirm === undefined || confirm === '')
  ) {
    return { status: 'skipped' };
  }
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error(
      'INTEGRATION_DATABASE_URL is required when integration confirmation is set',
    );
  }
  if (confirm !== 'pacificvido-integration') {
    throw new Error(
      'Set INTEGRATION_DATABASE_CONFIRM=pacificvido-integration before running database integration tests',
    );
  }
  assertSafeIntegrationUrl(url, env);
  return { status: 'ready', url };
}

export function assertSafeIntegrationUrl(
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

export function applyIntegrationSchema(url: string): void {
  assertSafeIntegrationUrl(url);
  const cli = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  try {
    execFileSync(process.execPath, [cli, 'migrate', 'deploy'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_URL: url,
        NODE_ENV: 'test',
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (error: unknown) {
    const detail = commandFailureText(error);
    throw new Error(
      `Integration schema was not applied (${redact(detail)})`,
    );
  }
}

function commandFailureText(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('stderr' in error)) {
    return errorName(error);
  }
  const stderr = error.stderr;
  if (typeof stderr === 'string' && stderr.length > 0) {
    return stderr;
  }
  if (stderr instanceof Uint8Array) {
    return new TextDecoder().decode(stderr);
  }
  return errorName(error);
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

function redact(value: string): string {
  return value
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-database-url]')
    .slice(0, 300);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
