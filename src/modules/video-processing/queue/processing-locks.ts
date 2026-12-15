import type { Prisma } from '../../../generated/prisma/client.js';
import { QUEUE_LOCK_TIMEOUT_MS } from '../worker.constants.js';

const TRANSACTION_TIMEOUT_MS = 15_000;

export const QUEUE_TRANSACTION = {
  maxWait: 5_000,
  timeout: TRANSACTION_TIMEOUT_MS,
} as const;

export async function lockProcessingJobRow(
  tx: Prisma.TransactionClient,
  jobId: string,
): Promise<void> {
  await tx.$queryRaw`
    -- lock:processing-job
    SELECT id
    FROM video_processing_jobs
    WHERE id = CAST(${jobId} AS uuid)
    FOR UPDATE
  `;
}

export async function setQueueLockTimeout(
  tx: Prisma.TransactionClient,
): Promise<void> {
  await tx.$queryRaw`
    SELECT set_config('lock_timeout', ${String(QUEUE_LOCK_TIMEOUT_MS)}, true)
  `;
}
