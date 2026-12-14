import { describe, expect, it, vi } from 'vitest';
import { StorageError, StorageErrorCode } from '../storage/storage.errors.js';
import {
  VideoModerationStatus,
  VideoProcessingStatus,
  VideoUploadSessionStatus,
  VideoVisibility,
} from '../../generated/prisma/client.js';
import { UploadReconciliationService } from './upload-reconciliation.service.js';
import type { UploadSnapshot } from './upload-snapshot.js';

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
    fileFingerprint: 'ab'.repeat(32),
    expiresAt: new Date('2026-12-15T12:00:00.000Z'),
    fence: 1,
    operationId: '44444444-4444-4444-8444-444444444444',
    leaseUntil: new Date('2026-12-14T12:03:00.000Z'),
    errorCode: null,
    uploadId: 'create-id',
    storageKey:
      'videos/11111111-1111-4111-8111-111111111111/original/22222222-2222-4222-8222-222222222222',
    bucket: 'pacificvido-dev-videos',
    createdAt: new Date('2026-12-14T11:00:00.000Z'),
    resolvedAt: null,
    ...overrides,
  };
}

describe('UploadReconciliationService', () => {
  it('stores the single list upload id and does not choose among several', async () => {
    const current = snapshot({ uploadId: null, operationId: null, leaseUntil: null, fence: 0 });
    const markOpen = vi.fn().mockResolvedValue(true);
    const failInitializing = vi.fn();
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      listMultipartUploads: vi.fn().mockResolvedValue({
        uploads: [
          { key: current.storageKey, uploadId: 'list-form-id', initiatedAt: null },
        ],
      }),
    };
    const reconciliation = new UploadReconciliationService(
      { loadSnapshot: vi.fn().mockResolvedValue(current), markOpen, failInitializing } as never,
      storage as never,
    );
    await expect(
      reconciliation.recoverInitializing(current.sessionId, new Date('2026-12-14T12:00:00.000Z')),
    ).resolves.toBe('open');
    expect(markOpen).toHaveBeenCalledWith(current.sessionId, 'list-form-id');

    storage.listMultipartUploads.mockResolvedValue({
      uploads: [
        { key: current.storageKey, uploadId: 'one', initiatedAt: null },
        { key: current.storageKey, uploadId: 'two', initiatedAt: null },
      ],
    });
    markOpen.mockClear();
    await expect(
      reconciliation.recoverInitializing(current.sessionId, new Date('2026-12-14T12:00:00.000Z')),
    ).resolves.toBe('ambiguous');
    expect(markOpen).not.toHaveBeenCalled();
    expect(failInitializing).not.toHaveBeenCalled();
  });

  it('fails an empty initializing session only after a second observation past the grace period', async () => {
    const current = snapshot({
      uploadId: null,
      operationId: null,
      leaseUntil: null,
      fence: 0,
      createdAt: new Date('2026-12-14T09:00:00.000Z'),
    });
    const failInitializing = vi.fn().mockResolvedValue(true);
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      listMultipartUploads: vi.fn().mockResolvedValue({ uploads: [] }),
    };
    const reconciliation = new UploadReconciliationService(
      {
        loadSnapshot: vi.fn().mockResolvedValue(current),
        markOpen: vi.fn(),
        failInitializing,
      } as never,
      storage as never,
    );
    const now = new Date('2026-12-14T12:00:00.000Z');
    await expect(reconciliation.recoverInitializing(current.sessionId, now)).resolves.toBe(
      'absent',
    );
    expect(failInitializing).not.toHaveBeenCalled();
    await expect(reconciliation.recoverInitializing(current.sessionId, now)).resolves.toBe(
      'failed',
    );
    expect(failInitializing).toHaveBeenCalledWith(
      current.sessionId,
      'UPLOAD_CREATE_REJECTED',
      now,
    );
  });

  it('does not finalize when complete is uncertain and the object is not confirmed', async () => {
    const current = snapshot({ status: VideoUploadSessionStatus.COMPLETING });
    const finalizeCompleted = vi.fn();
    const releaseCompleteToOpen = vi.fn();
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      headObject: vi.fn().mockResolvedValue({ exists: false }),
      listParts: vi.fn().mockResolvedValue({
        parts: [{ partNumber: 1, size: 1000, etag: '"e"' }],
      }),
      completeMultipartUpload: vi
        .fn()
        .mockRejectedValue(
          new StorageError(StorageErrorCode.OPERATION_UNCERTAIN, 'completeMultipartUpload'),
        ),
    };
    const reconciliation = new UploadReconciliationService(
      { finalizeCompleted, releaseCompleteToOpen } as never,
      storage as never,
    );
    await expect(
      reconciliation.finishComplete(current, 1, current.operationId ?? '', undefined, new Date()),
    ).resolves.toEqual({ type: 'unresolved' });
    expect(storage.completeMultipartUpload).toHaveBeenCalledTimes(1);
    expect(finalizeCompleted).not.toHaveBeenCalled();
    expect(releaseCompleteToOpen).not.toHaveBeenCalled();
  });

  it('registers a confirmed object without calling complete again', async () => {
    const current = snapshot({ status: VideoUploadSessionStatus.COMPLETING });
    const finalizeCompleted = vi.fn().mockResolvedValue('applied');
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      headObject: vi.fn().mockResolvedValue({
        exists: true,
        byteSize: 1000,
        mimeType: 'video/mp4',
        etag: '"object"',
        lastModified: null,
        sessionId: current.sessionId,
      }),
      completeMultipartUpload: vi.fn(),
    };
    const reconciliation = new UploadReconciliationService(
      { finalizeCompleted } as never,
      storage as never,
    );
    await expect(
      reconciliation.finishComplete(current, 4, 'op', undefined, new Date()),
    ).resolves.toEqual({ type: 'done' });
    expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    expect(finalizeCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ fence: 4, operationId: 'op', byteSize: 1000n }),
    );
  });

  it('returns a complete attempt to open when parts are incomplete', async () => {
    const current = snapshot({ status: VideoUploadSessionStatus.COMPLETING });
    const releaseCompleteToOpen = vi.fn().mockResolvedValue(true);
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      headObject: vi.fn().mockResolvedValue({ exists: false }),
      listParts: vi.fn().mockResolvedValue({ parts: [] }),
      completeMultipartUpload: vi.fn(),
    };
    const reconciliation = new UploadReconciliationService(
      { releaseCompleteToOpen, finalizeCompleted: vi.fn() } as never,
      storage as never,
    );
    await expect(
      reconciliation.finishComplete(
        current,
        1,
        current.operationId ?? '',
        undefined,
        new Date(),
      ),
    ).resolves.toEqual({ type: 'incomplete' });
    expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    expect(releaseCompleteToOpen).toHaveBeenCalled();
  });

  it('does not abort a session when the object is already the declared size', async () => {
    const current = snapshot({ status: VideoUploadSessionStatus.ABORTING });
    const finalizeObjectRemains = vi.fn().mockResolvedValue('applied');
    const finalizeAborted = vi.fn();
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      headObject: vi.fn().mockResolvedValue({
        exists: true,
        byteSize: 1000,
        mimeType: null,
        etag: null,
        lastModified: null,
        sessionId: current.sessionId,
      }),
      abortMultipartUpload: vi.fn(),
      deleteObject: vi.fn(),
    };
    const reconciliation = new UploadReconciliationService(
      { finalizeObjectRemains, finalizeAborted } as never,
      storage as never,
    );
    await expect(
      reconciliation.finishAbort(current, 2, 'op', new Date()),
    ).resolves.toEqual({ type: 'done' });
    expect(storage.abortMultipartUpload).not.toHaveBeenCalled();
    expect(storage.deleteObject).not.toHaveBeenCalled();
    expect(finalizeAborted).not.toHaveBeenCalled();
    expect(finalizeObjectRemains).toHaveBeenCalled();
  });

  it('does not register a same-size object from another session', async () => {
    const current = snapshot({ status: VideoUploadSessionStatus.COMPLETING });
    const finalizeCompleted = vi.fn();
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      headObject: vi.fn().mockResolvedValue({
        exists: true,
        byteSize: 1000,
        mimeType: 'video/mp4',
        etag: '"foreign"',
        lastModified: null,
        sessionId: '55555555-5555-4555-8555-555555555555',
      }),
      listParts: vi.fn(),
      completeMultipartUpload: vi.fn(),
      deleteObject: vi.fn(),
    };
    const reconciliation = new UploadReconciliationService(
      { finalizeCompleted, releaseCompleteToOpen: vi.fn(), finalizeLost: vi.fn() } as never,
      storage as never,
    );
    await expect(
      reconciliation.finishComplete(current, 1, 'op', undefined, new Date()),
    ).resolves.toEqual({ type: 'unresolved' });
    expect(finalizeCompleted).not.toHaveBeenCalled();
    expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    expect(storage.deleteObject).not.toHaveBeenCalled();
    expect(current.fileFingerprint).toHaveLength(64);
  });

  it('does not adopt a precondition failure that only matches the declared size', async () => {
    const current = snapshot({ status: VideoUploadSessionStatus.COMPLETING });
    const finalizeCompleted = vi.fn();
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      headObject: vi
        .fn()
        .mockResolvedValueOnce({ exists: false })
        .mockResolvedValueOnce({
          exists: true,
          byteSize: 1000,
          mimeType: 'video/mp4',
          etag: '"foreign"',
          lastModified: null,
          sessionId: null,
        }),
      listParts: vi.fn().mockResolvedValue({
        parts: [{ partNumber: 1, size: 1000, etag: '"e"' }],
      }),
      completeMultipartUpload: vi
        .fn()
        .mockRejectedValue(
          new StorageError(StorageErrorCode.PRECONDITION_FAILED, 'completeMultipartUpload'),
        ),
      deleteObject: vi.fn(),
    };
    const reconciliation = new UploadReconciliationService(
      { finalizeCompleted, releaseCompleteToOpen: vi.fn() } as never,
      storage as never,
    );
    await expect(
      reconciliation.finishComplete(current, 1, 'op', undefined, new Date()),
    ).resolves.toEqual({ type: 'unresolved' });
    expect(finalizeCompleted).not.toHaveBeenCalled();
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('leaves an abort unresolved when the completed object is not this session', async () => {
    const current = snapshot({ status: VideoUploadSessionStatus.ABORTING });
    const finalizeObjectRemains = vi.fn();
    const finalizeAborted = vi.fn();
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => 'pacificvido-dev-videos',
      headObject: vi.fn().mockResolvedValue({
        exists: true,
        byteSize: 1000,
        mimeType: null,
        etag: '"foreign"',
        lastModified: null,
        sessionId: null,
      }),
      abortMultipartUpload: vi.fn(),
      deleteObject: vi.fn(),
    };
    const reconciliation = new UploadReconciliationService(
      { finalizeObjectRemains, finalizeAborted } as never,
      storage as never,
    );
    await expect(
      reconciliation.finishAbort(current, 2, 'op', new Date()),
    ).resolves.toEqual({ type: 'unresolved' });
    expect(finalizeObjectRemains).not.toHaveBeenCalled();
    expect(finalizeAborted).not.toHaveBeenCalled();
    expect(storage.abortMultipartUpload).not.toHaveBeenCalled();
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });
});
