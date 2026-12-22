import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../src/database/prisma.service.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthTokenType } from '../src/generated/prisma/client.js';
import { readSessionTimezone } from '../src/database/utc-session.js';
import { QueueDatabase } from '../src/modules/video-processing/queue/queue-database.js';
import { claimNextJob } from '../src/modules/video-processing/queue/processing-claim.service.js';
import { recoverExpiredBatch } from '../src/modules/video-processing/queue/processing-recovery.service.js';
import { createWorkerId } from '../src/modules/video-processing/queue/worker-identity.js';
import {
  applyIntegrationSchema,
  createIntegrationPrisma,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;

describe.skipIf(ready === undefined)('UTC session on a non-UTC database', () => {
  const url = ready?.url ?? '';
  let previousTimezone = 'GMT';

  beforeAll(async () => {
    applyIntegrationSchema(url);
    const admin = new pg.Client({
      connectionString: url,
      connectionTimeoutMillis: 5_000,
    });
    await admin.connect();
    try {
      const current = await admin.query<{ timezone: string; name: string }>(
        "SELECT current_setting('timezone') AS timezone, current_database() AS name",
      );
      previousTimezone = current.rows[0]?.timezone ?? 'GMT';
      const name = current.rows[0]?.name ?? '';
      if (!/^[a-z0-9_]+$/.test(name)) {
        throw new Error('Refusing to change an unexpected database timezone');
      }
      await admin.query(
        `ALTER DATABASE ${name} SET timezone TO 'Europe/Moscow'`,
      );
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    const admin = new pg.Client({
      connectionString: url,
      connectionTimeoutMillis: 5_000,
    });
    await admin.connect();
    try {
      const current = await admin.query<{ name: string }>(
        'SELECT current_database() AS name',
      );
      const name = current.rows[0]?.name ?? '';
      if (!/^[a-z0-9_]+$/.test(name) || !/^[A-Za-z0-9_/+-]+$/.test(previousTimezone)) {
        throw new Error('Refusing to restore an unexpected database timezone');
      }
      await admin.query(
        `ALTER DATABASE ${name} SET timezone TO ${quoteLiteral(previousTimezone)}`,
      );
    } finally {
      await admin.end();
    }
  });

  it('initializes every API and worker connection while preserving URL options', async () => {
    const configured = new URL(url);
    configured.searchParams.set('options', '-c timezone=Europe/Moscow -c statement_timeout=15000');
    const connectionString = configured.toString();
    const api = new PrismaService(new ConfigService({ DATABASE_URL: connectionString }));
    const worker = new QueueDatabase(connectionString);
    try {
      for (const database of [api, worker]) {
        await database.onModuleInit();
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const session = await database.$queryRaw<Array<{ timezone: string; timeout: string }>>`
            SELECT current_setting('timezone') AS timezone,
                   current_setting('statement_timeout') AS timeout
          `;
          expect(session).toEqual([{ timezone: 'UTC', timeout: '15s' }]);
          // Disconnect creates a new physical pool on next use; no startup
          // lifecycle callback runs on the lazy reconnect.
          await database.$disconnect();
        }
      }
    } finally {
      await api.$disconnect();
      await worker.$disconnect();
    }
  });

  it('keeps claim, lease recovery, and session expiry on the intended instant', async () => {
    const bare = new pg.Client({
      connectionString: url,
      connectionTimeoutMillis: 5_000,
    });
    await bare.connect();
    const bareTimezone = await bare.query<{ timezone: string }>(
      "SELECT current_setting('timezone') AS timezone",
    );
    await bare.end();
    expect(bareTimezone.rows[0]?.timezone).toBe('Europe/Moscow');

    const prisma = createIntegrationPrisma(url);
    const worker = new QueueDatabase(url);
    await prisma.$connect();
    await worker.$connect();
    const suffix = `@timezone.pacificvido.test`;
    try {
      expect(await readSessionTimezone(prisma)).toBe('UTC');
      expect(await readSessionTimezone(worker)).toBe('UTC');
      expect(await worker.ping()).toBe(true);

      const owner = await prisma.user.create({
        data: {
          email: `${randomUUID()}${suffix}`,
          displayName: 'Timezone',
          passwordHash: 'integration-password-hash',
          emailVerifiedAt: new Date(),
        },
        select: { id: true },
      });
      const video = await prisma.video.create({
        data: {
          ownerId: owner.id,
          title: 'Timezone',
          description: '',
        },
        select: { id: true },
      });
      const file = await prisma.videoFile.create({
        data: {
          videoId: video.id,
          kind: 'ORIGINAL',
          bucket: 'pacificvido-test-videos',
          storageKey: `videos/${video.id}/original/${randomUUID()}`,
          byteSize: 100n,
          mimeType: 'video/mp4',
        },
        select: { id: true },
      });
      await prisma.video.update({
        where: { id: video.id },
        data: { processingStatus: 'PROCESSING' },
      });
      const future = await prisma.videoProcessingJob.create({
        data: {
          videoId: video.id,
          sourceFileId: file.id,
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          runAfter: new Date(Date.now() + 60 * 60 * 1000),
        },
        select: { id: true },
      });
      expect(await claimNextJob(worker, createWorkerId(), 60)).toBeNull();
      await prisma.videoProcessingJob.update({
        where: { id: future.id },
        data: { runAfter: new Date(Date.now() - 1000) },
      });
      const claimed = await claimNextJob(worker, createWorkerId(), 60);
      expect(claimed?.id).toBe(future.id);
      await worker.$executeRaw`
        UPDATE video_processing_jobs
        SET
          created_at = clock_timestamp() - INTERVAL '2 minutes',
          lease_until = clock_timestamp() - INTERVAL '1 second',
          updated_at = clock_timestamp()
        WHERE id = CAST(${future.id} AS uuid)
      `;
      expect(await recoverExpiredBatch(worker)).toBe(1);
      const restored = await prisma.videoProcessingJob.findUniqueOrThrow({
        where: { id: future.id },
      });
      expect(restored.status).toBe('PENDING');
      expect(restored.leaseUntil).toBeNull();

      const now = new Date();
      const futureExpiry = new Date(now.getTime() + 60 * 60 * 1000);
      const pastExpiry = new Date(now.getTime() - 60 * 1000);
      const familyId = randomUUID();
      const stored = await prisma.authToken.create({
        data: {
          userId: owner.id,
          tokenHash: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
          tokenType: AuthTokenType.REFRESH,
          familyId,
          expiresAt: futureExpiry,
        },
      });
      expect(Math.abs(stored.expiresAt.getTime() - futureExpiry.getTime())).toBeLessThan(1000);
      expect(
        await prisma.authToken.count({
          where: { id: stored.id, expiresAt: { gt: now } },
        }),
      ).toBe(1);
      const expired = await prisma.authToken.create({
        data: {
          userId: owner.id,
          tokenHash: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
          tokenType: AuthTokenType.REFRESH,
          familyId: randomUUID(),
          createdAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
          expiresAt: pastExpiry,
        },
      });
      expect(
        await prisma.authToken.count({
          where: { id: expired.id, expiresAt: { gt: new Date() } },
        }),
      ).toBe(0);
    } finally {
      const users = await prisma.user.findMany({
        where: { email: { endsWith: suffix } },
        select: { id: true },
      });
      const ids = users.map((user) => user.id);
      if (ids.length > 0) {
        await prisma.videoProcessingJob.deleteMany({
          where: { video: { ownerId: { in: ids } } },
        });
        await prisma.videoFile.deleteMany({
          where: { video: { ownerId: { in: ids } } },
        });
        await prisma.video.deleteMany({ where: { ownerId: { in: ids } } });
        await prisma.user.deleteMany({ where: { id: { in: ids } } });
      }
      await prisma.$disconnect();
      await worker.$disconnect();
    }
  });
});

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
