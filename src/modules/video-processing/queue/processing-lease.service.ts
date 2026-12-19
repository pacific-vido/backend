import { Injectable } from '@nestjs/common';
import {
  canarySqlFlags,
  type ProcessingCanaryScope,
} from './processing-canary.js';
import { Prisma, type PrismaClient } from '../../../generated/prisma/client.js';
import { isErrorCode } from '../../videos/domain/limits.js';
import { lockUserRow } from '../../../database/locks/user-lock.js';
import { lockVideoRow } from '../../../database/locks/video-lock.js';
import {
  QUEUE_TRANSACTION,
  lockProcessingJobRow,
  setQueueLockTimeout,
} from './processing-locks.js';
import {
  LOST_WORKER_ERROR_CODE,
  cancellationReason,
  decidePermanentFailure,
  decideRecovery,
  decideTemporaryFailure,
  normalizeOutcome,
  videoStatusAfterFailure,
  type CancellationReason,
} from './processing-retry.policy.js';
import {
  dateValue,
  flagValue,
  numberValue,
  type ApplyResult,
  type ClaimedProcessingJob,
  type HeartbeatResult,
  type ProcessorOutcome,
  type RecoveryResult,
} from './processing-queue.types.js';
import { assertWorkerId } from './worker-identity.js';
import { QueueDatabase } from './queue-database.js';

interface JobState {
  jobStatus: string;
  attempts: number;
  maxAttempts: number;
  fence: number;
  permanent: boolean;
  lockedBy: string | null;
  leaseActive: boolean;
  expired: boolean;
  videoStatus: string;
  deletedAt: Date | null;
  moderationStatus: string;
  disabledAt: Date | null;
}

interface StateRow {
  jobStatus: string;
  attempts: number | bigint;
  maxAttempts: number | bigint;
  fence: number | bigint;
  permanent: boolean | string | null;
  lockedBy: string | null;
  leaseActive: boolean | string | null;
  expired: boolean | string | null;
  videoStatus: string;
  deletedAt: Date | string | null;
  moderationStatus: string;
  disabledAt: Date | string | null;
}

/**
 * Multi-row writes lock the owner, then the video, then the job.
 * A claim that only used SKIP LOCKED must not call these in the same transaction.
 * Heartbeat is a single job update and does not lock the user or the video.
 */
export async function heartbeatJob(
  db: PrismaClient,
  job: ClaimedProcessingJob,
  leaseSeconds: number,
): Promise<HeartbeatResult> {
  assertWorkerId(job.lockedBy);
  assertLeaseSeconds(leaseSeconds);
  const rows = await db.$queryRaw<
    Array<{ leaseUntil: Date | string; attempts: number | bigint; fence: number | bigint }>
  >`
    UPDATE video_processing_jobs
    SET
      lease_until = clock_timestamp() + (CAST(${leaseSeconds} AS integer) * INTERVAL '1 second'),
      updated_at = clock_timestamp()
    WHERE id = CAST(${job.id} AS uuid)
      AND status = 'RUNNING'::video_processing_job_status
      AND locked_by = ${job.lockedBy}
      AND fence = ${job.fence}
      AND lease_until > clock_timestamp()
    RETURNING
      lease_until AS "leaseUntil",
      attempts,
      fence
  `;
  const row = rows[0];
  if (!row) {
    return { ok: false };
  }
  const attempts = numberValue(row.attempts);
  const fence = numberValue(row.fence);
  if (attempts !== job.attempts || fence !== job.fence) {
    return { ok: false };
  }
  return { ok: true, leaseUntil: dateValue(row.leaseUntil), attempts, fence };
}

