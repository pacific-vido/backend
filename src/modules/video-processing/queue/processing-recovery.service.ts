import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { PrismaClient } from '../../../generated/prisma/client.js';
import { RECOVERY_BATCH_SIZE } from '../worker.constants.js';
import {
  canarySqlFlags,
  PROCESSING_CANARY_SCOPE,
  PROCESSING_SCOPE_REQUIRED,
  type ProcessingCanaryScope,
} from './processing-canary.js';
import { recoverExpiredJob } from './processing-lease.service.js';
import { QueueDatabase } from './queue-database.js';

interface ExpiredCandidate {
  id: string;
  videoId: string;
}

/**
 * Reads a small batch without locking, then recovers each job in its own
 * transaction. The same id is handled once per batch. A failure moves on
 * so one row cannot spin the process.
 */
export async function recoverExpiredBatch(
  db: PrismaClient,
  limit = RECOVERY_BATCH_SIZE,
  onError: (error: unknown) => void = () => undefined,
  scope: ProcessingCanaryScope | null = null,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('RECOVERY_BATCH_INVALID');
  }
  const candidates = scope === null
    ? await expiredUnscoped(db, limit)
    : await expiredScoped(db, limit, scope);
  const seen = new Set<string>();
  let changed = 0;
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) {
      continue;
    }
    seen.add(candidate.id);
    try {
      const result = await recoverExpiredJob(db, candidate.id, candidate.videoId, scope);
      if (result === 'changed') {
        changed += 1;
      }
    } catch (error: unknown) {
      onError(error);
    }
  }
  return changed;
}

async function expiredUnscoped(db: PrismaClient, limit: number): Promise<ExpiredCandidate[]> {
  return db.$queryRaw<ExpiredCandidate[]>`
    SELECT id, video_id AS "videoId"
    FROM video_processing_jobs
    WHERE status = 'RUNNING'::video_processing_job_status
      AND lease_until <= clock_timestamp()
    ORDER BY lease_until ASC, id ASC
    LIMIT CAST(${limit} AS integer)
  `;
}

async function expiredScoped(
  db: PrismaClient,
  limit: number,
  scope: ProcessingCanaryScope,
): Promise<ExpiredCandidate[]> {
  const flags = canarySqlFlags(scope);
  return db.$queryRaw<ExpiredCandidate[]>`
    SELECT job.id, job.video_id AS "videoId"
    FROM video_processing_jobs AS job
    INNER JOIN videos AS video ON video.id = job.video_id
    WHERE job.status = 'RUNNING'::video_processing_job_status
      AND job.lease_until <= clock_timestamp()
      AND video.owner_id = CAST(${flags.userId} AS uuid)
      AND (CAST(${flags.hasVideo} AS integer) = 0 OR job.video_id = CAST(${flags.videoId} AS uuid))
      AND (CAST(${flags.hasJob} AS integer) = 0 OR job.id = CAST(${flags.jobId} AS uuid))
      AND (CAST(${flags.hasVideo} AS integer) = 1 OR CAST(${flags.hasJob} AS integer) = 1)
    ORDER BY job.lease_until ASC, job.id ASC
    LIMIT CAST(${limit} AS integer)
  `;
}

@Injectable()
export class ProcessingRecoveryService {
  private readonly logger = new Logger(ProcessingRecoveryService.name);

  constructor(
    private readonly database: QueueDatabase,
    @Optional() @Inject(PROCESSING_CANARY_SCOPE) private readonly scope: ProcessingCanaryScope | null = null,
    @Optional() @Inject(PROCESSING_SCOPE_REQUIRED) private readonly scopeRequired = false,
  ) {}

  recoverBatch(): Promise<number> {
    const scope = this.scope ?? null;
    if (this.scopeRequired && scope === null) {
      throw new Error('Refusing processing queue: canary scope is empty');
    }
    return recoverExpiredBatch(this.database, RECOVERY_BATCH_SIZE, (error) => {
      const name = error instanceof Error ? error.name : 'Error';
      this.logger.warn(`Processing recovery skipped a job (${name})`);
    }, scope);
  }
}
