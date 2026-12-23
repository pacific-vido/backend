import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PrismaClient,
  VideoFileKind,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
} from '../src/generated/prisma/client.js';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../src/modules/storage/storage-key.factory.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../src/modules/storage/storage.constants.js';
import type { DerivativeRecord } from '../src/modules/video-processing/pipeline/processing-pipeline.types.js';
import { publishProcessingResult } from '../src/modules/video-processing/pipeline/processing-publication.service.js';
import { JobValidationService } from '../src/modules/video-processing/pipeline/job-validation.service.js';
import type { ProcessingCanaryScope, ProcessingScope } from '../src/modules/video-processing/queue/processing-canary.js';
import { ProcessingClaimService, claimNextJob } from '../src/modules/video-processing/queue/processing-claim.service.js';
import { ProcessingLeaseService, applyActiveOutcome, heartbeatJob, recoverExpiredJob } from '../src/modules/video-processing/queue/processing-lease.service.js';
import { ProcessingRecoveryService, recoverExpiredBatch } from '../src/modules/video-processing/queue/processing-recovery.service.js';
import type { ClaimedProcessingJob } from '../src/modules/video-processing/queue/processing-queue.types.js';
import { ProcessingQueueService } from '../src/modules/video-processing/queue/processing-queue.service.js';
import { ProcessingWorkerService } from '../src/modules/video-processing/worker/processing-worker.service.js';
import type { WorkerSettings } from '../src/modules/video-processing/worker.config.js';
import { readProductionPreflightPostgres } from '../src/production-video-preflight.js';
import { QueueDatabase } from '../src/modules/video-processing/queue/queue-database.js';
import { createWorkerId } from '../src/modules/video-processing/queue/worker-identity.js';
import {
  applyIntegrationSchema,
  createIntegrationPrisma,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@production-canary.pacificvido.test';

describe.skipIf(ready === undefined)('production canary scope on local PostgreSQL', () => {
  const url = ready?.url ?? '';
  let db: PrismaClient;

  beforeAll(async () => {
    applyIntegrationSchema(url);
    db = createIntegrationPrisma(url);
    await db.$connect();
  });

  afterEach(async () => {
    await cleanup(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('claims only the allowed job and leaves every other pending job unchanged', async () => {
    const allowed = await createProcessingVideo(db);
    const other = await createProcessingVideo(db);
    const allowedJob = await createJob(db, allowed);
    const otherJob = await createJob(db, other);
    const before = await loadJob(db, otherJob);
    const claimed = await claimNextJob(db, createWorkerId(), 60, scopeFor(allowed, allowedJob));
    expect(claimed?.id).toBe(allowedJob);
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.fence).toBe(1);
    const untouched = await loadJob(db, otherJob);
    expect(untouched.status).toBe(VideoProcessingJobStatus.PENDING);
    expect(untouched.attempts).toBe(before.attempts);
    expect(untouched.fence).toBe(before.fence);
    expect(untouched.lockedBy).toBeNull();
    expect(await claimNextJob(db, createWorkerId(), 60, scopeFor(allowed, allowedJob))).toBeNull();
  });

  it('does not recover or cancel a job outside the canary scope', async () => {
    const allowed = await createProcessingVideo(db);
    const other = await createProcessingVideo(db);
    const allowedJob = await createJob(db, allowed);
    const otherJob = await createJob(db, other);
    await markRunningExpired(db, otherJob);
    await db.video.update({
      where: { id: other.videoId },
      data: { deletedAt: new Date() },
    });
    const scope = scopeFor(allowed, allowedJob);
    expect(await recoverExpiredBatch(db, 10, () => undefined, scope)).toBe(0);
    expect(await recoverExpiredJob(db, otherJob, other.videoId, scope)).toBe('skipped');
    const stored = await loadJob(db, otherJob);
    expect(stored.status).toBe(VideoProcessingJobStatus.RUNNING);
    expect(stored.attempts).toBe(1);
    expect(stored.fence).toBe(1);
    expect(stored.lastErrorCode).toBeNull();
  });

  it('general scope claims sequentially across owners, preserves future work and recovers expired leases', async () => {
    const scope: ProcessingScope = { mode: 'all' };
    const first = await createProcessingVideo(db);
    const firstId = await createJob(db, first);
    const worker = createWorkerId();
    const a = await claimNextJob(db, worker, 60, scope);
    if (!a) throw new Error('expected first claim');
    expect(a.id).toBe(firstId);
    const second = await createProcessingVideo(db);
    const secondId = await createJob(db, second);
    expect(second.ownerId).not.toBe(first.ownerId);
    const future = await createProcessingVideo(db);
    const futureId = await createJob(db, future);
    await db.videoProcessingJob.update({ where: { id: futureId }, data: { runAfter: new Date(Date.now() + 3600000) } });
    const database = db as unknown as QueueDatabase;
    const guard = new JobValidationService(database, DEV_VIDEO_BUCKET, scope);
    expect((await guard.guard(a)).type).toBe('ready');
    expect((await publishProcessingResult(database, pack(first, a), scope)).type).toBe('published');
    const claims = await Promise.all([
      claimNextJob(db, worker, 60, scope),
      claimNextJob(db, createWorkerId(), 60, scope),
    ]);
    const claimedJobs = claims.filter((job): job is ClaimedProcessingJob => job !== null);
    expect(claimedJobs).toHaveLength(1);
    const b = claimedJobs[0]!;
    expect(b.id).toBe(secondId);
    expect(await recoverExpiredBatch(db, 10, () => undefined, scope)).toBe(0);
    await expireLease(db, b.id);
    expect(await recoverExpiredBatch(db, 10, () => undefined, scope)).toBe(1);
    const restarted = await claimNextJob(db, createWorkerId(), 60, scope);
    if (!restarted) throw new Error('expected recovered claim');
    expect(restarted.id).toBe(secondId);
    expect(restarted.attempts).toBe(2);
    expect(restarted.fence).toBe(2);
    expect(await publishProcessingResult(database, pack(second, b), scope)).toEqual({ type: 'lost' });
    expect(await publishProcessingResult(database, pack(second, restarted), scope)).toEqual({ type: 'published' });
    expect(await claimNextJob(db, worker, 60, scope)).toBeNull();
    expect((await loadJob(db, futureId)).attempts).toBe(0);
    for (const fixture of [first, second]) {
      expect((await db.video.findUniqueOrThrow({ where: { id: fixture.videoId } })).processingStatus).toBe('READY');
      const files = await db.videoFile.findMany({ where: { videoId: fixture.videoId } });
      expect(files).toHaveLength(4);
      expect(files.find((file) => file.kind === 'ORIGINAL')?.id).toBe(fixture.fileId);
    }
  });

  it('polls new jobs from two owners with one running worker and unchanged scope', async () => {
    const scope: ProcessingScope = { mode: 'all' };
    const database = db as unknown as QueueDatabase;
    const settings = { env: { leaseSeconds: 60, heartbeatSeconds: 20, pollIntervalMs: 100, shutdownTimeoutSeconds: 1 } } as WorkerSettings;
    const queue = new ProcessingQueueService(
      new ProcessingClaimService(database, scope),
      new ProcessingLeaseService(database, scope),
      new ProcessingRecoveryService(database, scope),
      settings,
    );
    const first = await createProcessingVideo(db);
    const firstId = await createJob(db, first);
    const fixtures = new Map([[first.videoId, first]]);
    const processed: string[] = [];
    // Synthetic processor exercises real scheduling and fenced DB publication;
    // actual media and object bytes are covered only by the opt-in R2 suite.
    const worker = new ProcessingWorkerService(queue, settings, {
      realPipeline: false,
      async process(job) {
        const fixture = fixtures.get(job.videoId);
        if (!fixture) return { kind: 'LOST' };
        const result = await publishProcessingResult(database, pack(fixture, job), scope);
        if (result.type !== 'published') return { kind: 'LOST' };
        processed.push(job.id);
        return { kind: 'PUBLISHED' };
      },
    });
    worker.start();
    try {
      await vi.waitFor(() => expect(processed).toEqual([firstId]), { timeout: 5000 });
      const second = await createProcessingVideo(db);
      fixtures.set(second.videoId, second);
      const secondId = await createJob(db, second);
      await vi.waitFor(() => expect(processed).toEqual([firstId, secondId]), { timeout: 5000 });
      expect(second.ownerId).not.toBe(first.ownerId);
      expect((await loadJob(db, secondId)).status).toBe('SUCCEEDED');
      expect((await db.video.findUniqueOrThrow({ where: { id: second.videoId } })).processingStatus).toBe('READY');
    } finally {
      await worker.shutdown();
    }
  });

  it('preflight reads due, future and unexpected job counts using only synthetic local DB metadata', async () => {
    const due = await createProcessingVideo(db, PROD_VIDEO_BUCKET);
    const dueId = await createJob(db, due);
    const future = await createProcessingVideo(db, PROD_VIDEO_BUCKET);
    const futureId = await createJob(db, future);
    await db.videoProcessingJob.update({ where: { id: futureId }, data: { runAfter: new Date(Date.now() + 3600000) } });
    const invalid = await createProcessingVideo(db);
    await createJob(db, invalid);
    const database = db as unknown as QueueDatabase;
    const facts = await readProductionPreflightPostgres(database, {
      WORKER_PROCESSING_SCOPE: 'all', WORKER_GENERAL_PROCESSING_CONFIRM: 'pacificvido-general-processing',
    });
    expect(facts).toMatchObject({ runningJobs: 0, pendingJobs: 3, pendingDue: 1, pendingFuture: 1, pendingUnexpected: 1, pendingOutsideCanary: null });
    const canary = await readProductionPreflightPostgres(database, {
      WORKER_PROCESSING_SCOPE: 'canary', WORKER_CANARY_USER_ID: due.ownerId,
      WORKER_CANARY_VIDEO_ID: due.videoId, WORKER_CANARY_JOB_ID: dueId,
    });
    expect(canary.pendingOutsideCanary).toBe(2);
    expect((await loadJob(db, dueId)).attempts).toBe(0);
  });

  it('rejects other-owner and other-job entrypoints even with a live foreign lease', async () => {
    const allowed = await createProcessingVideo(db);
    const other = await createProcessingVideo(db);
    const allowedId = await createJob(db, allowed);
    const otherId = await createJob(db, other);
    const scope = scopeFor(allowed, allowedId);
    const wrongPair = { ...scope, jobId: otherId };
    expect(await claimNextJob(db, createWorkerId(), 60, wrongPair)).toBeNull();
    const claim = await claimNextJob(db, createWorkerId(), 60, scopeFor(other, otherId));
    if (!claim) throw new Error('expected other claim');
    const original = await loadJob(db, otherId);
    const database = db as unknown as QueueDatabase;
    const guard = new JobValidationService(database, DEV_VIDEO_BUCKET, scope);
    expect(await guard.guard(claim)).toEqual({ type: 'lost' });
    expect(await heartbeatJob(db, claim, 60, scope)).toEqual({ ok: false });
    expect(await applyActiveOutcome(db, claim, { kind: 'CANCEL' }, scope)).toBe('lost');
    expect(await publishProcessingResult(database, pack(other, claim), scope)).toEqual({ type: 'lost' });
    expect(await loadJob(db, otherId)).toEqual(original);
    expect(await db.videoFile.count({ where: { videoId: other.videoId } })).toBe(1);
  });

  it('does not publish an invalid source or an unready video', async () => {
    const scope: ProcessingScope = { mode: 'all' };
    const fixture = await createProcessingVideo(db);
    const jobId = await createJob(db, fixture);
    const job = await claimNextJob(db, createWorkerId(), 60, scope);
    if (!job) throw new Error('expected claim');
    expect(job.id).toBe(jobId);
    const database = db as unknown as QueueDatabase;
    const validation = new JobValidationService(database, DEV_VIDEO_BUCKET, scope);
    expect(await validation.guard({ ...job, sourceFileId: randomUUID() })).toEqual({ type: 'lost' });
    await db.video.update({ where: { id: fixture.videoId }, data: { processingStatus: 'FAILED' } });
    expect((await validation.guard(job)).type).not.toBe('ready');
    expect(await publishProcessingResult(database, pack(fixture, job), scope)).toEqual({ type: 'lost' });
    expect(await db.videoFile.count({ where: { videoId: fixture.videoId } })).toBe(1);
  });

  it('publishes the canary job once and refuses a stale fence or an expired lease', async () => {
    const created = await createProcessingVideo(db);
    const jobId = await createJob(db, created);
    const claimed = await claimNextJob(db, createWorkerId(), 60, scopeFor(created, jobId));
    if (claimed === null) {
      throw new Error('expected the canary claim');
    }
    const published = await publishProcessingResult(
      db as unknown as QueueDatabase,
      pack(created, claimed),
    );
    expect(published).toEqual({ type: 'published' });
    const files = await db.videoFile.findMany({ where: { videoId: created.videoId } });
    expect(files.map((file) => file.kind).sort()).toEqual([
      VideoFileKind.ORIGINAL,
      VideoFileKind.POSTER,
      VideoFileKind.RENDITION,
      VideoFileKind.THUMBNAIL,
    ]);
    const original = files.find((file) => file.kind === VideoFileKind.ORIGINAL);
    expect(original?.id).toBe(created.fileId);
    expect(original?.byteSize).toBe(created.byteSize);
    expect(files.filter((file) => file.kind === VideoFileKind.RENDITION)).toHaveLength(1);
    const again = await publishProcessingResult(
      db as unknown as QueueDatabase,
      pack(created, claimed),
    );
    expect(again.type).toBe('lost');
    expect(await db.videoFile.count({ where: { videoId: created.videoId } })).toBe(4);
    const video = await db.video.findUniqueOrThrow({ where: { id: created.videoId } });
    expect(video.processingStatus).toBe(VideoProcessingStatus.READY);
    const job = await loadJob(db, claimed.id);
    expect(job.status).toBe(VideoProcessingJobStatus.SUCCEEDED);

    const second = await createProcessingVideo(db);
    const secondJob = await createJob(db, second);
    const secondClaim = await claimNextJob(db, createWorkerId(), 60, scopeFor(second, secondJob));
    if (secondClaim === null) {
      throw new Error('expected the second canary claim');
    }
    const stale = await publishProcessingResult(db as unknown as QueueDatabase, pack(second, {
      ...secondClaim,
      fence: secondClaim.fence - 1,
    }));
    expect(stale.type).toBe('lost');
    expect(await db.videoFile.count({ where: { videoId: second.videoId } })).toBe(1);
    expect((await loadJob(db, secondClaim.id)).status).toBe(VideoProcessingJobStatus.RUNNING);
    await expireLease(db, secondClaim.id);
    const expired = await publishProcessingResult(
      db as unknown as QueueDatabase,
      pack(second, secondClaim),
    );
    expect(expired.type).toBe('lost');
    const kept = await db.videoFile.findMany({ where: { videoId: second.videoId } });
    expect(kept).toHaveLength(1);
    expect(kept[0]?.kind).toBe(VideoFileKind.ORIGINAL);
    expect(kept[0]?.byteSize).toBe(second.byteSize);
    expect(await recoverExpiredBatch(db, 10, () => undefined, scopeFor(second, secondJob))).toBe(1);
    expect((await loadJob(db, secondClaim.id)).status).toBe(VideoProcessingJobStatus.PENDING);
    expect(await db.videoFile.count({ where: { videoId: second.videoId } })).toBe(1);
  });

  it('leaves a live canary lease unchanged when recovery runs', async () => {
    const created = await createProcessingVideo(db);
    const jobId = await createJob(db, created);
    const claimed = await claimNextJob(db, createWorkerId(), 60, scopeFor(created, jobId));
    expect(claimed).not.toBeNull();
    expect(await recoverExpiredBatch(db, 10, () => undefined, scopeFor(created, jobId))).toBe(0);
    const stored = await loadJob(db, jobId);
    expect(stored.status).toBe(VideoProcessingJobStatus.RUNNING);
    expect(stored.attempts).toBe(1);
    expect(stored.fence).toBe(1);
    expect(await db.videoFile.count({ where: { videoId: created.videoId } })).toBe(1);
  });
});

interface Fixture {
  ownerId: string;
  videoId: string;
  fileId: string;
  byteSize: bigint;
}

function scopeFor(created: Fixture, jobId: string): ProcessingCanaryScope {
  return { mode: 'canary', userId: created.ownerId, videoId: created.videoId, jobId };
}

async function createProcessingVideo(database: PrismaClient, bucket: string = DEV_VIDEO_BUCKET): Promise<Fixture> {
  const owner = await database.user.create({
    data: {
      email: `${randomUUID()}${EMAIL_SUFFIX}`,
      displayName: 'Canary User',
      passwordHash: 'integration-password-hash',
      emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
    },
    select: { id: true },
  });
  const video = await database.video.create({
    data: { ownerId: owner.id, title: 'Canary video', description: '' },
    select: { id: true },
  });
  const file = await database.videoFile.create({
    data: {
      videoId: video.id,
      kind: VideoFileKind.ORIGINAL,
      bucket,
      storageKey: `videos/${video.id}/original/${randomUUID()}`,
      byteSize: 4096n,
      mimeType: 'video/mp4',
      widthPx: 320,
      heightPx: 180,
      durationMs: 1000,
    },
    select: { id: true, byteSize: true },
  });
  await database.video.update({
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

async function createJob(database: PrismaClient, created: Fixture): Promise<string> {
  const job = await database.videoProcessingJob.create({
    data: {
      videoId: created.videoId,
      sourceFileId: created.fileId,
      status: VideoProcessingJobStatus.PENDING,
      attempts: 0,
      maxAttempts: 3,
    },
    select: { id: true },
  });
  return job.id;
}

async function loadJob(database: PrismaClient, jobId: string) {
  return database.videoProcessingJob.findUniqueOrThrow({ where: { id: jobId } });
}

async function markRunningExpired(database: PrismaClient, jobId: string): Promise<void> {
  const updated = await database.$executeRaw`
    UPDATE video_processing_jobs
    SET
      status = 'RUNNING'::video_processing_job_status,
      attempts = 1,
      fence = 1,
      locked_by = 'worker-other',
      created_at = clock_timestamp() - INTERVAL '2 minutes',
      lease_until = clock_timestamp() - INTERVAL '1 second',
      updated_at = clock_timestamp()
    WHERE id = CAST(${jobId} AS uuid)
  `;
  expect(updated).toBe(1);
}

async function expireLease(database: PrismaClient, jobId: string): Promise<void> {
  const updated = await database.$executeRaw`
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

function pack(created: Fixture, job: ClaimedProcessingJob) {
  const identity = { jobId: job.id, attempt: job.attempts, fence: job.fence };
  return {
    job,
    rendition: file(renditionStorageKey(created.videoId, job.id, job.attempts), 'video/mp4', 'h264', 1000, identity),
    thumbnail: file(thumbnailStorageKey(created.videoId, job.id, job.attempts), 'image/webp', null, null, identity),
    poster: file(posterStorageKey(created.videoId, job.id, job.attempts), 'image/webp', null, null, identity),
  };
}

function file(
  storageKey: string,
  mimeType: string,
  codec: string | null,
  durationMs: number | null,
  identity: DerivativeRecord['identity'],
): DerivativeRecord {
  return {
    bucket: DEV_VIDEO_BUCKET,
    storageKey,
    byteSize: 128n,
    mimeType,
    widthPx: 320,
    heightPx: 180,
    codec,
    durationMs,
    identity,
  };
}

async function cleanup(database: PrismaClient): Promise<void> {
  const users = await database.user.findMany({
    where: { email: { endsWith: EMAIL_SUFFIX } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);
  if (ids.length === 0) {
    return;
  }
  await database.videoProcessingJob.deleteMany({ where: { video: { ownerId: { in: ids } } } });
  await database.videoFile.deleteMany({ where: { video: { ownerId: { in: ids } } } });
  await database.video.deleteMany({ where: { ownerId: { in: ids } } });
  await database.user.deleteMany({ where: { id: { in: ids } } });
}
