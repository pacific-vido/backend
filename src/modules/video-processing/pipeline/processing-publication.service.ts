import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { lockUserRow } from '../../../database/locks/user-lock.js';
import { lockVideoRow } from '../../../database/locks/video-lock.js';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../../storage/storage-key.factory.js';
import { cancellationReason } from '../queue/processing-retry.policy.js';
import {
  QUEUE_TRANSACTION,
  lockProcessingJobRow,
  setQueueLockTimeout,
} from '../queue/processing-locks.js';
import {
  dateValue,
  flagValue,
  numberValue,
  type ClaimedProcessingJob,
} from '../queue/processing-queue.types.js';
import { PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { PROCESSING_SCOPE, ISOLATED_PROCESSING_SCOPE, assertProcessingScope, jobMatchesScope, type ProcessingScope } from '../queue/processing-canary.js';
import { QueueDatabase } from '../queue/queue-database.js';
import { runAfterDerivativeInsert } from './pipeline-hooks.js';
import type { DerivativeRecord } from './processing-pipeline.types.js';

export type PublicationResult =
  | { type: 'published' }
  | { type: 'cancelled' }
  | { type: 'lost' }
  | { type: 'unchanged' }
  | { type: 'uncertain' };

interface PublishInput {
  job: ClaimedProcessingJob;
  rendition: DerivativeRecord;
  thumbnail: DerivativeRecord;
  poster: DerivativeRecord;
}

type Transaction = Parameters<typeof lockUserRow>[0];

class PublicationAbort extends Error {
  constructor() {
    super('PUBLICATION_LOST');
    this.name = 'PublicationAbort';
  }
}

@Injectable()
export class ProcessingPublicationService {
  constructor(
    private readonly database: QueueDatabase,
    @Inject(PROCESSING_SCOPE) private readonly scope: ProcessingScope,
  ) {}

  publish(input: PublishInput): Promise<PublicationResult> {
    assertProcessingScope(this.scope);
    return publishProcessingResult(this.database, input, this.scope);
  }
}

export async function publishProcessingResult(
  db: QueueDatabase,
  input: PublishInput,
  scope: ProcessingScope = ISOLATED_PROCESSING_SCOPE,
): Promise<PublicationResult> {
  assertProcessingScope(scope, input.rendition.bucket === PROD_VIDEO_BUCKET || input.thumbnail.bucket === PROD_VIDEO_BUCKET || input.poster.bucket === PROD_VIDEO_BUCKET);
  if (!(await jobMatchesScope(db, input.job.id, input.job.videoId, scope))) return { type: 'lost' };
  const ownerId = await lookupOwner(db, input.job.videoId);
  if (ownerId === null) {
    return { type: 'lost' };
  }
  try {
    return await db.$transaction(async (tx) => {
      await setQueueLockTimeout(tx);
      await lockUserRow(tx, ownerId);
      await lockVideoRow(tx, input.job.videoId);
      await lockProcessingJobRow(tx, input.job.id);
      if (!(await jobMatchesScope(tx, input.job.id, input.job.videoId, scope))) return { type: 'lost' };
      const row = await readOwned(tx, input.job, ownerId);
      if (row === null) {
        return { type: 'lost' };
      }
      const reason = cancellationReason(row);
      if (reason !== null) {
        const cancelled = await cancelJob(tx, input.job, reason);
        return cancelled ? { type: 'cancelled' } : { type: 'lost' };
      }
      if (!row.owned || row.videoStatus !== 'PROCESSING') {
        return { type: 'lost' };
      }
      if (!keysMatch(input)) {
        throw new PublicationAbort();
      }
      const existing = await tx.$queryRaw<Array<{ kind: string }>>`
        SELECT kind::text AS kind
        FROM video_files
        WHERE video_id = CAST(${input.job.videoId} AS uuid)
          AND kind IN (
            'RENDITION'::video_file_kind,
            'THUMBNAIL'::video_file_kind,
            'POSTER'::video_file_kind
          )
      `;
      if (existing.length > 0) {
        throw new PublicationAbort();
      }
      await insertFile(tx, input.job.videoId, 'RENDITION', input.rendition);
      await insertFile(tx, input.job.videoId, 'THUMBNAIL', input.thumbnail);
      await insertFile(tx, input.job.videoId, 'POSTER', input.poster);
      await runAfterDerivativeInsert();
      const jobUpdated = await tx.$executeRaw`
        UPDATE video_processing_jobs
        SET
          status = 'SUCCEEDED'::video_processing_job_status,
          locked_by = NULL,
          lease_until = NULL,
          finished_at = clock_timestamp(),
          last_error_code = NULL,
          updated_at = clock_timestamp()
        WHERE id = CAST(${input.job.id} AS uuid)
          AND status = 'RUNNING'::video_processing_job_status
          AND locked_by = ${input.job.lockedBy}
          AND fence = ${input.job.fence}
          AND lease_until > clock_timestamp()
      `;
      if (jobUpdated !== 1) {
        throw new PublicationAbort();
      }
      const videoUpdated = await tx.$executeRaw`
        UPDATE videos
        SET
          processing_status = 'READY'::video_processing_status,
          updated_at = clock_timestamp()
        WHERE id = CAST(${input.job.videoId} AS uuid)
          AND processing_status = 'PROCESSING'::video_processing_status
          AND deleted_at IS NULL
          AND moderation_status <> 'PLAYBACK_BLOCKED'::video_moderation_status
      `;
      if (videoUpdated !== 1) {
        throw new PublicationAbort();
      }
      return { type: 'published' as const };
    }, QUEUE_TRANSACTION);
  } catch (error: unknown) {
    if (error instanceof PublicationAbort) {
      return { type: 'lost' };
    }
    return observePublication(db, input);
  }
}

async function observePublication(
  db: QueueDatabase,
  input: PublishInput,
): Promise<PublicationResult> {
  try {
    const jobs = await db.$queryRaw<Array<{ status: string }>>`
      SELECT status::text AS status
      FROM video_processing_jobs
      WHERE id = CAST(${input.job.id} AS uuid)
    `;
    const files = await db.$queryRaw<Array<{ storageKey: string }>>`
      SELECT storage_key AS "storageKey"
      FROM video_files
      WHERE video_id = CAST(${input.job.videoId} AS uuid)
        AND storage_key IN (${input.rendition.storageKey}, ${input.thumbnail.storageKey}, ${input.poster.storageKey})
    `;
    const keys = new Set(files.map((file) => file.storageKey));
    const matched =
      keys.has(input.rendition.storageKey) &&
      keys.has(input.thumbnail.storageKey) &&
      keys.has(input.poster.storageKey);
    if (jobs[0]?.status === 'SUCCEEDED' && matched) {
      return { type: 'published' };
    }
    if (jobs[0]?.status === 'RUNNING' && files.length === 0) {
      return { type: 'unchanged' };
    }
    return { type: 'uncertain' };
  } catch {
    return { type: 'uncertain' };
  }
}

async function lookupOwner(db: QueueDatabase, videoId: string): Promise<string | null> {
  const rows = await db.$queryRaw<Array<{ ownerId: string }>>`
    SELECT owner_id AS "ownerId"
    FROM videos
    WHERE id = CAST(${videoId} AS uuid)
  `;
  return rows[0]?.ownerId ?? null;
}

async function readOwned(
  tx: Transaction,
  job: ClaimedProcessingJob,
  ownerId: string,
): Promise<{
  owned: boolean;
  videoStatus: string;
  deletedAt: Date | null;
  moderationStatus: string;
  disabledAt: Date | null;
} | null> {
  const rows = await tx.$queryRaw<
    Array<{
      jobStatus: string;
      lockedBy: string | null;
      fence: number | bigint;
      attempts: number | bigint;
      leaseActive: boolean | string | null;
      videoStatus: string;
      deletedAt: Date | string | null;
      moderationStatus: string;
      disabledAt: Date | string | null;
    }>
  >`
    SELECT
      job.status::text AS "jobStatus",
      job.locked_by AS "lockedBy",
      job.fence,
      job.attempts,
      (job.lease_until > clock_timestamp()) AS "leaseActive",
      video.processing_status::text AS "videoStatus",
      video.deleted_at AS "deletedAt",
      video.moderation_status::text AS "moderationStatus",
      owner.disabled_at AS "disabledAt"
    FROM video_processing_jobs AS job
    JOIN videos AS video ON video.id = job.video_id
    JOIN users AS owner ON owner.id = video.owner_id
    WHERE job.id = CAST(${job.id} AS uuid)
      AND job.video_id = CAST(${job.videoId} AS uuid)
      AND video.owner_id = CAST(${ownerId} AS uuid)
  `;
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    owned:
      row.jobStatus === 'RUNNING' &&
      row.lockedBy === job.lockedBy &&
      numberValue(row.fence) === job.fence &&
      numberValue(row.attempts) === job.attempts &&
      flagValue(row.leaseActive),
    videoStatus: row.videoStatus,
    deletedAt: row.deletedAt === null ? null : dateValue(row.deletedAt),
    moderationStatus: row.moderationStatus,
    disabledAt: row.disabledAt === null ? null : dateValue(row.disabledAt),
  };
}

