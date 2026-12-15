import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateEnv } from '../../src/config/env.validation.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../src/modules/storage/storage.constants.js';
import { renditionStorageKey, thumbnailStorageKey } from '../../src/modules/storage/storage-key.factory.js';
import { createObjectStorage } from '../../src/modules/storage/storage.module.js';
import type { StorageService } from '../../src/modules/storage/storage.service.js';
import type { OrphanJobRow } from '../../src/modules/video-processing/pipeline/orphan-sweep.policy.js';
import { OrphanSweeperService } from '../../src/modules/video-processing/pipeline/orphan-sweeper.service.js';
import type { OrphanJobSource } from '../../src/modules/video-processing/queue/orphan-job.source.js';

const CONFIRMATION = 'confirm-pacificvido-dev-videos';

describe('development R2 orphan sweep', () => {
  const videoId = randomUUID();
  const jobId = randomUUID();
  const owned = new Set<string>();
  let service: StorageService | undefined;
  const rendition = renditionStorageKey(videoId, jobId, 1);
  const thumbnail = thumbnailStorageKey(videoId, jobId, 1);

  beforeAll(() => {
    if (process.env.R2_DEV_INTEGRATION !== CONFIRMATION) {
      throw new Error(
        'Refusing R2 integration without R2_DEV_INTEGRATION=confirm-pacificvido-dev-videos',
      );
    }
    const r2 = readDevelopmentR2();
    if (r2.R2_BUCKET !== DEV_VIDEO_BUCKET || r2.R2_BUCKET === PROD_VIDEO_BUCKET) {
      throw new Error('Refusing R2 integration: bucket must be pacificvido-dev-videos');
    }
    service = createObjectStorage(r2, { logger: { warn() {} } }).service;
    owned.add(rendition);
    owned.add(thumbnail);
  });

  afterAll(async () => {
    if (service === undefined) {
      return;
    }
    for (const key of owned) {
      await service.deleteObject({ storageKey: key }).catch(() => undefined);
    }
  });

  it('deletes only the confirmed failed-attempt object on pacificvido-dev-videos', async () => {
    const storage = service;
    if (storage === undefined || storage.configuredBucket() !== DEV_VIDEO_BUCKET) {
      throw new Error('Refusing R2 integration: storage is not the development bucket');
    }
    const body = Buffer.from('pv-orphan-0084');
    await storage.putObject({
      storageKey: rendition,
      body,
      mimeType: 'video/mp4',
      contentLength: body.length,
      derivative: { jobId, attempt: 1, fence: 1 },
    });
    await storage.putObject({
      storageKey: thumbnail,
      body,
      mimeType: 'image/webp',
      contentLength: body.length,
      derivative: { jobId, attempt: 1, fence: 9 },
    });
    const finishedAt = new Date(Date.now() - 3_600_000);
    const job: OrphanJobRow = {
      id: jobId,
      videoId,
      attempts: 1,
      fence: 1,
      status: 'FAILED',
      leaseActive: false,
      finishedAt,
      updatedAt: finishedAt,
    };
    const sweeper = new OrphanSweeperService(new MemoryJobs(job), storage, {
      bucket: DEV_VIDEO_BUCKET,
      graceMs: 60_000,
      destructive: true,
    });
    const report = await sweeper.sweepOnce({
      destructive: true,
      now: new Date(),
    });
    expect(report.deleted).toBe(1);
    const renditionHead = await storage.headObject({ storageKey: rendition });
    const thumbnailHead = await storage.headObject({ storageKey: thumbnail });
    expect(renditionHead.exists).toBe(false);
    expect(thumbnailHead.exists).toBe(true);
    if (thumbnailHead.exists) {
      expect(thumbnailHead.derivative?.fence).toBe(9);
    }
  });
});

class MemoryJobs implements OrphanJobSource {
  constructor(private readonly job: OrphanJobRow) {}

  async list(): Promise<OrphanJobRow[]> {
    return [this.job];
  }

  async reread(): Promise<OrphanJobRow | null> {
    return this.job;
  }

  async registeredKeys(): Promise<Set<string>> {
    return new Set();
  }
}

function readDevelopmentR2() {
  const file = parse(readFileSync(new URL('../../.env', import.meta.url)));
  const values: Record<string, string> = {};
  for (const field of [
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET',
    'R2_ENDPOINT',
  ]) {
    const fromShell = process.env[field];
    const value =
      typeof fromShell === 'string' && fromShell.length > 0 ? fromShell : file[field];
    if (typeof value === 'string') {
      values[field] = value;
    }
  }
  const validated = validateEnv({
    NODE_ENV: 'development',
    PORT: '3000',
    DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/not_used',
    FRONTEND_URL: 'http://localhost:3001',
    EMAIL_FROM: 'noreply@example.com',
    EMAIL_PROVIDER: 'log',
    JWT_SECRET: 'test-jwt-signing-key-9f3c2a7b1e8d4c6f',
    ...values,
  });
  if (validated.r2 === null || validated.r2.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error('Refusing R2 integration: bucket must be pacificvido-dev-videos');
  }
  return validated.r2;
}
