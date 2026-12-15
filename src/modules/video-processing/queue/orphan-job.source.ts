import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { ORPHAN_BATCH_LIMIT } from '../worker.constants.js';
import type { OrphanJobRow, OrphanJobStatus } from '../pipeline/orphan-sweep.policy.js';
import { QueueDatabase } from './queue-database.js';

export interface OrphanJobSource {
  list(input: { cutoff: Date; limit: number; afterId: string | null }): Promise<OrphanJobRow[]>;
  reread(id: string): Promise<OrphanJobRow | null>;
  registeredKeys(keys: readonly string[]): Promise<Set<string>>;
}

interface JobQueryRow {
  id: string;
  videoId: string;
  attempts: number | bigint;
  fence: number | bigint;
  status: string;
  leaseActive: boolean | string | null;
  finishedAt: Date | string | null;
  updatedAt: Date | string;
}

/**
 * Plain reads. No row lock and no advisory lock, so the connection is not
 * held across the following R2 calls.
 */
@Injectable()
export class PostgresOrphanJobSource implements OrphanJobSource {
  constructor(private readonly database: QueueDatabase) {}

  async list(input: { cutoff: Date; limit: number; afterId: string | null }): Promise<OrphanJobRow[]> {
    const limit = clampLimit(input.limit);
    const rows =
      input.afterId === null
        ? await this.database.$queryRaw<JobQueryRow[]>`
            SELECT
              id,
              video_id AS "videoId",
              attempts,
              fence,
              status::text AS status,
              (lease_until IS NOT NULL AND lease_until > clock_timestamp()) AS "leaseActive",
              finished_at AS "finishedAt",
              updated_at AS "updatedAt"
            FROM video_processing_jobs
            WHERE status IN (
              'PENDING'::video_processing_job_status,
              'FAILED'::video_processing_job_status,
              'CANCELLED'::video_processing_job_status,
              'SUCCEEDED'::video_processing_job_status
            )
              AND attempts >= 1
              AND attempts = fence
              AND attempts <= 10
              AND (
                (
                  status = 'PENDING'::video_processing_job_status
                  AND updated_at <= ${input.cutoff}
                  AND (lease_until IS NULL OR lease_until <= clock_timestamp())
                )
                OR (
                  status IN (
                    'FAILED'::video_processing_job_status,
                    'CANCELLED'::video_processing_job_status,
                    'SUCCEEDED'::video_processing_job_status
                  )
                  AND finished_at IS NOT NULL
                  AND finished_at <= ${input.cutoff}
                )
              )
            ORDER BY id ASC
            LIMIT ${limit}
          `
        : await this.database.$queryRaw<JobQueryRow[]>`
            SELECT
              id,
              video_id AS "videoId",
              attempts,
              fence,
              status::text AS status,
              (lease_until IS NOT NULL AND lease_until > clock_timestamp()) AS "leaseActive",
              finished_at AS "finishedAt",
              updated_at AS "updatedAt"
            FROM video_processing_jobs
            WHERE status IN (
              'PENDING'::video_processing_job_status,
              'FAILED'::video_processing_job_status,
              'CANCELLED'::video_processing_job_status,
              'SUCCEEDED'::video_processing_job_status
            )
              AND attempts >= 1
              AND attempts = fence
              AND attempts <= 10
              AND id > ${input.afterId}::uuid
              AND (
                (
                  status = 'PENDING'::video_processing_job_status
                  AND updated_at <= ${input.cutoff}
                  AND (lease_until IS NULL OR lease_until <= clock_timestamp())
                )
                OR (
                  status IN (
                    'FAILED'::video_processing_job_status,
                    'CANCELLED'::video_processing_job_status,
                    'SUCCEEDED'::video_processing_job_status
                  )
                  AND finished_at IS NOT NULL
                  AND finished_at <= ${input.cutoff}
                )
              )
            ORDER BY id ASC
            LIMIT ${limit}
          `;
    return rows.map(mapJob);
  }

  async reread(id: string): Promise<OrphanJobRow | null> {
    const rows = await this.database.$queryRaw<JobQueryRow[]>`
      SELECT
        id,
        video_id AS "videoId",
        attempts,
        fence,
        status::text AS status,
        (lease_until IS NOT NULL AND lease_until > clock_timestamp()) AS "leaseActive",
        finished_at AS "finishedAt",
        updated_at AS "updatedAt"
      FROM video_processing_jobs
      WHERE id = ${id}::uuid
    `;
    const row = rows[0];
    return row === undefined ? null : mapJob(row);
  }

  async registeredKeys(keys: readonly string[]): Promise<Set<string>> {
    if (keys.length === 0) {
      return new Set();
    }
    const rows = await this.database.$queryRaw<Array<{ storageKey: string }>>`
      SELECT storage_key AS "storageKey"
      FROM video_files
      WHERE storage_key IN (${Prisma.join(keys)})
    `;
    return new Set(rows.map((row) => row.storageKey));
  }
}

function mapJob(row: JobQueryRow): OrphanJobRow {
  return {
    id: row.id,
    videoId: row.videoId,
    attempts: numberValue(row.attempts),
    fence: numberValue(row.fence),
    status: statusValue(row.status),
    leaseActive: row.leaseActive === true || row.leaseActive === 't' || row.leaseActive === 'true',
    finishedAt: row.finishedAt === null ? null : new Date(row.finishedAt),
    updatedAt: new Date(row.updatedAt),
  };
}

function numberValue(value: number | bigint): number {
  const parsed = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isInteger(parsed)) {
    return -1;
  }
  return parsed;
}

function statusValue(value: string): OrphanJobStatus {
  if (
    value === 'PENDING' ||
    value === 'RUNNING' ||
    value === 'SUCCEEDED' ||
    value === 'FAILED' ||
    value === 'CANCELLED'
  ) {
    return value;
  }
  return 'RUNNING';
}

function clampLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    return 1;
  }
  return Math.min(limit, ORPHAN_BATCH_LIMIT);
}
