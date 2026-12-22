import { Inject, Injectable } from '@nestjs/common';
import { flagValue, numberValue, type ClaimedProcessingJob } from '../queue/processing-queue.types.js';
import { PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { PROCESSING_SCOPE, assertProcessingScope, jobMatchesScope, type ProcessingScope } from '../queue/processing-canary.js';
import { QueueDatabase } from '../queue/queue-database.js';
import { PIPELINE_BUCKET } from './pipeline.config.js';
import { guardLoadedJob, type JobGuard, type LoadedJobRow } from './processing-pipeline.policy.js';

@Injectable()
export class JobValidationService {
  constructor(
    private readonly database: QueueDatabase,
    @Inject(PIPELINE_BUCKET) private readonly bucket: string,
    @Inject(PROCESSING_SCOPE) private readonly scope: ProcessingScope,
  ) {}

  async guard(job: ClaimedProcessingJob): Promise<JobGuard> {
    assertProcessingScope(this.scope, this.bucket === PROD_VIDEO_BUCKET);
    if (!(await jobMatchesScope(this.database, job.id, job.videoId, this.scope))) return { type: 'lost' };
    const rows = await this.database.$queryRaw<RawJobRow[]>`
      SELECT
        job.status::text AS "jobStatus",
        job.locked_by AS "lockedBy",
        job.fence,
        job.attempts,
        (job.lease_until > clock_timestamp()) AS "leaseActive",
        video.processing_status::text AS "videoStatus",
        video.deleted_at AS "deletedAt",
        video.moderation_status::text AS "moderationStatus",
        owner.disabled_at AS "disabledAt",
        source.id::text AS "sourceFileId",
        source.video_id::text AS "sourceVideoId",
        source.kind::text AS "sourceKind",
        source.bucket,
        source.storage_key AS "storageKey",
        source.byte_size AS "byteSize"
      FROM video_processing_jobs AS job
      JOIN videos AS video ON video.id = job.video_id
      JOIN users AS owner ON owner.id = video.owner_id
      JOIN video_files AS source ON source.id = job.source_file_id
      WHERE job.id = CAST(${job.id} AS uuid)
        AND job.video_id = CAST(${job.videoId} AS uuid)
        AND job.source_file_id = CAST(${job.sourceFileId} AS uuid)
    `;
    return guardLoadedJob(rows[0] ? mapRow(rows[0]) : null, {
      jobId: job.id,
      videoId: job.videoId,
      sourceFileId: job.sourceFileId,
      workerId: job.lockedBy,
      fence: job.fence,
      attempts: job.attempts,
      bucket: this.bucket,
    });
  }
}

interface RawJobRow {
  jobStatus: string;
  lockedBy: string | null;
  fence: number | bigint;
  attempts: number | bigint;
  leaseActive: boolean | string | null;
  videoStatus: string;
  deletedAt: Date | string | null;
  moderationStatus: string;
  disabledAt: Date | string | null;
  sourceFileId: string;
  sourceVideoId: string;
  sourceKind: string;
  bucket: string;
  storageKey: string;
  byteSize: bigint | number | string;
}

function mapRow(row: RawJobRow): LoadedJobRow {
  return {
    jobStatus: row.jobStatus,
    lockedBy: row.lockedBy,
    fence: numberValue(row.fence),
    attempts: numberValue(row.attempts),
    leaseActive: flagValue(row.leaseActive),
    videoStatus: row.videoStatus,
    deletedAt: optionalDate(row.deletedAt),
    moderationStatus: row.moderationStatus,
    disabledAt: optionalDate(row.disabledAt),
    sourceFileId: row.sourceFileId,
    sourceVideoId: row.sourceVideoId,
    sourceKind: row.sourceKind,
    bucket: row.bucket,
    storageKey: row.storageKey,
    byteSize: toBigInt(row.byteSize),
  };
}

function optionalDate(value: Date | string | null): Date | null {
  if (value === null) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toBigInt(value: bigint | number | string): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  return BigInt(value);
}
