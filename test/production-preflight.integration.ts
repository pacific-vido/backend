import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  readProductionPreflightPostgres,
  withProductionPreflightReadOnly,
} from '../src/production-video-preflight.js';
import { QueueDatabase } from '../src/modules/video-processing/queue/queue-database.js';
import {
  applyIntegrationSchema,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;

describe.skipIf(ready === undefined)('production preflight read-only transaction', () => {
  const url = ready?.url ?? '';
  let db: QueueDatabase;
  let inspect: PrismaClient;

  beforeAll(async () => {
    applyIntegrationSchema(url);
    db = new QueueDatabase(url);
    inspect = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url, connectionTimeoutMillis: 5_000 }),
    });
    await db.$connect();
    await inspect.$connect();
  });

  afterAll(async () => {
    await db.$disconnect();
    await inspect.$disconnect();
  });

  it('reads schema facts and refuses a write in the same transaction', async () => {
    const before = await inspect.video.count();
    const facts = await readProductionPreflightPostgres(db, {});
    expect(facts.connected).toBe(true);
    expect(facts.uploadSessionsTable).toBe(true);
    expect(facts.processingJobsTable).toBe(true);
    expect(facts.migrationsOk).toBe(true);
    await expect(
      withProductionPreflightReadOnly(db, async (tx) => {
        await tx.$executeRaw`CREATE TEMP TABLE preflight_write_probe (id integer)`;
      }),
    ).rejects.toThrow(/read-only|read only/i);
    expect(await inspect.video.count()).toBe(before);
  });
});