async function cancelJob(
  tx: Transaction,
  job: ClaimedProcessingJob,
  errorCode: string,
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

function keysMatch(input: PublishInput): boolean {
  const attempt = input.job.attempts;
  return (
    input.rendition.storageKey === renditionStorageKey(input.job.videoId, input.job.id, attempt) &&
    input.thumbnail.storageKey === thumbnailStorageKey(input.job.videoId, input.job.id, attempt) &&
    input.poster.storageKey === posterStorageKey(input.job.videoId, input.job.id, attempt) &&
    input.rendition.bucket === input.thumbnail.bucket &&
    input.rendition.bucket === input.poster.bucket &&
    input.rendition.mimeType === 'video/mp4' &&
    input.thumbnail.mimeType === 'image/webp' &&
    input.poster.mimeType === 'image/webp' &&
    input.thumbnail.codec === null &&
    input.poster.codec === null &&
    input.thumbnail.durationMs === null &&
    input.poster.durationMs === null &&
    input.rendition.codec === 'h264' &&
    input.rendition.durationMs !== null &&
    input.rendition.durationMs >= 0 &&
    input.rendition.byteSize > 0n &&
    input.thumbnail.byteSize > 0n &&
    input.poster.byteSize > 0n
  );
}

async function insertFile(
  tx: Transaction,
  videoId: string,
  kind: 'RENDITION' | 'THUMBNAIL' | 'POSTER',
  file: DerivativeRecord,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO video_files (
      id,
      video_id,
      kind,
      bucket,
      storage_key,
      byte_size,
      mime_type,
      width_px,
      height_px,
      codec,
      duration_ms
    ) VALUES (
      CAST(${randomUUID()} AS uuid),
      CAST(${videoId} AS uuid),
      ${kind}::video_file_kind,
      ${file.bucket},
      ${file.storageKey},
      CAST(${file.byteSize.toString()} AS bigint),
      ${file.mimeType},
      ${file.widthPx},
      ${file.heightPx},
      ${file.codec},
      ${file.durationMs}
    )
  `;
}
