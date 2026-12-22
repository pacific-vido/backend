import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  DEV_VIDEO_BUCKET,
  PROD_VIDEO_BUCKET,
} from '../../storage/storage.constants.js';
import type { StorageService } from '../../storage/storage.service.js';
import { OriginalDownloadService } from './original-download.service.js';
import { PipelineError } from './processing-pipeline.errors.js';

function storage(bucket: string): {
  service: StorageService;
  calls: { head: number; get: number };
} {
  const calls = { head: 0, get: 0 };
  const service = {
    configuredBucket: () => bucket,
    async headObject() {
      calls.head += 1;
      return {
        exists: true,
        byteSize: 4,
        mimeType: 'video/mp4',
        etag: '"ok"',
        lastModified: null,
        sessionId: null,
        derivative: null,
      };
    },
    async getObject() {
      calls.get += 1;
      return {
        stream: Readable.from([Buffer.from('abcd')]),
        byteSize: 4,
        mimeType: 'video/mp4',
        etag: '"ok"',
      };
    },
  };
  return { service: service as unknown as StorageService, calls };
}

describe('original download identity', () => {
  it('downloads when the trusted pipeline bucket matches the original', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pv-original-'));
    const destination = path.join(directory, 'original.input');
    const standIn = storage(PROD_VIDEO_BUCKET);
    const downloads = new OriginalDownloadService(standIn.service, PROD_VIDEO_BUCKET);
    try {
      const result = await downloads.download({
        bucket: PROD_VIDEO_BUCKET,
        storageKey: 'videos/a/original/b',
        byteSize: 4n,
        destination,
        signal: new AbortController().signal,
      });
      expect(result.bytes).toBe(4);
      expect(standIn.calls).toEqual({ head: 1, get: 1 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('downloads when the development pipeline bucket matches the original', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pv-original-dev-'));
    const destination = path.join(directory, 'original.input');
    const standIn = storage(DEV_VIDEO_BUCKET);
    const downloads = new OriginalDownloadService(standIn.service, DEV_VIDEO_BUCKET);
    try {
      const result = await downloads.download({
        bucket: DEV_VIDEO_BUCKET,
        storageKey: 'videos/a/original/b',
        byteSize: 4n,
        destination,
        signal: new AbortController().signal,
      });
      expect(result.bytes).toBe(4);
      expect(standIn.calls).toEqual({ head: 1, get: 1 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed for mixed or unknown bucket identities', async () => {
    const standIn = storage(PROD_VIDEO_BUCKET);
    const downloads = new OriginalDownloadService(standIn.service, PROD_VIDEO_BUCKET);
    const cases = [
      DEV_VIDEO_BUCKET,
      'other-bucket',
    ];
    for (const bucket of cases) {
      await expect(
        downloads.download({
          bucket,
          storageKey: 'videos/a/original/b',
          byteSize: 4n,
          destination: 'unused',
          signal: new AbortController().signal,
        }),
      ).rejects.toBeInstanceOf(PipelineError);
    }
    const development = storage(DEV_VIDEO_BUCKET);
    const mixed = new OriginalDownloadService(development.service, PROD_VIDEO_BUCKET);
    await expect(
      mixed.download({
        bucket: PROD_VIDEO_BUCKET,
        storageKey: 'videos/a/original/b',
        byteSize: 4n,
        destination: 'unused',
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(PipelineError);
    expect(standIn.calls).toEqual({ head: 0, get: 0 });
    expect(development.calls).toEqual({ head: 0, get: 0 });
  });
});
