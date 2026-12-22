import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateEnv } from '../../src/config/env.validation.js';
import {
  DEV_VIDEO_BUCKET,
  PLAYBACK_URL_TTL_SECONDS,
  PROD_VIDEO_BUCKET,
} from '../../src/modules/storage/storage.constants.js';
import { createObjectStorage } from '../../src/modules/storage/storage.module.js';
import type { StorageService } from '../../src/modules/storage/storage.service.js';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../../src/modules/storage/storage-key.factory.js';

const CONFIRMATION = 'confirm-pacificvido-dev-videos';

describe('development R2 playback objects', () => {
  const videoId = randomUUID();
  const jobId = randomUUID();
  const keys = {
    rendition: renditionStorageKey(videoId, jobId, 1),
    thumbnail: thumbnailStorageKey(videoId, jobId, 1),
    poster: posterStorageKey(videoId, jobId, 1),
  };
  let service: StorageService | undefined;

  beforeAll(() => {
    if (process.env.R2_DEV_INTEGRATION !== CONFIRMATION) {
      throw new Error(
        'Refusing R2 integration without R2_DEV_INTEGRATION=confirm-pacificvido-dev-videos',
      );
    }
    delete process.env.DATABASE_URL;
    const r2 = readDevelopmentR2();
    if (r2.R2_BUCKET !== DEV_VIDEO_BUCKET || r2.R2_BUCKET === PROD_VIDEO_BUCKET) {
      throw new Error(
        'Refusing R2 integration: bucket must be pacificvido-dev-videos',
      );
    }
    service = createObjectStorage(r2, { logger: { warn() {} } }).service;
  });

  afterAll(async () => {
    if (service === undefined) {
      return;
    }
    for (const key of Object.values(keys)) {
      try {
        await service.deleteObject({ storageKey: key });
      } catch {
        // Cleanup is best-effort and must not print object URLs.
      }
    }
  });

  it('heads, signs, and range-reads synthetic processed objects', async () => {
    if (service === undefined) {
      throw new Error('storage was not opened');
    }
    const rendition = syntheticMp4();
    const image = syntheticWebp();
    await service.putObject({
      storageKey: keys.rendition,
      mimeType: 'video/mp4',
      contentLength: rendition.length,
      body: rendition,
    });
    await service.putObject({
      storageKey: keys.thumbnail,
      mimeType: 'image/webp',
      contentLength: image.length,
      body: image,
    });
    await service.putObject({
      storageKey: keys.poster,
      mimeType: 'image/webp',
      contentLength: image.length,
      body: image,
    });

    for (const key of Object.values(keys)) {
      const head = await service.headObject({ storageKey: key });
      expect(head.exists).toBe(true);
    }

    const signed = await service.presignGetObject({
      storageKey: keys.rendition,
      expiresInSeconds: PLAYBACK_URL_TTL_SECONDS,
    });
    expect(signed.expiresInSeconds).toBeLessThanOrEqual(300);
    expect(signed.url.includes('/original/')).toBe(false);

    const full = await fetch(signed.url, { method: 'GET' });
    expect(full.status).toBe(200);
    const fullBytes = Buffer.from(await full.arrayBuffer());
    expect(sha256(fullBytes)).toBe(sha256(rendition));

    const ranged = await fetch(signed.url, {
      method: 'GET',
      headers: { Range: 'bytes=0-15' },
    });
    expect([200, 206]).toContain(ranged.status);
    const rangeBytes = Buffer.from(await ranged.arrayBuffer());
    expect(rangeBytes.subarray(0, 16).equals(rendition.subarray(0, 16))).toBe(
      true,
    );

    const cors = await fetch(signed.url, {
      method: 'GET',
      headers: {
        Origin: 'http://localhost:3001',
        Range: 'bytes=0-1',
      },
    });
    const allowOrigin = cors.headers.get('access-control-allow-origin');
    console.log(
      `PV-UI-002 R2 CORS GET status=${cors.status} allowOrigin=${allowOrigin ?? 'absent'}`,
    );
  });
});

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
      typeof fromShell === 'string' && fromShell.length > 0
        ? fromShell
        : file[field];
    if (typeof value === 'string') {
      values[field] = value;
    }
  }
  if (values.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error(
      'Refusing R2 integration: bucket must be pacificvido-dev-videos',
    );
  }
  const validated = validateEnv({
    NODE_ENV: 'development',
    PORT: '3000',
    DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/pacificvido_test',
    FRONTEND_URL: 'http://localhost:3001',
    EMAIL_FROM: 'noreply@example.com',
    EMAIL_PROVIDER: 'log',
    JWT_SECRET: 'test-jwt-signing-key-9f3c2a7b1e8d4c6f',
    ...values,
  });
  if (validated.r2 === null) {
    throw new Error('Development R2 is not configured');
  }
  return validated.r2;
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function syntheticMp4(): Buffer {
  return Buffer.from(
    '000000186674797069736F6D0000000169736F6D61766331000000086D6461740000',
    'hex',
  );
}

function syntheticWebp(): Buffer {
  return Buffer.from(
    '524946461A000000574542505650382014000000100000000000000000000000000000000000',
    'hex',
  );
}
