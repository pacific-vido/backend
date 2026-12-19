import { describe, expect, it } from 'vitest';
import { MAX_PART_BYTES, MIN_MULTIPART_PART_BYTES } from './limits.js';
import {
  canCommitUploadOperation,
  canTransitionUpload,
  heartbeatUploadLease,
  uploadSessionViolations,
  type UploadSessionDraft,
} from './upload-session.js';

const createdAt = new Date('2026-06-01T12:00:00.000Z');
const hex = 'ab'.repeat(32);

function draft(overrides: Partial<UploadSessionDraft> = {}): UploadSessionDraft {
  return {
    status: 'INITIALIZING',
    bucket: 'pacificvido-test-videos',
    storageKey: 'videos/11111111-1111-4111-8111-111111111111/original/session',
    uploadId: null,
    declaredByteSize: 1_048_576n,
    partSizeBytes: MAX_PART_BYTES,
    partCount: 1,
    mimeType: 'video/mp4',
    fileFingerprint: hex,
    expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60 * 1000),
    fence: 0,
    operationId: null,
    leaseUntil: null,
    errorCode: null,
    createdAt,
    resolvedAt: null,
    idempotencyKey: null,
    requestHash: null,
    ...overrides,
  };
}

describe('upload session transitions', () => {
  it('follows the session automaton', () => {
    expect(canTransitionUpload('INITIALIZING', 'OPEN')).toBe(true);
    expect(canTransitionUpload('INITIALIZING', 'FAILED')).toBe(true);
    expect(canTransitionUpload('OPEN', 'COMPLETING')).toBe(true);
    expect(canTransitionUpload('OPEN', 'ABORTING')).toBe(true);
    expect(canTransitionUpload('OPEN', 'EXPIRED')).toBe(true);
    expect(canTransitionUpload('COMPLETING', 'COMPLETED')).toBe(true);
    expect(canTransitionUpload('COMPLETING', 'FAILED')).toBe(true);
    expect(canTransitionUpload('ABORTING', 'ABORTED')).toBe(true);
    expect(canTransitionUpload('ABORTING', 'FAILED')).toBe(true);
  });

  it('rejects terminal changes and complete after abort', () => {
    for (const status of ['COMPLETED', 'ABORTED', 'EXPIRED', 'FAILED'] as const) {
      expect(canTransitionUpload(status, 'OPEN')).toBe(false);
    }
    expect(canTransitionUpload('COMPLETED', 'ABORTED')).toBe(false);
    expect(canTransitionUpload('ABORTED', 'COMPLETED')).toBe(false);
    expect(canTransitionUpload('COMPLETING', 'ABORTING')).toBe(false);
    expect(canTransitionUpload('COMPLETING', 'OPEN')).toBe(true);
    expect(canTransitionUpload('INITIALIZING', 'COMPLETED')).toBe(false);
  });
});

