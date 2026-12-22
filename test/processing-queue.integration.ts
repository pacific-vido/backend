import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PrismaClient,
  VideoFileKind,
  VideoModerationStatus,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
} from '../src/generated/prisma/client.js';
import { setBeforeUserLockHook } from '../src/database/locks/user-lock.js';
import { lockUserRow } from '../src/database/locks/user-lock.js';
import { lockVideoRow } from '../src/database/locks/video-lock.js';
import { claimNextJob } from '../src/modules/video-processing/queue/processing-claim.service.js';
import {
  applyActiveOutcome,
  heartbeatJob,
} from '../src/modules/video-processing/queue/processing-lease.service.js';
import { lockProcessingJobRow } from '../src/modules/video-processing/queue/processing-locks.js';
import { recoverExpiredBatch } from '../src/modules/video-processing/queue/processing-recovery.service.js';
import type {
  ClaimedProcessingJob,
  ProcessingJobProcessor,
} from '../src/modules/video-processing/queue/processing-queue.types.js';
import { createWorkerId } from '../src/modules/video-processing/queue/worker-identity.js';
import { WorkerModule } from '../src/modules/video-processing/video-processing.module.js';
import {
  applyIntegrationSchema,
  createIntegrationPrisma,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@processing-queue.pacificvido.test';
const BUCKET = 'pacificvido-test-videos';

describe.skipIf(ready === undefined)('PostgreSQL processing queue', () => {
  const url = ready?.url ?? '';
  let left: PrismaClient;
  let right: PrismaClient;

  beforeAll(async () => {
    setBeforeUserLockHook(undefined);
    applyIntegrationSchema(url);
    left = connect(url);
    right = connect(url);
    await left.$connect();
    await right.$connect();
  });

  afterEach(async () => {
    await cleanup(left);
  });

  afterAll(async () => {
    setBeforeUserLockHook(undefined);
    await left.$disconnect();
    await right.$disconnect();
  });

  it('claims one due pending job and increments attempts once', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const claimed = await claimNextJob(left, createWorkerId(), 60);
    expect(claimed?.id).toBe(jobId);
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.fence).toBe(1);
    expect(claimed?.lockedBy.startsWith('w')).toBe(true);
    const stored = await loadJob(left, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.RUNNING);
    expect(stored.attempts).toBe(1);
    expect(await claimNextJob(right, createWorkerId(), 60)).toBeNull();
    const beat = await heartbeatJob(left, claimed as ClaimedProcessingJob, 60);
    expect(beat.ok).toBe(true);
    const afterBeat = await loadJob(left, jobId);
    expect(afterBeat.attempts).toBe(1);
    expect(afterBeat.fence).toBe(1);
    await expectOriginalKept(left, created);
  });

  it('gives one job to only one of two workers', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const [first, second] = await together(
      () => claimNextJob(left, createWorkerId(), 60),
      () => claimNextJob(right, createWorkerId(), 60),
    );
    const winners = [first, second].filter((item) => item !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.id).toBe(jobId);
    expect(await left.videoProcessingJob.count({ where: { videoId: created.videoId } })).toBe(1);
  });

  it('gives two workers two different jobs', async () => {
    const firstVideo = await createProcessingVideo(left);
    const secondVideo = await createProcessingVideo(left);
    const firstJob = await createJob(left, firstVideo);
    const secondJob = await createJob(left, secondVideo);
    const [first, second] = await together(
      () => claimNextJob(left, createWorkerId(), 60),
      () => claimNextJob(right, createWorkerId(), 60),
    );
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(new Set([first?.id, second?.id])).toEqual(new Set([firstJob, secondJob]));
  });

  it('does not claim a job whose runAfter is still in the future', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created, {
      runAfter: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(await claimNextJob(left, createWorkerId(), 60)).toBeNull();
    await left.videoProcessingJob.update({
      where: { id: jobId },
      data: { runAfter: new Date(Date.now() - 1000) },
    });
    expect((await claimNextJob(left, createWorkerId(), 60))?.id).toBe(jobId);
  });

  it('increments fence on every new claim and rejects the previous worker', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const workerA = createWorkerId();
    const first = await claimNextJob(left, workerA, 60);
    expect(first?.fence).toBe(1);
    await expireLease(left, jobId);
    expect(await heartbeatJob(left, first as ClaimedProcessingJob, 60)).toEqual({
      ok: false,
    });
    expect(await recoverExpiredBatch(left)).toBe(1);
    const workerB = createWorkerId();
    const second = await claimNextJob(right, workerB, 60);
    expect(second?.id).toBe(jobId);
    expect(second?.fence).toBe(2);
    expect(second?.attempts).toBe(2);
    expect(await heartbeatJob(left, first as ClaimedProcessingJob, 60)).toEqual({
      ok: false,
    });
    expect(
      await applyActiveOutcome(left, first as ClaimedProcessingJob, {
        kind: 'RETRY',
        errorCode: 'PROCESSING_TEMPORARY',
      }),
    ).toBe('lost');
    const stored = await loadJob(left, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.RUNNING);
    expect(stored.lockedBy).toBe(workerB);
    expect(stored.fence).toBe(2);
  });

  it('extends a live lease and refuses an expired one', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const claimed = (await claimNextJob(left, createWorkerId(), 60)) as ClaimedProcessingJob;
    await left.$executeRaw`
      UPDATE video_processing_jobs
      SET lease_until = clock_timestamp() + INTERVAL '5 seconds',
          updated_at = clock_timestamp()
      WHERE id = CAST(${jobId} AS uuid)
    `;
    expect((await heartbeatJob(left, claimed, 60)).ok).toBe(true);
    expect(await leaseAheadSeconds(left, jobId)).toBeGreaterThan(30);
    const attempts = (await loadJob(left, jobId)).attempts;
    await expireLease(left, jobId);
    expect(await heartbeatJob(left, claimed, 60)).toEqual({ ok: false });
    expect((await loadJob(left, jobId)).attempts).toBe(attempts);
  });

  it('returns an expired job to the queue and leaves a live lease alone', async () => {
    const expiredVideo = await createProcessingVideo(left);
    const liveVideo = await createProcessingVideo(left);
    // Explicit order: two default runAfter timestamps can tie at millisecond precision.
    const expiredId = await createJob(left, expiredVideo, { runAfter: new Date(Date.now() - 2000) });
    const liveId = await createJob(left, liveVideo, { runAfter: new Date(Date.now() - 1000) });
    const expired = await claimNextJob(left, createWorkerId(), 60);
    const live = await claimNextJob(right, createWorkerId(), 60);
    expect(expired?.id).toBe(expiredId);
    expect(live?.id).toBe(liveId);
    await expireLease(left, expiredId);
    expect(await recoverExpiredBatch(left)).toBe(1);
    const restored = await loadJob(left, expiredId);
    expect(restored.status).toBe(VideoProcessingJobStatus.PENDING);
    expect(restored.lockedBy).toBeNull();
    expect(restored.leaseUntil).toBeNull();
    expect(restored.attempts).toBe(1);
    expect(restored.finishedAt).toBeNull();
    expect(restored.lastErrorCode).toBe('WORKER_LOST');
    expect((await loadJob(left, liveId)).status).toBe(VideoProcessingJobStatus.RUNNING);
    expect((await loadVideo(left, liveVideo.videoId)).processingStatus).toBe(
      VideoProcessingStatus.PROCESSING,
    );
  });

  it('fails the video when recovery finds no attempts left', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created, { maxAttempts: 1 });
    const claimed = await claimNextJob(left, createWorkerId(), 60);
    expect(claimed?.attempts).toBe(1);
    await expireLease(left, jobId);
    expect(await recoverExpiredBatch(left)).toBe(1);
    const stored = await loadJob(left, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.FAILED);
    expect(stored.permanent).toBe(false);
    expect(stored.finishedAt).not.toBeNull();
    expect(stored.lockedBy).toBeNull();
    expect((await loadVideo(left, created.videoId)).processingStatus).toBe(
      VideoProcessingStatus.FAILED,
    );
    expect(await claimNextJob(left, createWorkerId(), 60)).toBeNull();
    await expectOriginalKept(left, created);
  });

  it('retries the same job and does not claim it before runAfter', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const claimed = (await claimNextJob(left, createWorkerId(), 60)) as ClaimedProcessingJob;
    expect(
      await applyActiveOutcome(left, claimed, {
        kind: 'RETRY',
        errorCode: 'PROCESSING_TEMPORARY',
      }),
    ).toBe('applied');
    const stored = await loadJob(left, jobId);
    expect(stored.id).toBe(jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.PENDING);
    expect(stored.attempts).toBe(1);
    expect(stored.lockedBy).toBeNull();
    expect(stored.finishedAt).toBeNull();
    expect(stored.lastErrorCode).toBe('PROCESSING_TEMPORARY');
    expect(stored.runAfter.getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect(await left.videoProcessingJob.count({ where: { videoId: created.videoId } })).toBe(1);
    expect(await claimNextJob(right, createWorkerId(), 60)).toBeNull();
    expect((await loadVideo(left, created.videoId)).processingStatus).toBe(
      VideoProcessingStatus.PROCESSING,
    );
  });

  it('stops automatic retry after a permanent media failure', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const claimed = (await claimNextJob(left, createWorkerId(), 60)) as ClaimedProcessingJob;
    expect(
      await applyActiveOutcome(left, claimed, {
        kind: 'PERMANENT_FAILURE',
        errorCode: 'MEDIA_UNREADABLE',
      }),
    ).toBe('applied');
    const stored = await loadJob(left, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.FAILED);
    expect(stored.permanent).toBe(true);
    expect(stored.finishedAt).not.toBeNull();
    expect(stored.lockedBy).toBeNull();
    expect((await loadVideo(left, created.videoId)).processingStatus).toBe(
      VideoProcessingStatus.FAILED,
    );
    expect(await claimNextJob(left, createWorkerId(), 60)).toBeNull();
    expect(await recoverExpiredBatch(left)).toBe(0);
    await expectOriginalKept(left, created);
  });

  it('does not let recovery overwrite a lease heartbeat has extended', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const claimed = (await claimNextJob(left, createWorkerId(), 60)) as ClaimedProcessingJob;
    await expireLease(left, jobId);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const readyHold = new Promise<void>((resolve) => {
      started = resolve;
    });
    const extender = right.$transaction(
      async (tx) => {
        await lockProcessingJobRow(tx, jobId);
        started();
        await hold;
        await tx.$executeRaw`
          UPDATE video_processing_jobs
          SET lease_until = clock_timestamp() + INTERVAL '60 seconds',
              updated_at = clock_timestamp()
          WHERE id = CAST(${jobId} AS uuid)
            AND status = 'RUNNING'::video_processing_job_status
            AND locked_by = ${claimed.lockedBy}
            AND fence = ${claimed.fence}
        `;
      },
      { timeout: 10_000 },
    );
    await readyHold;
    const recovery = recoverExpiredBatch(left);
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await extender;
    expect(await recovery).toBe(0);
    const stored = await loadJob(left, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.RUNNING);
    expect(stored.lockedBy).toBe(claimed.lockedBy);
    expect(stored.attempts).toBe(1);
    expect(await leaseAheadSeconds(left, jobId)).toBeGreaterThan(30);
  });

  it('cancels a softly deleted video without deleting the original', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const claimed = (await claimNextJob(left, createWorkerId(), 60)) as ClaimedProcessingJob;
    await left.$executeRaw`
      UPDATE videos
      SET deleted_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE id = CAST(${created.videoId} AS uuid)
    `;
    expect(
      await applyActiveOutcome(left, claimed, {
        kind: 'RETRY',
        errorCode: 'PROCESSING_TEMPORARY',
      }),
    ).toBe('cancelled');
    const stored = await loadJob(left, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.CANCELLED);
    expect(stored.permanent).toBe(false);
    expect(stored.finishedAt).not.toBeNull();
    expect(stored.lockedBy).toBeNull();
    expect(stored.lastErrorCode).toBe('VIDEO_DELETED');
    const video = await loadVideo(left, created.videoId);
    expect(video.deletedAt).not.toBeNull();
    expect(video.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
    expect(await claimNextJob(left, createWorkerId(), 60)).toBeNull();
    await expectOriginalKept(left, created);
  });

  it('cancels playback-blocked and disabled-owner jobs without a new video status', async () => {
    const blocked = await createProcessingVideo(left);
    const blockedJob = await createJob(left, blocked);
    const blockedClaim = (await claimNextJob(left, createWorkerId(), 60)) as ClaimedProcessingJob;
    await left.video.update({
      where: { id: blocked.videoId },
      data: { moderationStatus: VideoModerationStatus.PLAYBACK_BLOCKED },
    });
    expect(
      await applyActiveOutcome(left, blockedClaim, {
        kind: 'RETRY',
        errorCode: 'PROCESSING_TEMPORARY',
      }),
    ).toBe('cancelled');
    expect((await loadJob(left, blockedJob)).lastErrorCode).toBe('PLAYBACK_BLOCKED');
    expect((await loadVideo(left, blocked.videoId)).processingStatus).toBe(
      VideoProcessingStatus.PROCESSING,
    );

    const disabled = await createProcessingVideo(left);
    const disabledJob = await createJob(left, disabled);
    const disabledClaim = (await claimNextJob(
      left,
      createWorkerId(),
      60,
    )) as ClaimedProcessingJob;
    await left.$executeRaw`
      UPDATE users
      SET disabled_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE id = CAST(${disabled.ownerId} AS uuid)
    `;
    expect(
      await applyActiveOutcome(left, disabledClaim, {
        kind: 'CANCEL',
      }),
    ).toBe('cancelled');
    const stored = await loadJob(left, disabledJob);
    expect(stored.status).toBe(VideoProcessingJobStatus.CANCELLED);
    expect(stored.permanent).toBe(false);
    expect(stored.lastErrorCode).toBe('USER_DISABLED');
    await expectOriginalKept(left, disabled);
  });

  it('rolls back a state change when the transaction cannot finish', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const claimed = (await claimNextJob(left, createWorkerId(), 60)) as ClaimedProcessingJob;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const readyHold = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocker = right.$transaction(
      async (tx) => {
        await lockUserRow(tx, created.ownerId);
        started();
        await hold;
      },
      { timeout: 20_000 },
    );
    await readyHold;
    await expect(
      applyActiveOutcome(left, claimed, {
        kind: 'RETRY',
        errorCode: 'PROCESSING_TEMPORARY',
      }),
    ).rejects.toThrow();
    release();
    await blocker;
    const stored = await loadJob(left, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.RUNNING);
    expect(stored.attempts).toBe(1);
    expect(stored.lockedBy).toBe(claimed.lockedBy);
    expect((await loadVideo(left, created.videoId)).processingStatus).toBe(
      VideoProcessingStatus.PROCESSING,
    );
  }, 20_000);

  it('claims a job while a video transaction holds the owner and the video', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const readyHold = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocker = left.$transaction(
      async (tx) => {
        await lockUserRow(tx, created.ownerId);
        await lockVideoRow(tx, created.videoId);
        started();
        await hold;
        await lockProcessingJobRow(tx, jobId);
      },
      { timeout: 10_000 },
    );
    await readyHold;
    const claimed = await Promise.race([
      claimNextJob(right, createWorkerId(), 60),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('claim waited behind the video lock')), 3_000);
      }),
    ]);
    expect(claimed?.id).toBe(jobId);
    release();
    await blocker;
  });

  it('does not create a job for a failed original that has none', async () => {
    const created = await createProcessingVideo(left);
    await left.video.update({
      where: { id: created.videoId },
      data: { processingStatus: VideoProcessingStatus.FAILED },
    });
    expect(await claimNextJob(left, createWorkerId(), 60)).toBeNull();
    expect(await recoverExpiredBatch(left)).toBe(0);
    expect(await left.videoProcessingJob.count({ where: { videoId: created.videoId } })).toBe(0);
    await expectOriginalKept(left, created);
  });

  it('walks claim, heartbeat, recovery, a new fence, and a rejected old worker', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const workerA = createWorkerId();
    const workerB = createWorkerId();
    const first = (await claimNextJob(left, workerA, 60)) as ClaimedProcessingJob;
    expect(first.attempts).toBe(1);
    expect((await heartbeatJob(left, first, 60)).ok).toBe(true);
    expect(await claimNextJob(right, workerB, 60)).toBeNull();
    await expireLease(left, jobId);
    expect(await recoverExpiredBatch(left)).toBe(1);
    expect((await loadJob(left, jobId)).status).toBe(VideoProcessingJobStatus.PENDING);
    const second = (await claimNextJob(right, workerB, 60)) as ClaimedProcessingJob;
    expect(second.fence).toBe(first.fence + 1);
    expect(second.lockedBy).toBe(workerB);
    expect(
      await applyActiveOutcome(left, first, {
        kind: 'PERMANENT_FAILURE',
        errorCode: 'MEDIA_TOO_COMPLEX',
      }),
    ).toBe('lost');
    expect((await loadJob(left, jobId)).lockedBy).toBe(workerB);
    expect(
      await applyActiveOutcome(right, second, {
        kind: 'PERMANENT_FAILURE',
        errorCode: 'MEDIA_DURATION_EXCEEDED',
      }),
    ).toBe('applied');
    const stored = await loadJob(left, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.FAILED);
    expect(stored.permanent).toBe(true);
    expect(stored.lastErrorCode).toBe('MEDIA_DURATION_EXCEEDED');
    expect((await loadVideo(left, created.videoId)).processingStatus).toBe(
      VideoProcessingStatus.FAILED,
    );
    await expectOriginalKept(left, created);
  });

  it('does not claim jobs when the queue has no processor', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const directory = await mkdtemp(path.join(tmpdir(), 'pv-queue-off-'));
    const previous = rememberEnv();
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    process.env.NODE_ENV = 'test';
    process.env.FFMPEG_PATH = process.execPath;
    process.env.FFPROBE_PATH = process.execPath;
    process.env.VIDEO_TEMP_DIR = directory;
    process.env.WORKER_PORT = String(port);
    process.env.WORKER_LISTEN_HOST = '127.0.0.1';
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const app = await NestFactory.create(
      WorkerModule.forQueue({
        databaseUrl: url,
        env: {
          ...process.env,
          WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
        },
        processor: null,
      }),
      { logger: false, abortOnError: false },
    );
    try {
      await app.listen(port, '127.0.0.1');
      const live = await fetch(`http://127.0.0.1:${port}/live`);
      expect(await live.json()).toEqual({ live: true });
      const readyResponse = await fetch(`http://127.0.0.1:${port}/ready`);
      const body: unknown = await readyResponse.json();
      expect(readyResponse.status).toBe(503);
      expect(body).toMatchObject({ processingReady: false });
      expect(JSON.stringify(body)).not.toContain('postgresql');
      expect(JSON.stringify(body)).not.toContain('55432');
      expect((await loadJob(left, jobId)).status).toBe(VideoProcessingJobStatus.PENDING);
    } finally {
      await app.close();
      restoreEnv(previous);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('leaves the claimed job running when the process closes', async () => {
    const created = await createProcessingVideo(left);
    const jobId = await createJob(left, created);
    const directory = await mkdtemp(path.join(tmpdir(), 'pv-queue-stop-'));
    const previous = rememberEnv();
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    process.env.NODE_ENV = 'test';
    process.env.FFMPEG_PATH = process.execPath;
    process.env.FFPROBE_PATH = process.execPath;
    process.env.VIDEO_TEMP_DIR = directory;
    process.env.WORKER_PORT = String(port);
    process.env.WORKER_LISTEN_HOST = '127.0.0.1';
    process.env.WORKER_POLL_INTERVAL_MS = '100';
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const processor: ProcessingJobProcessor = {
      realPipeline: false,
      process(_job, signal) {
        return new Promise((_resolve, reject) => {
          const abort = (): void => reject(new Error('aborted'));
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener('abort', abort, { once: true });
        });
      },
    };
    const app = await NestFactory.create(
      WorkerModule.forQueue({
        databaseUrl: url,
        env: { ...process.env, WORKER_QUEUE_CONFIRM: 'pacificvido-queue' },
        processor,
      }),
      { logger: false, abortOnError: false },
    );
    try {
      app.enableShutdownHooks();
      await app.listen(port, '127.0.0.1');
      await waitFor(async () => (await loadJob(left, jobId)).status === VideoProcessingJobStatus.RUNNING);
      const running = await loadJob(left, jobId);
      await app.close();
      const stored = await loadJob(left, jobId);
      expect(stored.status).toBe(VideoProcessingJobStatus.RUNNING);
      expect(stored.attempts).toBe(running.attempts);
      expect(stored.fence).toBe(running.fence);
      expect(stored.lockedBy).toBe(running.lockedBy);
      expect((await loadVideo(left, created.videoId)).processingStatus).toBe(
        VideoProcessingStatus.PROCESSING,
      );
    } finally {
      await app.close().catch(() => undefined);
      restoreEnv(previous);
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);
});

function connect(url: string): PrismaClient {
  return createIntegrationPrisma(url);
}

async function together<T>(left: () => Promise<T>, right: () => Promise<T>): Promise<[T, T]> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = Promise.all([gate.then(left), gate.then(right)]);
  release();
  return pending;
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
      displayName: 'Queue User',
      passwordHash: 'integration-password-hash',
      emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
    },
    select: { id: true },
  });
  const video = await db.video.create({
    data: {
      ownerId: owner.id,
      title: 'Queue video',
      description: '',
    },
    select: { id: true },
  });
  const file = await db.videoFile.create({
    data: {
      videoId: video.id,
      kind: VideoFileKind.ORIGINAL,
      bucket: BUCKET,
      storageKey: `videos/${video.id}/original/${randomUUID()}`,
      byteSize: 100n,
      mimeType: 'video/mp4',
    },
    select: { id: true, byteSize: true },
  });
  await db.video.update({
    where: { id: video.id },
    data: { processingStatus: VideoProcessingStatus.PROCESSING },
  });
  return {
    ownerId: owner.id,
    videoId: video.id,
    fileId: file.id,
    byteSize: file.byteSize,
  };
}

