import { describe, expect, it } from 'vitest';
import { VIDEO_PROCESSING_STATUSES } from './limits.js';
import {
  applyExpiredJobLease,
  applyProcessingFailure,
  canPublishReady,
  canTransitionJob,
  canTransitionVideo,
  claimProcessingJob,
  defaultMaxAttempts,
  heartbeatJobLease,
  processingJobViolations,
  type ProcessingJobDraft,
} from './processing-job.js';

const createdAt = new Date('2026-12-10T12:00:00.000Z');

function draft(overrides: Partial<ProcessingJobDraft> = {}): ProcessingJobDraft {
  return {
    status: 'PENDING',
    attempts: 0,
    maxAttempts: 3,
    fence: 0,
    permanent: false,
    leaseUntil: null,
    lockedBy: null,
    lastErrorCode: null,
    createdAt,
    finishedAt: null,
    ...overrides,
  };
}

describe('processing job and video transitions', () => {
  it('keeps CANCELLED off the video status and on the job status', () => {
    expect(VIDEO_PROCESSING_STATUSES).not.toContain('CANCELLED');
    expect(canTransitionJob('PENDING', 'CANCELLED')).toBe(true);
    expect(canTransitionJob('RUNNING', 'CANCELLED')).toBe(true);
    expect(canTransitionVideo('READY', 'PROCESSING')).toBe(false);
    expect(canTransitionVideo('FAILED', 'PROCESSING')).toBe(true);
    expect(canTransitionVideo('UPLOADING', 'PROCESSING')).toBe(true);
    expect(canTransitionVideo('PROCESSING', 'READY')).toBe(true);
  });

  it('treats succeeded, failed, and cancelled jobs as terminal', () => {
    expect(canTransitionJob('SUCCEEDED', 'PENDING')).toBe(false);
    expect(canTransitionJob('FAILED', 'RUNNING')).toBe(false);
    expect(canTransitionJob('CANCELLED', 'PENDING')).toBe(false);
    expect(canTransitionJob('PENDING', 'RUNNING')).toBe(true);
    expect(canTransitionJob('RUNNING', 'SUCCEEDED')).toBe(true);
    expect(canTransitionJob('RUNNING', 'FAILED')).toBe(true);
    expect(canTransitionJob('RUNNING', 'PENDING')).toBe(true);
  });
});

describe('processing job checks', () => {
  it('accepts a pending job at the initial attempt limit', () => {
    expect(defaultMaxAttempts()).toBe(3);
    expect(processingJobViolations(draft())).toEqual([]);
  });

  it('bounds attempts, fence, permanence, lease, and completion time', () => {
    expect(processingJobViolations(draft({ attempts: -1 }))).toContain('ATTEMPTS');
    expect(processingJobViolations(draft({ attempts: 4, maxAttempts: 3 }))).toContain(
      'ATTEMPTS',
    );
    expect(processingJobViolations(draft({ maxAttempts: 0 }))).toContain(
      'MAX_ATTEMPTS',
    );
    expect(processingJobViolations(draft({ maxAttempts: 11 }))).toContain(
      'MAX_ATTEMPTS',
    );
    expect(processingJobViolations(draft({ fence: -1 }))).toContain('FENCE');
    expect(processingJobViolations(draft({ permanent: true }))).toContain(
      'PERMANENT',
    );
    expect(
      processingJobViolations(
        draft({
          status: 'FAILED',
          permanent: true,
          finishedAt: new Date('2026-12-10T12:05:00.000Z'),
          lastErrorCode: 'DURATION_EXCEEDED',
        }),
      ),
    ).toEqual([]);
    expect(
      processingJobViolations(
        draft({ status: 'PENDING', lockedBy: 'worker-a' }),
      ),
    ).toContain('LEASE');
    expect(
      processingJobViolations(
        draft({
          status: 'RUNNING',
          attempts: 1,
          leaseUntil: new Date('2026-12-10T12:05:00.000Z'),
          lockedBy: 'worker-a',
        }),
      ),
    ).toEqual([]);
    expect(
      processingJobViolations(
        draft({
          status: 'SUCCEEDED',
          attempts: 1,
          finishedAt: new Date('2026-12-10T12:05:00.000Z'),
        }),
      ),
    ).toEqual([]);
    expect(processingJobViolations(draft({ status: 'CANCELLED' }))).toContain(
      'FINISHED_AT',
    );
    expect(
      processingJobViolations(draft({ lastErrorCode: 'driver said no' })),
    ).toContain('ERROR_CODE');
  });
});

describe('processing lease, fence, and failure kind', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');

  it('claims a due pending job by advancing fence and attempts together', () => {
    expect(
      claimProcessingJob({
        status: 'PENDING',
        attempts: 1,
        maxAttempts: 3,
        fence: 4,
        permanent: false,
        runAfter: now,
        now,
      }),
    ).toEqual({ ok: true, attempts: 2, fence: 5 });
    expect(
      claimProcessingJob({
        status: 'PENDING',
        attempts: 3,
        maxAttempts: 3,
        fence: 4,
        permanent: false,
        runAfter: now,
        now,
      }),
    ).toEqual({ ok: false, reason: 'ATTEMPTS_EXHAUSTED' });
  });

  it('does not let a stale fence extend the lease or publish ready', () => {
    expect(heartbeatJobLease({ fence: 5, requestFence: 5, attempts: 2 })).toEqual({
      extended: true,
      attempts: 2,
    });
    expect(heartbeatJobLease({ fence: 5, requestFence: 4, attempts: 2 })).toEqual({
      extended: false,
      attempts: 2,
    });
    expect(
      canPublishReady({
        jobStatus: 'RUNNING',
        jobFence: 5,
        workerFence: 4,
        videoDeleted: false,
        hasRendition: true,
        hasThumbnail: true,
        hasPoster: true,
      }),
    ).toBe(false);
    expect(
      canPublishReady({
        jobStatus: 'RUNNING',
        jobFence: 5,
        workerFence: 5,
        videoDeleted: false,
        hasRendition: true,
        hasThumbnail: false,
        hasPoster: true,
      }),
    ).toBe(false);
    expect(
      canPublishReady({
        jobStatus: 'RUNNING',
        jobFence: 5,
        workerFence: 5,
        videoDeleted: false,
        hasRendition: true,
        hasThumbnail: true,
        hasPoster: true,
      }),
    ).toBe(true);
  });

  it('returns a recoverable expired lease to the queue and stops a permanent error', () => {
    expect(
      applyExpiredJobLease({ attempts: 1, maxAttempts: 3, permanent: false }),
    ).toEqual({ status: 'PENDING', permanent: false });
    expect(
      applyExpiredJobLease({ attempts: 3, maxAttempts: 3, permanent: false }),
    ).toEqual({ status: 'FAILED', permanent: false });
    expect(
      applyProcessingFailure({
        kind: 'TEMPORARY',
        attempts: 0,
        maxAttempts: 3,
      }),
    ).toEqual({ status: 'PENDING', permanent: false, attempts: 1 });
    expect(
      applyProcessingFailure({
        kind: 'TEMPORARY',
        attempts: 2,
        maxAttempts: 3,
      }),
    ).toEqual({ status: 'FAILED', permanent: false, attempts: 3 });
    expect(
      applyProcessingFailure({
        kind: 'PERMANENT',
        attempts: 0,
        maxAttempts: 3,
      }),
    ).toEqual({ status: 'FAILED', permanent: true, attempts: 1 });
  });
});
