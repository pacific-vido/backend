import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { StorageError, StorageErrorCode } from '../../storage/storage.errors.js';
import type { HeadObjectResult } from '../../storage/storage.types.js';
import type { StorageService } from '../../storage/storage.service.js';
import { uploadVerifiedDerivative } from './video-processor.service.js';
import { PipelineError } from './processing-pipeline.errors.js';

const identity = {
  jobId: '6d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
  attempt: 1,
  fence: 2,
};

function head(
  overrides: Partial<Extract<HeadObjectResult, { exists: true }>> = {},
): HeadObjectResult {
  return {
    exists: true,
    byteSize: 4,
    mimeType: 'video/mp4',
    etag: '"etag"',
    lastModified: null,
    sessionId: null,
    derivative: identity,
    ...overrides,
  };
}

describe('derivative confirmation', () => {
  it('rejects an uncertain upload whose recovered object has the wrong media type', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pv-derivative-'));
    const filePath = path.join(directory, 'rendition.mp4');
    await writeFile(filePath, Buffer.from('abcd'));
    const uploaded: Array<{ key: string; bytes: number; mimeType: string }> = [];
    let heads = 0;
    const storage = {
      async headObject() {
        heads += 1;
        if (heads === 1) {
          return { exists: false };
        }
        return head({ mimeType: 'text/plain' });
      },
      async putObject() {
        throw new StorageError(StorageErrorCode.OPERATION_UNCERTAIN, 'putObject');
      },
    };
    try {
      await expect(
        uploadVerifiedDerivative({
          storage: storage as unknown as Pick<StorageService, 'headObject' | 'putObject'>,
          filePath,
          storageKey: 'videos/a/rendition/b',
          mimeType: 'video/mp4',
          identity,
          signal: new AbortController().signal,
          stream: false,
          uploaded,
          bytes: 4,
        }),
      ).rejects.toBeInstanceOf(PipelineError);
      expect(uploaded).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a confirmed object whose ETag does not match the put', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pv-derivative-etag-'));
    const filePath = path.join(directory, 'rendition.mp4');
    await writeFile(filePath, Buffer.from('abcd'));
    const uploaded: Array<{ key: string; bytes: number; mimeType: string }> = [];
    let heads = 0;
    const storage = {
      async headObject() {
        heads += 1;
        if (heads === 1) {
          return { exists: false };
        }
        return head({ etag: '"other"' });
      },
      async putObject() {
        return { etag: '"etag"' };
      },
    };
    try {
      await expect(
        uploadVerifiedDerivative({
          storage: storage as unknown as Pick<StorageService, 'headObject' | 'putObject'>,
          filePath,
          storageKey: 'videos/a/rendition/b',
          mimeType: 'video/mp4',
          identity,
          signal: new AbortController().signal,
          stream: false,
          uploaded,
          bytes: 4,
        }),
      ).rejects.toMatchObject({ errorCode: 'STORAGE_OPERATION_UNCERTAIN' });
      expect(uploaded).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