async function createJob(
  db: PrismaClient,
  created: Fixture,
  overrides: { runAfter?: Date; maxAttempts?: number } = {},
): Promise<string> {
  const job = await db.videoProcessingJob.create({
    data: {
      videoId: created.videoId,
      sourceFileId: created.fileId,
      status: VideoProcessingJobStatus.PENDING,
      attempts: 0,
      maxAttempts: overrides.maxAttempts ?? 3,
      runAfter: overrides.runAfter,
    },
    select: { id: true },
  });
  return job.id;
}

async function loadJob(db: PrismaClient, jobId: string) {
  return db.videoProcessingJob.findUniqueOrThrow({ where: { id: jobId } });
}

async function loadVideo(db: PrismaClient, videoId: string) {
  return db.video.findUniqueOrThrow({ where: { id: videoId } });
}

async function expectOriginalKept(db: PrismaClient, created: Fixture): Promise<void> {
  const files = await db.videoFile.findMany({ where: { videoId: created.videoId } });
  expect(files).toHaveLength(1);
  expect(files[0]?.kind).toBe(VideoFileKind.ORIGINAL);
  expect(files[0]?.byteSize).toBe(created.byteSize);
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

async function leaseAheadSeconds(db: PrismaClient, jobId: string): Promise<number> {
  const rows = await db.$queryRaw<Array<{ ahead: number | string | null }>>`
    SELECT EXTRACT(EPOCH FROM (lease_until - clock_timestamp())) AS ahead
    FROM video_processing_jobs
    WHERE id = CAST(${jobId} AS uuid)
  `;
  return Number(rows[0]?.ahead);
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

function rememberEnv(): Map<string, string | undefined> {
  const previous = new Map<string, string | undefined>();
  for (const key of [
    'NODE_ENV',
    'FFMPEG_PATH',
    'FFPROBE_PATH',
    'VIDEO_TEMP_DIR',
    'WORKER_PORT',
    'WORKER_LISTEN_HOST',
    'WORKER_POLL_INTERVAL_MS',
  ]) {
    previous.set(key, process.env[key]);
  }
  return previous;
}

function restoreEnv(previous: Map<string, string | undefined>): void {
  for (const [key, value] of previous) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for the queue');
}
