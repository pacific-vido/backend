import {
  applyExpiredJobLease,
  canTransitionJob,
  canTransitionVideo,
  type VideoProcessingStatus,
} from '../../videos/domain/processing-job.js';
import { isErrorCode } from '../../videos/domain/limits.js';
import {
  RETRY_BACKOFF_CAP_SECONDS,
  RETRY_BACKOFF_FIRST_SECONDS,
  RETRY_BACKOFF_SECOND_SECONDS,
} from '../worker.constants.js';
import type { ProcessorOutcome } from './processing-queue.types.js';

export const TEMPORARY_ERROR_CODE = 'PROCESSING_TEMPORARY';
export const LOST_WORKER_ERROR_CODE = 'WORKER_LOST';

export const PERMANENT_MEDIA_ERROR_CODES = [
  'MEDIA_UNREADABLE',
  'MEDIA_DURATION_EXCEEDED',
  'MEDIA_RESOLUTION_EXCEEDED',
  'MEDIA_TOO_COMPLEX',
] as const;

export type CancellationReason =
  | 'VIDEO_DELETED'
  | 'PLAYBACK_BLOCKED'
  | 'USER_DISABLED';

/**
 * Preliminary backoff, not an Accepted limit. The first failed claim waits
 * 30 seconds, the second 120, and later claims quadruple until one day.
 * Attempts are already incremented by claim and are not changed here.
 */
export function retryBackoffSeconds(attemptsAfterClaim: number): number {
  if (!Number.isInteger(attemptsAfterClaim) || attemptsAfterClaim < 1) {
    throw new Error('ATTEMPTS_INVALID');
  }
  if (attemptsAfterClaim === 1) {
    return RETRY_BACKOFF_FIRST_SECONDS;
  }
  if (attemptsAfterClaim === 2) {
    return RETRY_BACKOFF_SECOND_SECONDS;
  }
  const scaled =
    RETRY_BACKOFF_SECOND_SECONDS * 4 ** (attemptsAfterClaim - 2);
  return Math.min(scaled, RETRY_BACKOFF_CAP_SECONDS);
}

export function decideTemporaryFailure(
  attempts: number,
  maxAttempts: number,
): { status: 'PENDING' | 'FAILED'; permanent: false } {
  const status = attempts < maxAttempts ? 'PENDING' : 'FAILED';
  if (!canTransitionJob('RUNNING', status)) {
    throw new Error('ILLEGAL_JOB_TRANSITION');
  }
  return { status, permanent: false };
}

export function decidePermanentFailure(): {
  status: 'FAILED';
  permanent: true;
} {
  if (!canTransitionJob('RUNNING', 'FAILED')) {
    throw new Error('ILLEGAL_JOB_TRANSITION');
  }
  return { status: 'FAILED', permanent: true };
}

export function decideRecovery(input: {
  attempts: number;
  maxAttempts: number;
  permanent: boolean;
}): { status: 'PENDING' | 'FAILED'; permanent: boolean } {
  const decision = applyExpiredJobLease(input);
  if (!canTransitionJob('RUNNING', decision.status)) {
    throw new Error('ILLEGAL_JOB_TRANSITION');
  }
  return decision;
}

export function videoStatusAfterFailure(
  current: string,
): VideoProcessingStatus | null {
  if (
    current !== 'UPLOADING' &&
    current !== 'PROCESSING' &&
    current !== 'READY' &&
    current !== 'FAILED'
  ) {
    return null;
  }
  if (canTransitionVideo(current, 'FAILED')) {
    return 'FAILED';
  }
  return null;
}

export function cancellationReason(input: {
  deletedAt: Date | null;
  moderationStatus: string;
  disabledAt: Date | null;
}): CancellationReason | null {
  if (input.deletedAt !== null) {
    return 'VIDEO_DELETED';
  }
  if (input.moderationStatus === 'PLAYBACK_BLOCKED') {
    return 'PLAYBACK_BLOCKED';
  }
  if (input.disabledAt !== null) {
    return 'USER_DISABLED';
  }
  return null;
}

export type NormalizedOutcome =
  | { action: 'RETRY'; errorCode: string; backoffSeconds: number }
  | { action: 'FAIL'; errorCode: string; permanent: boolean }
  | { action: 'CANCEL' }
  | { action: 'IGNORE' };

export function normalizeOutcome(
  outcome: ProcessorOutcome,
  attempts: number,
  maxAttempts: number,
): NormalizedOutcome {
  if (outcome.kind === 'CANCEL') {
    return { action: 'CANCEL' };
  }
  if (outcome.kind === 'PERMANENT_FAILURE') {
    if (!isPermanentMediaCode(outcome.errorCode)) {
      return normalizeOutcome(
        { kind: 'RETRY', errorCode: TEMPORARY_ERROR_CODE },
        attempts,
        maxAttempts,
      );
    }
    return { action: 'FAIL', errorCode: outcome.errorCode, permanent: true };
  }
  if (outcome.kind !== 'RETRY') {
    return { action: 'IGNORE' };
  }
  const decision = decideTemporaryFailure(attempts, maxAttempts);
  const errorCode = safeCode(outcome.errorCode, TEMPORARY_ERROR_CODE);
  if (decision.status === 'PENDING') {
    return {
      action: 'RETRY',
      errorCode,
      backoffSeconds: retryBackoffSeconds(attempts),
    };
  }
  return { action: 'FAIL', errorCode, permanent: false };
}

function safeCode(code: string, fallback: string): string {
  return isErrorCode(code) ? code : fallback;
}

function isPermanentMediaCode(code: string): boolean {
  return (PERMANENT_MEDIA_ERROR_CODES as readonly string[]).includes(code);
}
