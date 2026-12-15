import { Injectable, Logger } from '@nestjs/common';
import type { PrismaClient } from '../../../generated/prisma/client.js';
import { RECOVERY_BATCH_SIZE } from '../worker.constants.js';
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
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('RECOVERY_BATCH_INVALID');
  }
  const candidates = await db.$queryRaw<ExpiredCandidate[]>`
    SELECT id, video_id AS "videoId"
    FROM video_processing_jobs
    WHERE status = 'RUNNING'::video_processing_job_status
      AND lease_until <= clock_timestamp()
    ORDER BY lease_until ASC, id ASC
    LIMIT CAST(${limit} AS integer)
  `;
  const seen = new Set<string>();
  let changed = 0;
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) {
      continue;
    }
    seen.add(candidate.id);
    try {
      const result = await recoverExpiredJob(db, candidate.id, candidate.videoId);
      if (result === 'changed') {
        changed += 1;
      }
    } catch (error: unknown) {
      onError(error);
    }
  }
  return changed;
}

@Injectable()
export class ProcessingRecoveryService {
  private readonly logger = new Logger(ProcessingRecoveryService.name);

  constructor(private readonly database: QueueDatabase) {}

  recoverBatch(): Promise<number> {
    return recoverExpiredBatch(this.database, RECOVERY_BATCH_SIZE, (error) => {
      const name = error instanceof Error ? error.name : 'Error';
      this.logger.warn(`Processing recovery skipped a job (${name})`);
    });
  }
}