describe('upload session checks', () => {
  it('accepts an initializing single-part session', () => {
    expect(uploadSessionViolations(draft())).toEqual([]);
  });

  it('accepts multipart parts from 5 MiB through 16 MiB', () => {
    expect(
      uploadSessionViolations(
        draft({
          declaredByteSize: BigInt(MIN_MULTIPART_PART_BYTES + 1),
          partSizeBytes: MIN_MULTIPART_PART_BYTES,
          partCount: 2,
        }),
      ),
    ).toEqual([]);
    expect(
      uploadSessionViolations(
        draft({
          declaredByteSize: BigInt(MAX_PART_BYTES * 2),
          partSizeBytes: MAX_PART_BYTES,
          partCount: 2,
        }),
      ),
    ).toEqual([]);
  });

  it('rejects an empty object, a part above 16 MiB, and a short multipart part', () => {
    expect(uploadSessionViolations(draft({ declaredByteSize: 0n }))).toContain(
      'DECLARED_BYTE_SIZE',
    );
    expect(
      uploadSessionViolations(draft({ declaredByteSize: 2_147_483_649n })),
    ).toContain('DECLARED_BYTE_SIZE');
    expect(uploadSessionViolations(draft({ partCount: 0 }))).toContain(
      'PART_COUNT',
    );
    expect(uploadSessionViolations(draft({ partCount: 10_001 }))).toContain(
      'PART_COUNT',
    );
    expect(
      uploadSessionViolations(
        draft({
          declaredByteSize: BigInt(MIN_MULTIPART_PART_BYTES - 1),
          partSizeBytes: MIN_MULTIPART_PART_BYTES - 1,
          partCount: 2,
        }),
      ),
    ).toContain('PART_SHAPE');
    expect(
      uploadSessionViolations(draft({ partSizeBytes: MAX_PART_BYTES + 1 })),
    ).toContain('PART_SHAPE');
  });

  it('requires the storage key, mime, fingerprint, and paired idempotency hash', () => {
    expect(
      uploadSessionViolations(draft({ storageKey: 'originals/file' })),
    ).toContain('STORAGE_KEY');
    expect(
      uploadSessionViolations(draft({ storageKey: 'videos/../secret' })),
    ).toContain('STORAGE_KEY');
    expect(uploadSessionViolations(draft({ mimeType: 'text/plain' }))).toContain(
      'MIME',
    );
    expect(uploadSessionViolations(draft({ mimeType: 'video/MP4' }))).toContain(
      'MIME',
    );
    expect(uploadSessionViolations(draft({ fileFingerprint: 'abc' }))).toContain(
      'FINGERPRINT',
    );
    expect(
      uploadSessionViolations(draft({ idempotencyKey: 'key-only' })),
    ).toContain('IDEMPOTENCY_PAIR');
    expect(
      uploadSessionViolations(
        draft({ idempotencyKey: null, requestHash: hex }),
      ),
    ).toContain('IDEMPOTENCY_PAIR');
    expect(
      uploadSessionViolations(
        draft({
          idempotencyKey: '11111111-1111-4111-8111-111111111111',
          requestHash: hex,
        }),
      ),
    ).toEqual([]);
  });

  it('keeps upload id, lease, resolution, and error code on the allowed states', () => {
    expect(uploadSessionViolations(draft({ status: 'OPEN' }))).toContain(
      'UPLOAD_ID',
    );
    expect(
      uploadSessionViolations(
        draft({ status: 'OPEN', uploadId: 'create-response-id' }),
      ),
    ).toEqual([]);
    expect(
      uploadSessionViolations(
        draft({
          status: 'COMPLETING',
          uploadId: 'create-response-id',
          operationId: '22222222-2222-4222-8222-222222222222',
          leaseUntil: new Date(createdAt.getTime() + 5 * 60 * 1000),
        }),
      ),
    ).toEqual([]);
    expect(
      uploadSessionViolations(
        draft({
          status: 'OPEN',
          uploadId: 'create-response-id',
          operationId: '22222222-2222-4222-8222-222222222222',
        }),
      ),
    ).toContain('OPERATION_LEASE');
    expect(
      uploadSessionViolations(
        draft({
          status: 'FAILED',
          resolvedAt: new Date(createdAt.getTime() + 10 * 60 * 1000),
          errorCode: 'CREATE_REJECTED',
        }),
      ),
    ).toEqual([]);
    expect(
      uploadSessionViolations(draft({ status: 'OPEN', uploadId: 'id', resolvedAt: createdAt })),
    ).toContain('RESOLVED_AT');
    expect(
      uploadSessionViolations(
        draft({
          status: 'FAILED',
          resolvedAt: new Date(createdAt.getTime() + 10 * 60 * 1000),
          errorCode: 'lowercase',
        }),
      ),
    ).toContain('ERROR_CODE');
    expect(uploadSessionViolations(draft({ fence: -1 }))).toContain('FENCE');
    expect(
      uploadSessionViolations(draft({ expiresAt: createdAt })),
    ).toContain('EXPIRES_AT');
  });
});

describe('upload lease and fence', () => {
  it('commits only the current fence and operation while the owner is active', () => {
    const operationId = '22222222-2222-4222-8222-222222222222';
    expect(
      canCommitUploadOperation({
        fence: 2,
        operationId,
        expectedFence: 2,
        expectedOperationId: operationId,
        videoDeleted: false,
        ownerDisabled: false,
      }),
    ).toBe(true);
    expect(
      canCommitUploadOperation({
        fence: 2,
        operationId,
        expectedFence: 1,
        expectedOperationId: operationId,
        videoDeleted: false,
        ownerDisabled: false,
      }),
    ).toBe(false);
    expect(
      canCommitUploadOperation({
        fence: 2,
        operationId,
        expectedFence: 2,
        expectedOperationId: operationId,
        videoDeleted: true,
        ownerDisabled: false,
      }),
    ).toBe(false);
  });

  it('extends a lease without consuming an attempt', () => {
    expect(heartbeatUploadLease({ fence: 4, requestFence: 4, attempts: 1 })).toEqual({
      extended: true,
      attempts: 1,
    });
    expect(heartbeatUploadLease({ fence: 4, requestFence: 3, attempts: 1 })).toEqual({
      extended: false,
      attempts: 1,
    });
  });
});
