import { Inject, Injectable, Optional } from '@nestjs/common';
import type { PrismaClient } from '../../../generated/prisma/client.js';
import {
  canarySqlFlags,
  PROCESSING_CANARY_SCOPE,
  PROCESSING_SCOPE_REQUIRED,
  type ProcessingCanaryScope,
} from './processing-canary.js';
import {
  dateValue,
  flagValue,
  numberValue,
  type ClaimedProcessingJob,
} from './processing-queue.types.js';
import { assertWorkerId } from './worker-identity.js';
import { QueueDatabase } from './queue-database.js';

interface ClaimRow {
  id: string;
  videoId: string;
  sourceFileId: string;
  attempts: number | bigint;
  maxAttempts: number | bigint;
  fence: number | bigint;
  lockedBy: string;
  leaseUntil: Date | string;
  permanent: boolean | string | null;
  lastErrorCode: string | null;
}

/**
 * One statement locks a due PENDING job with SKIP LOCKED and marks it
 * RUNNING. This transaction does not lock a user, room, or video.
 */
export async function claimNextJob(
  db: PrismaClient,
  workerId: string,
  leaseSeconds: number,
  scope: ProcessingCanaryScope | null = null,
): Promise<ClaimedProcessingJob | null> {
  assertWorkerId(workerId);
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 86_400) {
    throw new Error('LEASE_SECONDS_INVALID');
  }
  const rows = scope === null
    ? await claimUnscoped(db, workerId, leaseSeconds)
    : await claimScoped(db, workerId, leaseSeconds, scope);
  return mapClaim(rows[0], workerId);
}

async function claimUnscoped(
  db: PrismaClient,
  workerId: string,
  leaseSeconds: number,
): Promise<ClaimRow[]> {
  return db.$queryRaw<ClaimRow[]>`
    WITH candidate AS (
      SELECT id
      FROM video_processing_jobs
      WHERE status = 'PENDING'::video_processing_job_status
        AND run_after <= clock_timestamp()
        AND attempts < max_attempts
        AND permanent = false
      ORDER BY run_after ASC, id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE video_processing_jobs AS job
    SET
      status = 'RUNNING'::video_processing_job_status,
      locked_by = ${workerId},
      lease_until = clock_timestamp() + (CAST(${leaseSeconds} AS integer) * INTERVAL '1 second'),
      attempts = job.attempts + 1,
      fence = job.fence + 1,
      updated_at = clock_timestamp()
    FROM candidate
    WHERE job.id = candidate.id
      AND job.status = 'PENDING'::video_processing_job_status
    RETURNING
      job.id,
      job.video_id AS "videoId",
      job.source_file_id AS "sourceFileId",
      job.attempts,
      job.max_attempts AS "maxAttempts",
      job.fence,
      job.locked_by AS "lockedBy",
      job.lease_until AS "leaseUntil",
      job.permanent,
      job.last_error_code AS "lastErrorCode"
  `;
}

/**
 * The owner, video and job filters are in the candidate SELECT, before the
 * UPDATE that increments attempts and fence. An empty pair matches nothing.
 * FOR UPDATE OF job does not lock the video row.
 */
async function claimScoped(
  db: PrismaClient,
  workerId: string,
  leaseSeconds: number,
  scope: ProcessingCanaryScope,
): Promise<ClaimRow[]> {
  const flags = canarySqlFlags(scope);
  return db.$queryRaw<ClaimRow[]>`
    WITH candidate AS (
      SELECT job.id
      FROM video_processing_jobs AS job
      INNER JOIN videos AS video ON video.id = job.video_id
      WHERE job.status = 'PENDING'::video_processing_job_status
        AND job.run_after <= clock_timestamp()
        AND job.attempts < job.max_attempts
        AND job.permanent = false
        AND video.owner_id = CAST(${flags.userId} AS uuid)
        AND (CAST(${flags.hasVideo} AS integer) = 0 OR job.video_id = CAST(${flags.videoId} AS uuid))
        AND (CAST(${flags.hasJob} AS integer) = 0 OR job.id = CAST(${flags.jobId} AS uuid))
        AND (CAST(${flags.hasVideo} AS integer) = 1 OR CAST(${flags.hasJob} AS integer) = 1)
      ORDER BY job.run_after ASC, job.id ASC
      FOR UPDATE OF job SKIP LOCKED
      LIMIT 1
    )
    UPDATE video_processing_jobs AS job
    SET
      status = 'RUNNING'::video_processing_job_status,
      locked_by = ${workerId},
      lease_until = clock_timestamp() + (CAST(${leaseSeconds} AS integer) * INTERVAL '1 second'),
      attempts = job.attempts + 1,
      fence = job.fence + 1,
      updated_at = clock_timestamp()
    FROM candidate
    WHERE job.id = candidate.id
      AND job.status = 'PENDING'::video_processing_job_status
    RETURNING
      job.id,
      job.video_id AS "videoId",
      job.source_file_id AS "sourceFileId",
      job.attempts,
      job.max_attempts AS "maxAttempts",
      job.fence,
      job.locked_by AS "lockedBy",
      job.lease_until AS "leaseUntil",
      job.permanent,
      job.last_error_code AS "lastErrorCode"
  `;
}

function mapClaim(row: ClaimRow | undefined, workerId: string): ClaimedProcessingJob | null {
  if (!row) {
    return null;
  }
  if (flagValue(row.permanent) || row.lockedBy !== workerId) {
    throw new Error('CLAIM_ROW_INVALID');
  }
  return {
    id: row.id,
    videoId: row.videoId,
    sourceFileId: row.sourceFileId,
    attempts: numberValue(row.attempts),
    maxAttempts: numberValue(row.maxAttempts),
    fence: numberValue(row.fence),
    lockedBy: row.lockedBy,
    leaseUntil: dateValue(row.leaseUntil),
    permanent: false,
    lastErrorCode: row.lastErrorCode,
  };
}

@Injectable()
export class ProcessingClaimService {
  constructor(
    private readonly database: QueueDatabase,
    @Optional() @Inject(PROCESSING_CANARY_SCOPE) private readonly scope: ProcessingCanaryScope | null = null,
    @Optional() @Inject(PROCESSING_SCOPE_REQUIRED) private readonly scopeRequired = false,
  ) {}

  claim(workerId: string, leaseSeconds: number): Promise<ClaimedProcessingJob | null> {
    const scope = this.scope ?? null;
    if (this.scopeRequired && scope === null) {
      throw new Error('Refusing processing queue: canary scope is empty');
    }
    return claimNextJob(this.database, workerId, leaseSeconds, scope);
  }
}
