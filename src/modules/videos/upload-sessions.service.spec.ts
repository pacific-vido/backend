import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageError, StorageErrorCode } from '../storage/storage.errors.js';
import {
  VideoModerationStatus,
  VideoProcessingStatus,
  VideoUploadSessionStatus,
  VideoVisibility,
} from '../../generated/prisma/client.js';
import { UploadRateLimitService } from './upload-rate-limit.service.js';
import { UploadSessionsService } from './upload-sessions.service.js';
import type { UploadSnapshot } from './upload-snapshot.js';
import { UPLOAD_PART_RATE_MAX } from './upload-timing.js';
import { VideoCode } from './video-api.error.js';

const fingerprint = 'cd'.repeat(32);
const NOW = new Date('2026-06-01T12:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

function snapshot(overrides: Partial<UploadSnapshot> = {}): UploadSnapshot {
  return {
    videoId: '11111111-1111-4111-8111-111111111111',
    sessionId: '22222222-2222-4222-8222-222222222222',
    ownerId: '33333333-3333-4333-8333-333333333333',
    status: VideoUploadSessionStatus.INITIALIZING,
    processingStatus: VideoProcessingStatus.UPLOADING,
    moderationStatus: VideoModerationStatus.CLEAR,
    visibility: VideoVisibility.PRIVATE,
    title: 'Lesson',
    description: '',
    deletedAt: null,
    disabledAt: null,
    declaredByteSize: 1000n,
    partSizeBytes: 1000,
    partCount: 1,
    mimeType: 'video/mp4',
    fileFingerprint: fingerprint,
    expiresAt: new Date(NOW.getTime() + 60 * 60 * 1000),
    fence: 0,
    operationId: null,
    leaseUntil: null,
    errorCode: null,
    uploadId: null,
    storageKey:
      'videos/11111111-1111-4111-8111-111111111111/original/22222222-2222-4222-8222-222222222222',
    bucket: 'pacificvido-dev-videos',
    createdAt: NOW,
    resolvedAt: null,
    ...overrides,
  };
}

function service(overrides?: {
  lifecycle?: Record<string, ReturnType<typeof vi.fn>>;
  storage?: Record<string, ReturnType<typeof vi.fn>>;
  rateLimit?: UploadRateLimitService;
}) {
  const lifecycle = {
    createLibraryVideo: vi.fn(),
    createFollowUpUpload: vi.fn(),
    markOpen: vi.fn().mockResolvedValue(true),
    failInitializing: vi.fn().mockResolvedValue(true),
    loadSnapshot: vi.fn(),
    claim: vi.fn(),
    ...overrides?.lifecycle,
  };
  const storage = {
    createMultipartUpload: vi.fn().mockResolvedValue({ uploadId: 'create-id' }),
    presignUploadPart: vi.fn().mockImplementation(
      async (input: { partNumber: number; contentLength: number }) => ({
        url: `https://upload.test/part/${input.partNumber}`,
        expiresInSeconds: 900,
        contentLength: input.contentLength,
        partNumber: input.partNumber,
        signedHeaders: ['content-length'],
      }),
    ),
    listParts: vi.fn(),
    isEnabled: vi.fn().mockReturnValue(true),
    configuredBucket: vi.fn().mockReturnValue('pacificvido-dev-videos'),
    ...overrides?.storage,
  };
  const uploads = new UploadSessionsService(
    lifecycle as never,
    {} as never,
    storage as never,
    overrides?.rateLimit ?? new UploadRateLimitService(),
  );
  return { uploads, lifecycle, storage };
}

const body = {
  title: 'Lesson',
  declaredByteSize: '1000',
  mimeType: 'video/mp4',
  fileFingerprint: fingerprint,
};

describe('UploadSessionsService', () => {
  it('requires an idempotency key and rejects a non-UUID key', async () => {
    const { uploads, lifecycle } = service();
    await expect(uploads.createVideo('user', body, undefined)).rejects.toMatchObject({
      response: { code: VideoCode.IDEMPOTENCY_KEY_REQUIRED },
    });
    await expect(uploads.createVideo('user', body, 'not-a-uuid')).rejects.toMatchObject({
      response: { code: VideoCode.VALIDATION },
    });
    expect(lifecycle.createLibraryVideo).not.toHaveBeenCalled();
  });

  it('fails a session when create is rejected and does not repeat an uncertain create', async () => {
    const initial = snapshot();
    const { uploads, lifecycle, storage } = service();
    lifecycle.createLibraryVideo.mockResolvedValue({
      replayed: false,
      snapshot: initial,
    });
    lifecycle.loadSnapshot.mockResolvedValue(initial);
    storage.createMultipartUpload.mockRejectedValueOnce(
      new StorageError(StorageErrorCode.INVALID_REQUEST, 'createMultipartUpload'),
    );
    await expect(
      uploads.createVideo('33333333-3333-4333-8333-333333333333', body, crypto.randomUUID()),
    ).rejects.toMatchObject({ response: { code: VideoCode.CONFLICT } });
    expect(lifecycle.failInitializing).toHaveBeenCalledTimes(1);
    expect(storage.createMultipartUpload).toHaveBeenCalledTimes(1);

    storage.createMultipartUpload.mockRejectedValueOnce(
      new StorageError(StorageErrorCode.OPERATION_UNCERTAIN, 'createMultipartUpload'),
    );
    await expect(
      uploads.createVideo('33333333-3333-4333-8333-333333333333', body, crypto.randomUUID()),
    ).rejects.toMatchObject({ status: 503 });
    expect(lifecycle.failInitializing).toHaveBeenCalledTimes(1);
    expect(lifecycle.markOpen).not.toHaveBeenCalled();
  });

  it('opens the session with the exact create upload id and signs server part lengths', async () => {
    const initial = snapshot();
    const opened = snapshot({
      status: VideoUploadSessionStatus.OPEN,
      uploadId: 'create-id',
    });
    const { uploads, lifecycle, storage } = service();
    lifecycle.createLibraryVideo.mockResolvedValue({
      replayed: false,
      snapshot: initial,
    });
    lifecycle.loadSnapshot.mockResolvedValue(opened);
    const created = await uploads.createVideo(
      '33333333-3333-4333-8333-333333333333',
      body,
      crypto.randomUUID(),
    );
    expect(lifecycle.markOpen).toHaveBeenCalledWith(initial.sessionId, 'create-id');
    expect(storage.createMultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: initial.sessionId }),
    );
    expect(created.statusCode).toBe(201);
    expect(created.body.parts).toEqual([
      {
        partNumber: 1,
        url: 'https://upload.test/part/1',
        contentLength: '1000',
      },
    ]);
    expect(JSON.stringify(created.body)).not.toContain('create-id');
    expect(JSON.stringify(created.body)).not.toContain(initial.storageKey);
  });

  it('refuses a different fingerprint and rate-limits part URLs for one process', async () => {
    const opened = snapshot({
      status: VideoUploadSessionStatus.OPEN,
      uploadId: 'create-id',
    });
    const limiter = new UploadRateLimitService();
    const { uploads, lifecycle } = service({
      lifecycle: { loadSnapshot: vi.fn().mockResolvedValue(opened) },
      rateLimit: limiter,
    });
    await expect(
      uploads.issueParts(
        opened.ownerId,
        opened.videoId,
        opened.sessionId,
        [1],
        'ef'.repeat(32),
      ),
    ).rejects.toMatchObject({ response: { code: VideoCode.CONFLICT } });
    for (let attempt = 0; attempt < UPLOAD_PART_RATE_MAX; attempt += 1) {
      await uploads.issueParts(
        opened.ownerId,
        opened.videoId,
        opened.sessionId,
        [1],
        fingerprint,
      );
    }
    await expect(
      uploads.issueParts(
        opened.ownerId,
        opened.videoId,
        opened.sessionId,
        [1],
        fingerprint,
      ),
    ).rejects.toMatchObject({ response: { code: VideoCode.RATE_LIMITED } });
    expect(lifecycle.loadSnapshot).toHaveBeenCalled();
  });

  it('rejects an invalid fingerprint before claiming completion', async () => {
    const opened = snapshot({
      status: VideoUploadSessionStatus.OPEN,
      uploadId: 'create-id',
    });
    const { uploads, lifecycle } = service({
      lifecycle: { loadSnapshot: vi.fn().mockResolvedValue(opened) },
    });
    await expect(
      uploads.complete(
        opened.ownerId,
        opened.videoId,
        opened.sessionId,
        [{ partNumber: 1, etag: '"part"' }],
        'not-a-fingerprint',
      ),
    ).rejects.toMatchObject({ response: { code: VideoCode.VALIDATION } });
    expect(lifecycle.claim).not.toHaveBeenCalled();
  });

  it('hides another user video', async () => {
    const opened = snapshot({
      status: VideoUploadSessionStatus.OPEN,
      uploadId: 'create-id',
    });
    const { uploads } = service({
      lifecycle: { loadSnapshot: vi.fn().mockResolvedValue(opened) },
    });
    await expect(
      uploads.getSession(
        '44444444-4444-4444-8444-444444444444',
        opened.videoId,
        opened.sessionId,
        undefined,
      ),
    ).rejects.toMatchObject({ response: { code: VideoCode.NOT_FOUND } });
  });
});
