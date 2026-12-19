import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { assertLocalTestDatabase } from '../../src/database/local-database-guard.js';
import { utcPoolConfig } from '../../src/database/utc-session.js';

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
  assertLocalTestDatabase(url, env);
}

export function createIntegrationPrisma(url: string): PrismaClient {
  assertSafeIntegrationUrl(url);
  return new PrismaClient({
    adapter: new PrismaPg(
      utcPoolConfig(url, {
        connectionTimeoutMillis: 5_000,
      }),
    ),
  });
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

function redact(value: string): string {
  return value
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-database-url]')
    .slice(0, 300);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
