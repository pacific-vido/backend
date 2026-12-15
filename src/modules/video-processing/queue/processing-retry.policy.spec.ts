import { describe, expect, it } from 'vitest';
import {
  cancellationReason,
  decideRecovery,
  decideTemporaryFailure,
  normalizeOutcome,
  retryBackoffSeconds,
  videoStatusAfterFailure,
} from './processing-retry.policy.js';

describe('processing retry policy', () => {
  it('waits 30 seconds, then 120, and caps later preliminary delays', () => {
    expect(retryBackoffSeconds(1)).toBe(30);
    expect(retryBackoffSeconds(2)).toBe(120);
    expect(retryBackoffSeconds(3)).toBe(480);
    expect(retryBackoffSeconds(10)).toBe(86_400);
  });

  it('keeps the attempt count from claim and stops at maxAttempts', () => {
    expect(decideTemporaryFailure(1, 3)).toEqual({
      status: 'PENDING',
      permanent: false,
    });
    expect(decideTemporaryFailure(3, 3)).toEqual({
      status: 'FAILED',
      permanent: false,
    });
    expect(
      normalizeOutcome(
        { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' },
        2,
        3,
      ),
    ).toMatchObject({ action: 'RETRY', backoffSeconds: 120 });
    expect(
      normalizeOutcome(
        { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' },
        3,
        3,
      ),
    ).toEqual({
      action: 'FAIL',
      errorCode: 'PROCESSING_TEMPORARY',
      permanent: false,
    });
  });

  it('marks the known media failures permanent and does not invent a media code', () => {
    expect(
      normalizeOutcome(
        { kind: 'PERMANENT_FAILURE', errorCode: 'MEDIA_UNREADABLE' },
        1,
        3,
      ),
    ).toEqual({
      action: 'FAIL',
      errorCode: 'MEDIA_UNREADABLE',
      permanent: true,
    });
    expect(
      normalizeOutcome(
        { kind: 'PERMANENT_FAILURE', errorCode: 'not a code' },
        1,
        3,
      ),
    ).toMatchObject({ action: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' });
  });

  it('returns an expired lease with attempts left and fails an exhausted one', () => {
    expect(
      decideRecovery({ attempts: 1, maxAttempts: 3, permanent: false }),
    ).toEqual({ status: 'PENDING', permanent: false });
    expect(
      decideRecovery({ attempts: 3, maxAttempts: 3, permanent: false }),
    ).toEqual({ status: 'FAILED', permanent: false });
  });

  it('cancels deleted, blocked, and disabled work without changing a ready video', () => {
    expect(
      cancellationReason({
        deletedAt: new Date('2026-12-14T00:00:00.000Z'),
        moderationStatus: 'CLEAR',
        disabledAt: null,
      }),
    ).toBe('VIDEO_DELETED');
    expect(
      cancellationReason({
        deletedAt: null,
        moderationStatus: 'PLAYBACK_BLOCKED',
        disabledAt: null,
      }),
    ).toBe('PLAYBACK_BLOCKED');
    expect(
      cancellationReason({
        deletedAt: null,
        moderationStatus: 'CLEAR',
        disabledAt: new Date('2026-12-14T00:00:00.000Z'),
      }),
    ).toBe('USER_DISABLED');
    expect(videoStatusAfterFailure('PROCESSING')).toBe('FAILED');
    expect(videoStatusAfterFailure('READY')).toBeNull();
    expect(videoStatusAfterFailure('FAILED')).toBeNull();
  });
});