export async function applyActiveOutcome(
  db: PrismaClient,
  job: ClaimedProcessingJob,
  outcome: ProcessorOutcome,
): Promise<ApplyResult> {
  assertWorkerId(job.lockedBy);
  const normalized = normalizeOutcome(outcome, job.attempts, job.maxAttempts);
  if (normalized.action === 'IGNORE') {
    return 'lost';
  }
  const ownerId = await lookupOwner(db, job.videoId);
  if (ownerId === null) {
    return 'lost';
  }
  return db.$transaction(async (tx) => {
    await setQueueLockTimeout(tx);
    await lockUserRow(tx, ownerId);
    await lockVideoRow(tx, job.videoId);
    await lockProcessingJobRow(tx, job.id);
    const row = await readState(tx, job.id, job.videoId, ownerId);
    if (row === null || !activelyOwned(row, job)) {
      return 'lost';
    }
    const reason = cancellationReason(row);
    if (reason !== null) {
      const updated = await cancelOwnedJob(tx, job, reason);
      return updated ? 'cancelled' : 'lost';
    }
    if (normalized.action === 'CANCEL') {
      const updated = await cancelOwnedJob(tx, job, 'PROCESSING_CANCELLED');
      return updated ? 'cancelled' : 'lost';
    }
    if (normalized.action === 'RETRY') {
      const decision = decideTemporaryFailure(job.attempts, job.maxAttempts);
      if (decision.status !== 'PENDING') {
        throw new Error('ILLEGAL_JOB_TRANSITION');
      }
      const updated = await requeueOwnedJob(
        tx,
        job,
        normalized.errorCode,
        normalized.backoffSeconds,
      );
      return updated ? 'applied' : 'lost';
    }
    if (normalized.permanent) {
      decidePermanentFailure();
    } else {
      const decision = decideTemporaryFailure(job.attempts, job.maxAttempts);
      if (decision.status !== 'FAILED') {
        throw new Error('ILLEGAL_JOB_TRANSITION');
      }
    }
    const updated = await failOwnedJob(
      tx,
      job,
      normalized.errorCode,
      normalized.permanent,
    );
    if (!updated) {
      return 'lost';
    }
    await failVideoIfAllowed(tx, job.videoId, row.videoStatus);
    return 'applied';
  }, QUEUE_TRANSACTION);
}

export async function recoverExpiredJob(
  db: PrismaClient,
  jobId: string,
  videoId: string,
  scope: ProcessingCanaryScope | null = null,
): Promise<RecoveryResult> {
  if (scope !== null && !(await jobMatchesCanary(db, jobId, videoId, scope))) {
    return 'skipped';
  }
  const ownerId = await lookupOwner(db, videoId);
  if (ownerId === null) {
    return 'skipped';
  }
  return db.$transaction(async (tx) => {
    await setQueueLockTimeout(tx);
    await lockUserRow(tx, ownerId);
    await lockVideoRow(tx, videoId);
    await lockProcessingJobRow(tx, jobId);
    const row = await readState(tx, jobId, videoId, ownerId);
    if (row === null || row.jobStatus !== 'RUNNING' || !row.expired) {
      return 'skipped';
    }
    const reason = cancellationReason(row);
    if (reason !== null) {
      const updated = await cancelExpiredJob(tx, jobId, reason);
      return updated ? 'changed' : 'skipped';
    }
    const decision = decideRecovery({
      attempts: row.attempts,
      maxAttempts: row.maxAttempts,
      permanent: row.permanent,
    });
    if (decision.status === 'PENDING') {
      const updated = await requeueExpiredJob(tx, jobId);
      return updated ? 'changed' : 'skipped';
    }
    const updated = await failExpiredJob(tx, jobId, decision.permanent);
    if (!updated) {
      return 'skipped';
    }
    await failVideoIfAllowed(tx, videoId, row.videoStatus);
    return 'changed';
  }, QUEUE_TRANSACTION);
}

