import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { BootstrapSuperAdminError } from '../modules/admin/bootstrap-super-admin.error.js';

export function isDirectExecution(
  entry: string | undefined,
  filename: string,
): boolean {
  if (entry === undefined || entry.length === 0) {
    return false;
  }
  return path.resolve(entry) === filename;
}

export function readBootstrapUserId(argv: readonly string[]): string {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined || arg === '--') {
      continue;
    }
    if (arg === '--user-id') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new BootstrapSuperAdminError('user-id is required');
      }
      return value;
    }
    if (arg.startsWith('--user-id=')) {
      const value = arg.slice('--user-id='.length);
      if (value.length === 0) {
        throw new BootstrapSuperAdminError('user-id is required');
      }
      return value;
    }
  }
  throw new BootstrapSuperAdminError('user-id is required');
}

export async function runBootstrapSuperAdmin(
  argv: readonly string[],
  promote: (userId: string) => Promise<unknown>,
): Promise<number> {
  try {
    const userId = readBootstrapUserId(argv);
    await promote(userId);
    console.log('Super administrator is ready.');
    return 0;
  } catch (error: unknown) {
    const message =
      error instanceof BootstrapSuperAdminError
        ? error.message
        : 'Bootstrap could not be completed';
    console.error(message);
    return 1;
  }
}

async function main(): Promise<number> {
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('../app.module.js');
  const { BootstrapSuperAdminService } =
    await import('../modules/admin/bootstrap-super-admin.service.js');
  let app: INestApplicationContext | undefined;
  try {
    app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn', 'log'],
    });
    const bootstrap = app.get(BootstrapSuperAdminService);
    return await runBootstrapSuperAdmin(process.argv.slice(2), (userId) =>
      bootstrap.promote(userId),
    );
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : 'Error';
    console.error(`Bootstrap could not start (${name})`);
    return 1;
  } finally {
    await app?.close();
  }
}

if (isDirectExecution(process.argv[1], import.meta.filename)) {
  const exitCode = await main();
  process.exit(exitCode);
}
