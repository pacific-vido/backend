import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { StorageService } from '../src/modules/storage/storage.service.js';
import type { HeadObjectResult, PutObjectInput } from '../src/modules/storage/storage.types.js';
import { StorageError, StorageErrorCode } from '../src/modules/storage/storage.errors.js';
import type { MediaInspection } from '../src/modules/video-processing/ffmpeg/media-probe.js';
import type { TemporaryStorage } from '../src/modules/video-processing/temporary-storage/temporary-storage.js';
import { QueueDatabase } from '../src/modules/video-processing/queue/queue-database.js';
import { VideoProcessor } from '../src/modules/video-processing/pipeline/video-processor.service.js';
import { JobValidationService } from '../src/modules/video-processing/pipeline/job-validation.service.js';
import { ProcessingPublicationService } from '../src/modules/video-processing/pipeline/processing-publication.service.js';
import { AttemptCleanupService } from '../src/modules/video-processing/pipeline/attempt-cleanup.service.js';
import type { OriginalDownloadService } from '../src/modules/video-processing/pipeline/original-download.service.js';
import type { MediaValidationService } from '../src/modules/video-processing/pipeline/media-validation.service.js';
import type { VideoTranscoderService } from '../src/modules/video-processing/pipeline/video-transcoder.service.js';
import type { VideoImagesService } from '../src/modules/video-processing/pipeline/video-images.service.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PrismaClient,
  VideoFileKind,
  VideoModerationStatus,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
} from '../src/generated/prisma/client.js';
import { lockUserRow } from '../src/database/locks/user-lock.js';
import { DEV_VIDEO_BUCKET } from '../src/modules/storage/storage.constants.js';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../src/modules/storage/storage-key.factory.js';
import { claimNextJob } from '../src/modules/video-processing/queue/processing-claim.service.js';
import { applyActiveOutcome } from '../src/modules/video-processing/queue/processing-lease.service.js';
import { createWorkerId } from '../src/modules/video-processing/queue/worker-identity.js';
import type { ClaimedProcessingJob } from '../src/modules/video-processing/queue/processing-queue.types.js';
import { setAfterDerivativeInsertHook } from '../src/modules/video-processing/pipeline/pipeline-hooks.js';
import { publishProcessingResult } from '../src/modules/video-processing/pipeline/processing-publication.service.js';
import type { DerivativeRecord } from '../src/modules/video-processing/pipeline/processing-pipeline.types.js';
import {
  applyIntegrationSchema,
  createIntegrationPrisma,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@processing-pipeline.pacificvido.test';

describe.skipIf(ready === undefined)('PostgreSQL processing publication', () => {
  const url = ready?.url ?? '';
  let left: PrismaClient;
  let right: PrismaClient;

  beforeAll(async () => {
    applyIntegrationSchema(url);
    left = connect(url);
    right = connect(url);
    await left.$connect();
    await right.$connect();
  });

  afterEach(async () => {
    setAfterDerivativeInsertHook(undefined);
    await cleanup(left);
  });

  afterAll(async () => {
    setAfterDerivativeInsertHook(undefined);
    await left.$disconnect();
    await right.$disconnect();
  });

  it('publishes three derivatives, keeps the original, and marks the job and video', async () => {
    const created = await createProcessingVideo(left);
    const claimed = await claimOwned(left, created);
    const result = await publishProcessingResult(left, pack(created, claimed));
    expect(result).toEqual({ type: 'published' });
    const files = await left.videoFile.findMany({
      where: { videoId: created.videoId },
      orderBy: { kind: 'asc' },
    });
    expect(files.map((file) => file.kind).sort()).toEqual([
      VideoFileKind.ORIGINAL,
      VideoFileKind.POSTER,
      VideoFileKind.RENDITION,
      VideoFileKind.THUMBNAIL,
    ]);
    const original = files.find((file) => file.kind === VideoFileKind.ORIGINAL);
    expect(original?.byteSize).toBe(created.byteSize);
    expect(files.filter((file) => file.kind === VideoFileKind.THUMBNAIL)).toHaveLength(1);
    expect(files.filter((file) => file.kind === VideoFileKind.POSTER)).toHaveLength(1);
    const job = await left.videoProcessingJob.findUniqueOrThrow({ where: { id: claimed.id } });
    expect(job.status).toBe(VideoProcessingJobStatus.SUCCEEDED);
    expect(job.lockedBy).toBeNull();
    expect(job.leaseUntil).toBeNull();
    expect(job.finishedAt).not.toBeNull();
    const video = await left.video.findUniqueOrThrow({ where: { id: created.videoId } });
    expect(video.processingStatus).toBe(VideoProcessingStatus.READY);
    const again = await publishProcessingResult(left, pack(created, claimed));
    expect(again.type).toBe('lost');
    expect(await left.videoFile.count({ where: { videoId: created.videoId } })).toBe(4);
  });

  it.each(['mime', 'size', 'identity', 'etag', 'valid'] as const)(
    'checks publication after derivative confirmation: %s',
    async (fault) => {
      const created = await createProcessingVideo(left);
      const claimed = await claimOwned(left, created);
      const database = new QueueDatabase(url);
      const root = await mkdtemp(path.join(tmpdir(), 'pv-processor-'));
      try {
        const { processor, publish, posterKey, puts, heads } = await makeProcessor(
          database, claimed, root, fault,
        );
        const result = await processor.process(claimed, new AbortController().signal);
        expect(puts).toHaveBeenCalledTimes(3);
        expect(heads.filter((key) => key === posterKey)).toHaveLength(2);
        const video = await left.video.findUniqueOrThrow({ where: { id: created.videoId } });
        const job = await left.videoProcessingJob.findUniqueOrThrow({ where: { id: claimed.id } });
        const derivatives = await left.videoFile.findMany({
          where: { videoId: created.videoId, kind: { not: VideoFileKind.ORIGINAL } },
        });
        if (fault === 'valid') {
          expect(result).toEqual({ kind: 'PUBLISHED' });
          expect(publish).toHaveBeenCalledTimes(1);
          expect(video.processingStatus).toBe(VideoProcessingStatus.READY);
          expect(job.status).toBe(VideoProcessingJobStatus.SUCCEEDED);
          expect(derivatives.map((file) => file.kind).sort()).toEqual([
            VideoFileKind.POSTER, VideoFileKind.RENDITION, VideoFileKind.THUMBNAIL,
          ]);
        } else {
          expect(result).toEqual({ kind: 'UNCERTAIN' });
          expect(publish).not.toHaveBeenCalled();
          expect(video.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
          expect(job.status).toBe(VideoProcessingJobStatus.RUNNING);
          expect(derivatives).toHaveLength(0);
        }
        expect(await left.videoFile.count({
          where: { id: created.fileId, kind: VideoFileKind.ORIGINAL },
        })).toBe(1);
      } finally {
        await database.$disconnect();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('rolls back derivative rows when the transaction fails before commit', async () => {
    const created = await createProcessingVideo(left);
    const claimed = await claimOwned(left, created);
    setAfterDerivativeInsertHook(async () => {
      throw new Error('forced rollback');
    });
    const result = await publishProcessingResult(left, pack(created, claimed));
    expect(result.type === 'unchanged' || result.type === 'uncertain').toBe(true);
    const job = await left.videoProcessingJob.findUniqueOrThrow({ where: { id: claimed.id } });
    const video = await left.video.findUniqueOrThrow({ where: { id: created.videoId } });
    expect(job.status).toBe(VideoProcessingJobStatus.RUNNING);
    expect(video.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
    expect(await left.videoFile.count({ where: { videoId: created.videoId, kind: { not: VideoFileKind.ORIGINAL } } })).toBe(0);
    expect((await left.videoFile.findFirstOrThrow({ where: { id: created.fileId } })).byteSize).toBe(created.byteSize);
  });

  it('refuses a stale fence, an expired lease, and a second worker', async () => {
    const created = await createProcessingVideo(left);
    const claimed = await claimOwned(left, created);
    const stale = { ...claimed, fence: claimed.fence - 1 };
    expect((await publishProcessingResult(left, pack(created, stale))).type).toBe('lost');
    await expireLease(left, claimed.id);
    expect((await publishProcessingResult(left, pack(created, claimed))).type).toBe('lost');
    const video = await left.video.findUniqueOrThrow({ where: { id: created.videoId } });
    expect(video.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
    expect(await left.videoFile.count({ where: { videoId: created.videoId } })).toBe(1);
  });

  it('cancels publication when the video is deleted, blocked, or the owner is disabled', async () => {
    const deleted = await createProcessingVideo(left);
    const deletedJob = await claimOwned(left, deleted);
    await left.video.update({
      where: { id: deleted.videoId },
      data: { deletedAt: new Date() },
    });
    expect((await publishProcessingResult(left, pack(deleted, deletedJob))).type).toBe('cancelled');
    expect((await left.video.findUniqueOrThrow({ where: { id: deleted.videoId } })).processingStatus).toBe(
      VideoProcessingStatus.PROCESSING,
    );

    const blocked = await createProcessingVideo(left);
    const blockedJob = await claimOwned(left, blocked);
    await left.video.update({
      where: { id: blocked.videoId },
      data: { moderationStatus: VideoModerationStatus.PLAYBACK_BLOCKED },
    });
    expect((await publishProcessingResult(left, pack(blocked, blockedJob))).type).toBe('cancelled');

    const disabled = await createProcessingVideo(left);
    const disabledJob = await claimOwned(left, disabled);
    await left.user.update({
      where: { id: disabled.ownerId },
      data: { disabledAt: new Date() },
    });
    expect((await publishProcessingResult(left, pack(disabled, disabledJob))).type).toBe('cancelled');
    expect((await left.videoProcessingJob.findUniqueOrThrow({ where: { id: disabledJob.id } })).status).toBe(
      VideoProcessingJobStatus.CANCELLED,
    );
  });

  it('lets a temporary error retry and a permanent media error fail without removing the original', async () => {
    const retried = await createProcessingVideo(left);
    const retryJob = await claimOwned(left, retried);
    expect(
      await applyActiveOutcome(left, retryJob, { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' }),
    ).toBe('applied');
    const pending = await left.videoProcessingJob.findUniqueOrThrow({ where: { id: retryJob.id } });
    expect(pending.status).toBe(VideoProcessingJobStatus.PENDING);
    expect(pending.attempts).toBe(1);
    expect((await left.video.findUniqueOrThrow({ where: { id: retried.videoId } })).processingStatus).toBe(
      VideoProcessingStatus.PROCESSING,
    );

    const failed = await createProcessingVideo(left);
    const failedJob = await claimOwned(left, failed);
    expect(
      await applyActiveOutcome(left, failedJob, {
        kind: 'PERMANENT_FAILURE',
        errorCode: 'MEDIA_UNREADABLE',
      }),
    ).toBe('applied');
    const job = await left.videoProcessingJob.findUniqueOrThrow({ where: { id: failedJob.id } });
    expect(job.status).toBe(VideoProcessingJobStatus.FAILED);
    expect(job.permanent).toBe(true);
    expect((await left.video.findUniqueOrThrow({ where: { id: failed.videoId } })).processingStatus).toBe(
      VideoProcessingStatus.FAILED,
    );
    expect((await left.videoFile.findFirstOrThrow({ where: { id: failed.fileId } })).byteSize).toBe(failed.byteSize);
  });

  it('blocks on the owner lock and then rejects the old fence', async () => {
    const created = await createProcessingVideo(left);
    const claimed = await claimOwned(left, created);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = false;
    const blocker = right.$transaction(async (tx) => {
      await lockUserRow(tx, created.ownerId);
      locked = true;
      await held;
      await tx.$executeRaw`
        UPDATE video_processing_jobs
        SET fence = fence + 1
        WHERE id = CAST(${claimed.id} AS uuid)
      `;
    });
    const started = Date.now();
    while (!locked && Date.now() - started < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const publishing = publishProcessingResult(left, pack(created, claimed));
    release();
    const [result] = await Promise.all([publishing, blocker]);
    expect(result.type).toBe('lost');
    expect((await left.video.findUniqueOrThrow({ where: { id: created.videoId } })).processingStatus).toBe(
      VideoProcessingStatus.PROCESSING,
    );
  }, 20_000);

  it('keeps the processing-files trigger', async () => {
    const triggers = await left.$queryRaw<Array<{ tgname: string }>>`
      SELECT tgname
      FROM pg_trigger
      WHERE tgname = 'videos_processing_files_trg'
        AND NOT tgisinternal
    `;
    expect(triggers).toHaveLength(1);
    const created = await createProcessingVideo(left);
    await expect(
      left.video.update({
        where: { id: created.videoId },
        data: { processingStatus: VideoProcessingStatus.READY },
      }),
    ).rejects.toThrow();
    const claimed = await claimOwned(left, created);
    expect((await publishProcessingResult(left, pack(created, claimed))).type).toBe('published');
    await expect(
      left.video.update({
        where: { id: created.videoId },
        data: { processingStatus: VideoProcessingStatus.PROCESSING },
      }),
    ).rejects.toThrow();
  });
});

function connect(url: string): PrismaClient {
  return createIntegrationPrisma(url);
}

interface Fixture {
  ownerId: string;
  videoId: string;
  fileId: string;
  byteSize: bigint;
}

async function createProcessingVideo(db: PrismaClient): Promise<Fixture> {
  const owner = await db.user.create({
    data: {
      email: `${randomUUID()}${EMAIL_SUFFIX}`,
      displayName: 'Pipeline User',
      passwordHash: 'integration-password-hash',
      emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
    },
    select: { id: true },
  });
  const video = await db.video.create({
    data: { ownerId: owner.id, title: 'Pipeline video', description: '' },
    select: { id: true },
  });
  const file = await db.videoFile.create({
    data: {
      videoId: video.id,
      kind: VideoFileKind.ORIGINAL,
      bucket: DEV_VIDEO_BUCKET,
      storageKey: `videos/${video.id}/original/${randomUUID()}`,
      byteSize: 4096n,
      mimeType: 'video/mp4',
      widthPx: 320,
      heightPx: 180,
      durationMs: 1000,
    },
    select: { id: true, byteSize: true },
  });
  await db.video.update({
    where: { id: video.id },
    data: { processingStatus: VideoProcessingStatus.PROCESSING },
  });
  return { ownerId: owner.id, videoId: video.id, fileId: file.id, byteSize: file.byteSize };
}

async function claimOwned(db: PrismaClient, created: Fixture): Promise<ClaimedProcessingJob> {
  await db.videoProcessingJob.create({
    data: {
      videoId: created.videoId,
      sourceFileId: created.fileId,
      status: VideoProcessingJobStatus.PENDING,
      attempts: 0,
      maxAttempts: 3,
    },
  });
  const claimed = await claimNextJob(db, createWorkerId(), 60);
  if (claimed === null || claimed.videoId !== created.videoId) {
    throw new Error('expected to claim the fixture job');
  }
  return claimed;
}

function pack(created: Fixture, job: ClaimedProcessingJob): {
  job: ClaimedProcessingJob;
  rendition: DerivativeRecord;
  thumbnail: DerivativeRecord;
  poster: DerivativeRecord;
} {
  const identity = { jobId: job.id, attempt: job.attempts, fence: job.fence };
  return {
    job,
    rendition: file(created.videoId, renditionStorageKey(created.videoId, job.id, job.attempts), 'video/mp4', 'h264', 1000, 320, 180, identity),
    thumbnail: file(created.videoId, thumbnailStorageKey(created.videoId, job.id, job.attempts), 'image/webp', null, null, 320, 180, identity),
    poster: file(created.videoId, posterStorageKey(created.videoId, job.id, job.attempts), 'image/webp', null, null, 640, 360, identity),
  };
}

function file(
  videoId: string,
  storageKey: string,
  mimeType: string,
  codec: string | null,
  durationMs: number | null,
  width: number,
  height: number,
  identity: DerivativeRecord['identity'],
): DerivativeRecord {
  return {
    bucket: DEV_VIDEO_BUCKET,
    storageKey,
    byteSize: 128n,
    mimeType,
    widthPx: width,
    heightPx: height,
    codec,
    durationMs,
    identity,
  };
}

async function expireLease(db: PrismaClient, jobId: string): Promise<void> {
  const updated = await db.$executeRaw`
    UPDATE video_processing_jobs
    SET
      created_at = clock_timestamp() - INTERVAL '2 minutes',
      lease_until = clock_timestamp() - INTERVAL '1 second',
      updated_at = clock_timestamp()
    WHERE id = CAST(${jobId} AS uuid)
      AND status = 'RUNNING'::video_processing_job_status
  `;
  expect(updated).toBe(1);
}

async function cleanup(db: PrismaClient): Promise<void> {
  const users = await db.user.findMany({
    where: { email: { endsWith: EMAIL_SUFFIX } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);
  if (ids.length === 0) {
    return;
  }
  await db.videoProcessingJob.deleteMany({ where: { video: { ownerId: { in: ids } } } });
  await db.videoFile.deleteMany({ where: { video: { ownerId: { in: ids } } } });
  await db.video.deleteMany({ where: { ownerId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
}

// Keep the actual job guard, upload confirmation, and atomic DB publication.
// Only external I/O and media generation are synthetic.
async function makeProcessor(
  database: QueueDatabase,
  job: ClaimedProcessingJob,
  root: string,
  fault: 'mime' | 'size' | 'identity' | 'etag' | 'valid',
) {
  const directory = path.join(root, job.id, 'attempt');
  await mkdir(directory, { recursive: true });
  const paths = {
    directory,
    input: path.join(directory, 'original.input'),
    rendition: path.join(directory, 'rendition.mp4'),
    thumbnail: path.join(directory, 'thumbnail.webp'),
    poster: path.join(directory, 'poster.webp'),
  };
  const media: MediaInspection = {
    byteSize: 4096, durationSeconds: 1, formatName: 'mp4', videoCodec: 'h264',
    videoStreamIndex: 0, codedWidth: 320, codedHeight: 180,
    displayWidth: 320, displayHeight: 180, rotationDegrees: 0, frameRate: 30,
    pixelFormat: 'yuv420p', hasAudio: false, audioCodec: null,
    audioStreamIndex: null, videoStreams: 1, audioStreams: 0, otherStreams: 0,
  };
  const posterKey = posterStorageKey(job.videoId, job.id, job.attempts);
  const objects = new Map<string, HeadObjectResult>();
  const heads: string[] = [];
  const puts = vi.fn(async (input: PutObjectInput) => {
    if (!Buffer.isBuffer(input.body)) {
      // Drain the actual stream before the synthetic upload completes.
      for await (const _chunk of input.body) { /* discard fixture bytes */ }
    }
    const poster = input.storageKey === posterKey;
    objects.set(input.storageKey, {
      exists: true,
      byteSize: input.contentLength + (poster && fault === 'size' ? 1 : 0),
      mimeType: poster && fault === 'mime' ? 'text/plain' : input.mimeType,
      etag: poster && fault === 'etag' ? '"different"' : '"synthetic"',
      lastModified: null,
      sessionId: null,
      derivative: poster && fault === 'identity' ? null : input.derivative ?? null,
    });
    if (poster && fault !== 'etag') {
      throw new StorageError(StorageErrorCode.OPERATION_UNCERTAIN, 'putObject');
    }
    return { etag: '"synthetic"' };
  });
  const storage = {
    putObject: puts,
    headObject: async ({ storageKey }: { storageKey: string }): Promise<HeadObjectResult> => {
      heads.push(storageKey);
      return objects.get(storageKey) ?? { exists: false };
    },
  } as unknown as StorageService;
  const publication = new ProcessingPublicationService(database, { mode: 'isolated' });
  const publish = vi.spyOn(publication, 'publish');
  const processor = new VideoProcessor(
    new JobValidationService(database, DEV_VIDEO_BUCKET, { mode: 'isolated' }),
    {
      download: async () => {
        await writeFile(paths.input, Buffer.alloc(4096));
        return { bytes: 4096, downloadMs: 0 };
      },
    } as unknown as OriginalDownloadService,
    {
      inspectInput: async () => ({ media, probeMs: 0 }),
      inspectRendition: async () => undefined,
      inspectImage: async () => undefined,
    } as unknown as MediaValidationService,
    {
      transcode: async () => {
        await writeFile(paths.rendition, Buffer.alloc(128));
        return 0;
      },
    } as unknown as VideoTranscoderService,
    {
      create: async () => {
        await writeFile(paths.thumbnail, Buffer.alloc(128));
        await writeFile(paths.poster, Buffer.alloc(128));
        return 0;
      },
    } as unknown as VideoImagesService,
    publication,
    new AttemptCleanupService(storage, database),
    storage,
    {
      createAttempt: async () => paths,
      assertFreeBytes: async () => undefined,
      cleanupAttempt: async () => rm(directory, { recursive: true, force: true }),
    } as unknown as TemporaryStorage,
  );
  return { processor, publish, posterKey, puts, heads };
}
