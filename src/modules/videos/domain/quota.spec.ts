import { describe, expect, it } from 'vitest';
import {
  ORIGINAL_BYTE_LIMIT,
  USER_ORIGINAL_QUOTA_BYTES,
} from './limits.js';
import { assessUploadQuota } from './quota.js';

describe('upload quota', () => {
  it('allows a request that lands exactly on the quota with one active session', () => {
    expect(
      assessUploadQuota({
        storedOriginalBytes: USER_ORIGINAL_QUOTA_BYTES - ORIGINAL_BYTE_LIMIT,
        activeReservationBytes: 0n,
        activeSessionCount: 1,
        requestedBytes: ORIGINAL_BYTE_LIMIT,
      }),
    ).toBe('ok');
  });

  it('counts soft-deleted originals and active reservations, not a third session', () => {
    expect(
      assessUploadQuota({
        storedOriginalBytes: USER_ORIGINAL_QUOTA_BYTES,
        activeReservationBytes: 0n,
        activeSessionCount: 0,
        requestedBytes: 1n,
      }),
    ).toBe('QUOTA_EXCEEDED');
    expect(
      assessUploadQuota({
        storedOriginalBytes: 0n,
        activeReservationBytes: USER_ORIGINAL_QUOTA_BYTES,
        activeSessionCount: 1,
        requestedBytes: 1n,
      }),
    ).toBe('QUOTA_EXCEEDED');
    expect(
      assessUploadQuota({
        storedOriginalBytes: 0n,
        activeReservationBytes: 0n,
        activeSessionCount: 2,
        requestedBytes: 1n,
      }),
    ).toBe('UPLOAD_LIMIT');
  });

  it('rejects a declared size outside the original limit before the quota', () => {
    expect(
      assessUploadQuota({
        storedOriginalBytes: 0n,
        activeReservationBytes: 0n,
        activeSessionCount: 0,
        requestedBytes: ORIGINAL_BYTE_LIMIT + 1n,
      }),
    ).toBe('VALIDATION');
    expect(
      assessUploadQuota({
        storedOriginalBytes: 0n,
        activeReservationBytes: 0n,
        activeSessionCount: 0,
        requestedBytes: 0n,
      }),
    ).toBe('VALIDATION');
  });
});