async function jobMatchesCanary(
  db: PrismaClient,
  jobId: string,
  videoId: string,
  scope: ProcessingCanaryScope,
): Promise<boolean> {
  const flags = canarySqlFlags(scope);
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT job.id
    FROM video_processing_jobs AS job
    INNER JOIN videos AS video ON video.id = job.video_id
    WHERE job.id = CAST(${jobId} AS uuid)
      AND job.video_id = CAST(${videoId} AS uuid)
      AND video.owner_id = CAST(${flags.userId} AS uuid)
      AND (CAST(${flags.hasVideo} AS integer) = 0 OR job.video_id = CAST(${flags.videoId} AS uuid))
      AND (CAST(${flags.hasJob} AS integer) = 0 OR job.id = CAST(${flags.jobId} AS uuid))
      AND (CAST(${flags.hasVideo} AS integer) = 1 OR CAST(${flags.hasJob} AS integer) = 1)
  `;
  return rows.length === 1;
}

async function lookupOwner(
  db: PrismaClient,
  videoId: string,
): Promise<string | null> {
  const rows = await db.$queryRaw<Array<{ ownerId: string }>>`
    SELECT owner_id AS "ownerId"
    FROM videos
    WHERE id = CAST(${videoId} AS uuid)
  `;
  return rows[0]?.ownerId ?? null;
}

async function readState(
  tx: Prisma.TransactionClient,
  jobId: string,
  videoId: string,
  ownerId: string,
): Promise<JobState | null> {
  const rows = await tx.$queryRaw<StateRow[]>`
    SELECT
      job.status::text AS "jobStatus",
      job.attempts,
      job.max_attempts AS "maxAttempts",
      job.fence,
      job.permanent,
      job.locked_by AS "lockedBy",
      (job.lease_until > clock_timestamp()) AS "leaseActive",
      (job.lease_until <= clock_timestamp()) AS "expired",
      video.processing_status::text AS "videoStatus",
      video.deleted_at AS "deletedAt",
      video.moderation_status::text AS "moderationStatus",
      owner.disabled_at AS "disabledAt"
    FROM video_processing_jobs AS job
    JOIN videos AS video ON video.id = job.video_id
    JOIN users AS owner ON owner.id = video.owner_id
    WHERE job.id = CAST(${jobId} AS uuid)
      AND job.video_id = CAST(${videoId} AS uuid)
      AND video.owner_id = CAST(${ownerId} AS uuid)
  `;
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    jobStatus: row.jobStatus,
    attempts: numberValue(row.attempts),
    maxAttempts: numberValue(row.maxAttempts),
    fence: numberValue(row.fence),
    permanent: flagValue(row.permanent),
    lockedBy: row.lockedBy,
    leaseActive: flagValue(row.leaseActive),
    expired: flagValue(row.expired),
    videoStatus: row.videoStatus,
    deletedAt: optionalDate(row.deletedAt),
    moderationStatus: row.moderationStatus,
    disabledAt: optionalDate(row.disabledAt),
  };
}

function activelyOwned(row: JobState, job: ClaimedProcessingJob): boolean {
  return (
    row.jobStatus === 'RUNNING' &&
    row.lockedBy === job.lockedBy &&
    row.fence === job.fence &&
    row.attempts === job.attempts &&
    row.leaseActive
  );
}

async function cancelOwnedJob(
  tx: Prisma.TransactionClient,
  job: ClaimedProcessingJob,
  errorCode: CancellationReason | 'PROCESSING_CANCELLED',
): Promise<boolean> {
  const updated = await tx.$executeRaw`
    UPDATE video_processing_jobs
    SET
      status = 'CANCELLED'::video_processing_job_status,
      permanent = false,
      locked_by = NULL,
      lease_until = NULL,
      finished_at = clock_timestamp(),
      last_error_code = ${errorCode},
      updated_at = clock_timestamp()
    WHERE id = CAST(${job.id} AS uuid)
      AND status = 'RUNNING'::video_processing_job_status
      AND locked_by = ${job.lockedBy}
      AND fence = ${job.fence}
      AND lease_until > clock_timestamp()
  `;
  return updated === 1;
}

async function requeueOwnedJob(
  tx: Prisma.TransactionClient,
  job: ClaimedProcessingJob,
  errorCode: string,
  backoffSeconds: number,
): Promise<boolean> {
  assertErrorCode(errorCode);
  assertBackoff(backoffSeconds);
  const updated = await tx.$executeRaw`
    UPDATE video_processing_jobs
    SET
      status = 'PENDING'::video_processing_job_status,
      locked_by = NULL,
      lease_until = NULL,
      run_after = clock_timestamp() + (CAST(${backoffSeconds} AS integer) * INTERVAL '1 second'),
      last_error_code = ${errorCode},
      finished_at = NULL,
      updated_at = clock_timestamp()
    WHERE id = CAST(${job.id} AS uuid)
      AND status = 'RUNNING'::video_processing_job_status
      AND locked_by = ${job.lockedBy}
      AND fence = ${job.fence}
      AND lease_until > clock_timestamp()
  `;
  return updated === 1;
}

async function failOwnedJob(
  tx: Prisma.TransactionClient,
  job: ClaimedProcessingJob,
  errorCode: string,
  permanent: boolean,
): Promise<boolean> {
  assertErrorCode(errorCode);
  const updated = await tx.$executeRaw`
    UPDATE video_processing_jobs
    SET
      status = 'FAILED'::video_processing_job_status,
      permanent = ${permanent},
      locked_by = NULL,
      lease_until = NULL,
      finished_at = clock_timestamp(),
      last_error_code = ${errorCode},
      updated_at = clock_timestamp()
    WHERE id = CAST(${job.id} AS uuid)
      AND status = 'RUNNING'::video_processing_job_status
      AND locked_by = ${job.lockedBy}
      AND fence = ${job.fence}
      AND lease_until > clock_timestamp()
  `;
  return updated === 1;
}

async function cancelExpiredJob(
  tx: Prisma.TransactionClient,
  jobId: string,
  errorCode: CancellationReason,
): Promise<boolean> {
  const updated = await tx.$executeRaw`
    UPDATE video_processing_jobs
    SET
      status = 'CANCELLED'::video_processing_job_status,
      permanent = false,
      locked_by = NULL,
      lease_until = NULL,
      finished_at = clock_timestamp(),
      last_error_code = ${errorCode},
      updated_at = clock_timestamp()
    WHERE id = CAST(${jobId} AS uuid)
      AND status = 'RUNNING'::video_processing_job_status
      AND lease_until <= clock_timestamp()
  `;
  return updated === 1;
}

async function requeueExpiredJob(
  tx: Prisma.TransactionClient,
  jobId: string,
): Promise<boolean> {
  const updated = await tx.$executeRaw`
    UPDATE video_processing_jobs
    SET
      status = 'PENDING'::video_processing_job_status,
      locked_by = NULL,
      lease_until = NULL,
      run_after = clock_timestamp(),
      last_error_code = ${LOST_WORKER_ERROR_CODE},
      finished_at = NULL,
      updated_at = clock_timestamp()
    WHERE id = CAST(${jobId} AS uuid)
      AND status = 'RUNNING'::video_processing_job_status
      AND lease_until <= clock_timestamp()
  `;
  return updated === 1;
}

async function failExpiredJob(
  tx: Prisma.TransactionClient,
  jobId: string,
  permanent: boolean,
): Promise<boolean> {
  const updated = await tx.$executeRaw`
    UPDATE video_processing_jobs
    SET
      status = 'FAILED'::video_processing_job_status,
      permanent = ${permanent},
      locked_by = NULL,
      lease_until = NULL,
      finished_at = clock_timestamp(),
      last_error_code = ${LOST_WORKER_ERROR_CODE},
      updated_at = clock_timestamp()
    WHERE id = CAST(${jobId} AS uuid)
      AND status = 'RUNNING'::video_processing_job_status
      AND lease_until <= clock_timestamp()
  `;
  return updated === 1;
}

async function failVideoIfAllowed(
  tx: Prisma.TransactionClient,
  videoId: string,
  currentStatus: string,
): Promise<void> {
  const next = videoStatusAfterFailure(currentStatus);
  if (next === null) {
    return;
  }
  if (currentStatus !== 'UPLOADING' && currentStatus !== 'PROCESSING') {
    throw new Error('VIDEO_STATUS_UNEXPECTED');
  }
  const updated = await tx.$executeRaw`
    UPDATE videos
    SET
      processing_status = 'FAILED'::video_processing_status,
      updated_at = clock_timestamp()
    WHERE id = CAST(${videoId} AS uuid)
      AND processing_status = CAST(${currentStatus} AS video_processing_status)
  `;
  if (updated !== 1) {
    throw new Error('VIDEO_STATUS_CHANGED');
  }
}

function optionalDate(value: Date | string | null): Date | null {
  if (value === null) {
    return null;
  }
  return dateValue(value);
}

function assertLeaseSeconds(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 86_400) {
    throw new Error('LEASE_SECONDS_INVALID');
  }
}

function assertBackoff(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 86_400) {
    throw new Error('BACKOFF_INVALID');
  }
}

function assertErrorCode(code: string): void {
  if (!isErrorCode(code)) {
    throw new Error('ERROR_CODE_INVALID');
  }
}

@Injectable()
export class ProcessingLeaseService {
  constructor(private readonly database: QueueDatabase) {}

  heartbeat(job: ClaimedProcessingJob, leaseSeconds: number): Promise<HeartbeatResult> {
    return heartbeatJob(this.database, job, leaseSeconds);
  }

  apply(job: ClaimedProcessingJob, outcome: ProcessorOutcome): Promise<ApplyResult> {
    return applyActiveOutcome(this.database, job, outcome);
  }

  recover(jobId: string, videoId: string): Promise<RecoveryResult> {
    return recoverExpiredJob(this.database, jobId, videoId);
  }
}
