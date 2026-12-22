import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readdirSync } from 'node:fs';
import { parse } from 'dotenv';
import { readFileSync } from 'node:fs';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_GLOBAL_PREFIX } from '../../src/common/constants.js';
import { validateEnv } from '../../src/config/env.validation.js';
import { configureHttp } from '../../src/configure-http.js';
import { PrismaService } from '../../src/database/prisma.service.js';
import {
  PrismaClient,
  VideoFileKind,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
} from '../../src/generated/prisma/client.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../src/modules/storage/storage.constants.js';
import { createObjectStorage } from '../../src/modules/storage/storage.module.js';
import { StorageService } from '../../src/modules/storage/storage.service.js';
import { StorageError, StorageErrorCode } from '../../src/modules/storage/storage.errors.js';
import { isWebp } from '../../src/modules/video-processing/ffmpeg/container-markers.js';
import {
  setAfterDerivativeInsertHook,
  setPipelinePauseHook,
  setUploadFaultHook,
} from '../../src/modules/video-processing/pipeline/pipeline-hooks.js';
import { VideoProcessor } from '../../src/modules/video-processing/pipeline/video-processor.service.js';
import { WorkerModule } from '../../src/modules/video-processing/video-processing.module.js';
import { WorkerHealthService } from '../../src/modules/video-processing/worker-health.service.js';
import {
  applyIntegrationSchema,
  createIntegrationPrisma,
  resolveIntegrationDatabase,
} from '../support/integration-database.js';

const PIPELINE_CONFIRM = 'pacificvido-pipeline';
const R2_CONFIRMATION = 'confirm-pacificvido-dev-videos';
const EMAIL_SUFFIX = '@video-processing-pipeline.pacificvido.test';
const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';

const database = resolveIntegrationDatabase();
const optedIn =
  process.env.PIPELINE_TEST_CONFIRM === PIPELINE_CONFIRM &&
  process.env.R2_DEV_INTEGRATION === R2_CONFIRMATION;

describe.skipIf(database.status !== 'ready' || !optedIn)(
  'real video processing pipeline',
  () => {
    const url = database.status === 'ready' ? database.url : '';
    const videoIds = new Set<string>();
    let prisma: PrismaClient;
    let storage: StorageService;
    let client: S3Client;
    let api: INestApplication<App>;
    let worker: INestApplication;
    let token = '';
    let userId = '';
    let tempRoot = '';
    let ffmpeg = '';
    let ffprobe = '';
    const cleanupNotes: string[] = [];

    beforeAll(async () => {
      assertPipelineGuards(url);
      const r2 = readDevelopmentR2();
      ffmpeg = findBinary('ffmpeg');
      ffprobe = findBinary('ffprobe');
      applyIntegrationSchema(url);
      tempRoot = await mkdtemp(path.join('D:\\', 'pv-pipeline-'));
      prisma = createIntegrationPrisma(url);
      await prisma.$connect();
      const version = await prisma.$queryRaw<Array<{ version: string; encoding: string }>>`
        SELECT version(), current_setting('server_encoding') AS encoding
      `;
      expect(version[0]?.version).toContain('PostgreSQL 18.7');
      expect(version[0]?.encoding).toBe('UTF8');
      const opened = createObjectStorage(r2, { logger: { warn() {} } });
      storage = opened.service;
      client = opened.client;
      if (storage.configuredBucket() !== DEV_VIDEO_BUCKET) {
        throw new Error('Refusing pipeline test: storage bucket is not pacificvido-dev-videos');
      }
      await removePreviousRunObjects(prisma, client);
      await cleanupUsers(prisma);
      const pending = await prisma.videoProcessingJob.count({
        where: { status: VideoProcessingJobStatus.PENDING },
      });
      if (pending > 0) {
        throw new Error('Refusing pipeline test: the local test database already has pending jobs');
      }
      process.env.NODE_ENV = 'test';
      process.env.UPLOAD_SWEEPER = 'off';
      for (const field of [
        'R2_ACCOUNT_ID',
        'R2_ACCESS_KEY_ID',
        'R2_SECRET_ACCESS_KEY',
        'R2_BUCKET',
        'R2_ENDPOINT',
      ]) {
        delete process.env[field];
      }
      process.env.PORT = '3000';
      process.env.DATABASE_URL = 'postgresql://postgres@127.0.0.1:55432/pacificvido_api_unused';
      process.env.FRONTEND_URL = 'http://localhost:3001';
      process.env.EMAIL_FROM = 'noreply@example.com';
      process.env.EMAIL_PROVIDER = 'log';
      process.env.JWT_SECRET = 'test-jwt-signing-key-9f3c2a7b1e8d4c6f';
      const { AppModule } = await import('../../src/app.module.js');
      const moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(StorageService)
        .useValue(storage)
        .compile();
      api = moduleFixture.createNestApplication({ logger: false });
      configureHttp(api);
      api.setGlobalPrefix(API_GLOBAL_PREFIX);
      await api.init();
      const email = `${randomUUID()}${EMAIL_SUFFIX}`;
      const user = await prisma.user.create({
        data: {
          email,
          displayName: 'Pipeline',
          passwordHash: PASSWORD_HASH,
          emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
        },
        select: { id: true },
      });
      userId = user.id;
      const login = await request(api.getHttpServer())
        .post('/api/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);
      token = login.body.accessToken as string;
      Logger.overrideLogger(['log', 'warn', 'error']);
      process.env.FFMPEG_PATH = ffmpeg;
      process.env.FFPROBE_PATH = ffprobe;
      process.env.VIDEO_TEMP_DIR = tempRoot;
      process.env.WORKER_PORT = '3010';
      process.env.WORKER_LISTEN_HOST = '127.0.0.1';
      process.env.WORKER_HEARTBEAT_SECONDS = '5';
      process.env.WORKER_LEASE_SECONDS = '30';
      process.env.WORKER_POLL_INTERVAL_MS = '300';
      process.env.WORKER_PROCESSING_QUEUE = 'on';
      process.env.WORKER_QUEUE_CONFIRM = 'pacificvido-queue';
      process.env.WORKER_PIPELINE = 'on';
      process.env.WORKER_PIPELINE_CONFIRM = PIPELINE_CONFIRM;
      process.env.WORKER_DATABASE_URL = url;
      process.env.R2_BUCKET = DEV_VIDEO_BUCKET;
      worker = await (await import('@nestjs/core')).NestFactory.create(
        WorkerModule.forPipeline({ databaseUrl: url, env: process.env, r2 }),
        { abortOnError: false },
      );
      await worker.init();
      const readiness = await worker.get(WorkerHealthService).readiness();
      expect(readiness.processingReady).toBe(true);
      expect(readiness.infrastructureReady).toBe(true);
    }, 180_000);

    afterAll(async () => {
      setPipelinePauseHook(undefined);
      setUploadFaultHook(undefined);
      setAfterDerivativeInsertHook(undefined);
      try {
        if (worker !== undefined) {
          await worker.close();
        }
      } catch {
        // The worker may already be closed.
      }
      try {
        for (const videoId of videoIds) {
          for (const folder of ['original', 'renditions', 'thumbnails', 'posters'] as const) {
            const prefix = `videos/${videoId}/${folder}/`;
            const removed = await removeOwnedPrefix(client, prefix);
            cleanupNotes.push(`${folder} ${removed.objects}/${removed.uploads}/${removed.failures}`);
            const left = await countPrefix(client, prefix);
            if (left.objects !== 0 || left.uploads !== 0 || removed.failures !== 0) {
              throw new Error('owned pipeline objects remain');
            }
          }
        }
      } finally {
        if (prisma !== undefined && userId !== '') {
          await cleanupUsers(prisma);
          await prisma.$disconnect();
        }
        if (api !== undefined) {
          await api.close();
        }
        if (tempRoot !== '') {
          await rm(tempRoot, { recursive: true, force: true });
        }
      }
      if (cleanupNotes.length > 0) {
        console.log(`PV-VIDEO-008.3 cleanup ${cleanupNotes.join('; ')}`);
      }
    });

    it('processes a horizontal video with audio through the worker', async () => {
      note('start landscape');
      const bytes = await synthesize({ ffmpeg, size: '1280x720', audio: true });
      const videoId = await uploadOriginal(bytes, 'Horizontal with audio');
      const ready = await waitUntil(videoId, VideoProcessingStatus.READY, 120_000);
      expect(ready.job.status).toBe(VideoProcessingJobStatus.SUCCEEDED);
      expect(ready.job.lockedBy).toBeNull();
      expect(ready.files.map((file) => file.kind).sort()).toEqual([
        'ORIGINAL',
        'POSTER',
        'RENDITION',
        'THUMBNAIL',
      ]);
      const report = worker.get(VideoProcessor).lastReport;
      expect(report).not.toBeNull();
      console.log(
        `PV-VIDEO-008.3 benchmark original=${report?.originalBytes} duration=${report?.durationSeconds} ${report?.width}x${report?.height} codec=${report?.sourceCodec} rendition=${report?.renditionBytes} thumbnail=${report?.thumbnailBytes} poster=${report?.posterBytes} downloadMs=${report?.downloadMs} probeMs=${report?.probeMs} encodeMs=${report?.encodeMs} imageMs=${report?.imageMs} uploadMs=${report?.uploadMs} totalMs=${report?.totalMs} peakTempBytes=${report?.peakTempBytes} rss=${report?.workerRssBytes}`,
      );
      await expectObjects(ready);
      const jobDir = path.join(tempRoot, ready.job.id);
      await waitFor(async () => {
        try {
          await readdir(jobDir);
          return false;
        } catch {
          return true;
        }
      }, 15_000);
      // A different authenticated owner uploads after the first job finishes,
      // using the same worker instance and isolated queue configuration.
      const otherEmail = `${randomUUID()}${EMAIL_SUFFIX}`;
      const other = await prisma.user.create({
        data: { email: otherEmail, displayName: 'Pipeline second owner', passwordHash: PASSWORD_HASH, emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z') },
      });
      const otherLogin = await request(api.getHttpServer()).post('/api/auth/login')
        .send({ email: otherEmail, password: PASSWORD }).expect(200);
      const otherId = await uploadOriginal(bytes, 'Second owner video', otherLogin.body.accessToken as string);
      const second = await waitUntil(otherId, VideoProcessingStatus.READY, 120_000);
      expect(other.id).not.toBe(userId);
      expect((await prisma.video.findUniqueOrThrow({ where: { id: otherId } })).ownerId).toBe(other.id);
      expect(second.job.status).toBe(VideoProcessingJobStatus.SUCCEEDED);
      expect(second.files.map((file) => file.kind).sort()).toEqual(['ORIGINAL', 'POSTER', 'RENDITION', 'THUMBNAIL']);
      await expectObjects(second);
      const firstAfterSecond = await waitUntil(videoId, VideoProcessingStatus.READY, 1000);
      expect(firstAfterSecond).toEqual(ready);
      note('done landscape');
    }, 300_000);

    it('processes a vertical video', async () => {
      note('start vertical');
      const verticalId = await uploadOriginal(
        await synthesize({ ffmpeg, size: '720x1280', audio: true }),
        'Vertical',
      );
      const vertical = await waitUntil(verticalId, VideoProcessingStatus.READY, 90_000);
      const verticalRendition = vertical.files.find((file) => file.kind === 'RENDITION');
      expect(verticalRendition?.heightPx).toBeGreaterThan(verticalRendition?.widthPx ?? 0);
      const verticalProbe = await probeObject(verticalRendition?.storageKey ?? '');
      expect(verticalProbe).toContain('"codec_name": "aac"');
      note('done vertical');
    });

    it('processes a video without audio', async () => {
      note('start silent');
      const silentId = await uploadOriginal(
        await synthesize({ ffmpeg, size: '640x360', audio: false }),
        'Silent',
      );
      const silent = await waitUntil(silentId, VideoProcessingStatus.READY, 90_000);
      const silentRendition = silent.files.find((file) => file.kind === 'RENDITION');
      expect(silentRendition?.codec).toBe('h264');
      const silentProbe = await probeObject(silentRendition?.storageKey ?? '');
      expect(silentProbe).not.toContain('"codec_type": "audio"');
      note('done silent');
    });

    it('rejects a corrupt upload as a permanent media failure', async () => {
      note('start corrupt');
      const videoId = await uploadOriginal(Buffer.alloc(2048, 0x3c), 'Corrupt');
      const failed = await waitUntil(videoId, VideoProcessingStatus.FAILED, 60_000);
      expect(failed.job.status).toBe(VideoProcessingJobStatus.FAILED);
      expect(failed.job.permanent).toBe(true);
      expect(failed.job.lastErrorCode).toBe('MEDIA_UNREADABLE');
      expect(failed.files).toHaveLength(1);
      expect(failed.files[0]?.kind).toBe('ORIGINAL');
      note('done corrupt');
    });

    it('drops the lease during processing and retries on a new attempt', async () => {
      note('start lease');
      let paused = false;
      setPipelinePauseHook(async (signal) => {
        if (paused) {
          return;
        }
        paused = true;
        await prisma.$executeRaw`
          UPDATE video_processing_jobs AS job
          SET
            lease_until = clock_timestamp() - INTERVAL '1 second',
            created_at = clock_timestamp() - INTERVAL '2 minutes',
            updated_at = clock_timestamp()
          FROM videos
          WHERE videos.id = job.video_id
            AND videos.owner_id = CAST(${userId} AS uuid)
            AND job.status = 'RUNNING'::video_processing_job_status
        `;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20_000);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      });
      const videoId = await uploadOriginal(
        await synthesize({ ffmpeg, size: '640x360', audio: true }),
        'Lease loss',
      );
      const ready = await waitUntil(videoId, VideoProcessingStatus.READY, 120_000);
      setPipelinePauseHook(undefined);
      expect(ready.job.attempts).toBeGreaterThan(1);
      const rendition = ready.files.find((file) => file.kind === 'RENDITION');
      expect(rendition?.storageKey).toContain(`attempt-${ready.job.attempts}.mp4`);
      expect(rendition?.storageKey).not.toContain('attempt-1.mp4');
      note('done lease');
    });

    it('retries when one derivative upload fails and publishes the next attempt', async () => {
      note('start upload-fault');
      setUploadFaultHook((storageKey) => {
        if (storageKey.includes('/posters/')) {
          throw new StorageError(StorageErrorCode.UNAVAILABLE, 'putObject');
        }
      });
      const videoId = await uploadOriginal(
        await synthesize({ ffmpeg, size: '640x360', audio: false }),
        'Upload fault',
      );
      await waitFor(async () => {
        const job = await prisma.videoProcessingJob.findFirst({ where: { videoId } });
        return job?.status === VideoProcessingJobStatus.PENDING && (job.attempts ?? 0) >= 1;
      }, 90_000);
      setUploadFaultHook(undefined);
      await prisma.videoProcessingJob.updateMany({
        where: { videoId, status: VideoProcessingJobStatus.PENDING },
        data: { runAfter: new Date(Date.now() - 1000) },
      });
      const ready = await waitUntil(videoId, VideoProcessingStatus.READY, 120_000);
      expect(ready.job.attempts).toBeGreaterThan(1);
      expect(ready.files.find((file) => file.kind === 'POSTER')?.storageKey).toContain(
        `attempt-${ready.job.attempts}.webp`,
      );
      note('done upload-fault');
    });

    it('rolls back the final transaction and can publish a later attempt', async () => {
      note('start rollback');
      let thrown = false;
      setAfterDerivativeInsertHook(async () => {
        if (thrown) {
          return;
        }
        thrown = true;
        throw new Error('forced publication rollback');
      });
      const videoId = await uploadOriginal(
        await synthesize({ ffmpeg, size: '640x360', audio: false }),
        'Publication rollback',
      );
      await waitFor(async () => {
        const job = await prisma.videoProcessingJob.findFirst({ where: { videoId } });
        const derivatives = await prisma.videoFile.count({
          where: { videoId, kind: { not: VideoFileKind.ORIGINAL } },
        });
        return (
          derivatives === 0 &&
          job?.status === VideoProcessingJobStatus.PENDING &&
          (job.attempts ?? 0) >= 1
        );
      }, 90_000);
      setAfterDerivativeInsertHook(undefined);
      await prisma.videoProcessingJob.updateMany({
        where: { videoId, status: VideoProcessingJobStatus.PENDING },
        data: { runAfter: new Date(Date.now() - 1000) },
      });
      const ready = await waitUntil(videoId, VideoProcessingStatus.READY, 120_000);
      expect(ready.files).toHaveLength(4);
      expect(ready.job.attempts).toBeGreaterThan(1);
      note('done rollback');
    });

    async function uploadOriginal(bytes: Buffer, title: string, actorToken = token): Promise<string> {
      const fingerprint = createHash('sha256').update(bytes).digest('hex');
      const response = await request(api.getHttpServer())
        .post('/api/videos')
        .set('Authorization', `Bearer ${actorToken}`)
        .set('Idempotency-Key', randomUUID())
        .send({
          title,
          declaredByteSize: String(bytes.length),
          mimeType: 'video/mp4',
          fileFingerprint: fingerprint,
        })
        .expect(201);
      const body = response.body as {
        videoId: string;
        sessionId: string;
        parts: { partNumber: number; url: string; contentLength: string }[];
      };
      videoIds.add(body.videoId);
      const session = await prisma.videoUploadSession.findUniqueOrThrow({
        where: { id: body.sessionId },
      });
      if (!session.storageKey.startsWith(`videos/${body.videoId}/original/`)) {
        throw new Error('Refusing a storage key outside the created video');
      }
      const etags = [];
      let offset = 0;
      for (const part of body.parts) {
        const length = Number(part.contentLength);
        const slice = bytes.subarray(offset, offset + length);
        etags.push({ partNumber: part.partNumber, etag: await putPart(part.url, slice) });
        offset += length;
      }
      await request(api.getHttpServer())
        .post(`/api/videos/${body.videoId}/uploads/${body.sessionId}/complete`)
        .set('Authorization', `Bearer ${actorToken}`)
        .send({ fileFingerprint: fingerprint, parts: etags })
        .expect(200);
      return body.videoId;
    }

    async function waitUntil(
      videoId: string,
      status: VideoProcessingStatus,
      timeoutMs: number,
    ): Promise<{
      job: {
        id: string;
        status: VideoProcessingJobStatus;
        attempts: number;
        permanent: boolean;
        lastErrorCode: string | null;
        lockedBy: string | null;
      };
      files: { kind: string; storageKey: string; byteSize: bigint; widthPx: number | null; heightPx: number | null; codec: string | null; bucket: string }[];
    }> {
      await waitFor(async () => {
        const video = await prisma.video.findUnique({ where: { id: videoId } });
        return video?.processingStatus === status;
      }, timeoutMs);
      const job = await prisma.videoProcessingJob.findFirstOrThrow({ where: { videoId } });
      const files = await prisma.videoFile.findMany({ where: { videoId } });
      return {
        job: {
          id: job.id,
          status: job.status,
          attempts: job.attempts,
          permanent: job.permanent,
          lastErrorCode: job.lastErrorCode,
          lockedBy: job.lockedBy,
        },
        files: files.map((file) => ({
          kind: file.kind,
          storageKey: file.storageKey,
          byteSize: file.byteSize,
          widthPx: file.widthPx,
          heightPx: file.heightPx,
          codec: file.codec,
          bucket: file.bucket,
        })),
      };
    }

    async function expectObjects(ready: {
      files: { kind: string; storageKey: string; byteSize: bigint; bucket: string }[];
    }): Promise<void> {
      for (const file of ready.files) {
        expect(file.bucket).toBe(DEV_VIDEO_BUCKET);
        const head = await storage.headObject({ storageKey: file.storageKey });
        expect(head.exists).toBe(true);
        if (head.exists) {
          expect(head.byteSize).toBe(Number(file.byteSize));
        }
      }
      const rendition = ready.files.find((file) => file.kind === 'RENDITION');
      const thumbnail = ready.files.find((file) => file.kind === 'THUMBNAIL');
      const poster = ready.files.find((file) => file.kind === 'POSTER');
      const probe = await probeObject(rendition?.storageKey ?? '');
      expect(probe).toContain('"codec_name": "h264"');
      expect(probe).toContain('"codec_name": "aac"');
      const thumb = await readObject(thumbnail?.storageKey ?? '');
      const posterBytes = await readObject(poster?.storageKey ?? '');
      expect(isWebp(thumb)).toBe(true);
      expect(isWebp(posterBytes)).toBe(true);
    }

    async function probeObject(storageKey: string): Promise<string> {
      const bytes = await readObject(storageKey);
      const file = path.join(tempRoot, `${randomUUID()}.mp4`);
      await writeFile(file, bytes);
      try {
        const result = await runProcess(ffprobe, [
          '-hide_banner',
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_streams',
          file,
        ]);
        return result.stdout;
      } finally {
        await rm(file, { force: true });
      }
    }

    async function readObject(storageKey: string): Promise<Buffer> {
      const object = await storage.getObject({ storageKey });
      const chunks: Buffer[] = [];
      for await (const chunk of object.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }
  },
);

function note(message: string): void {
  const file = process.env.PIPELINE_CASE_LOG;
  if (typeof file === 'string' && file.length > 0) {
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  }
}

function assertPipelineGuards(url: string): void {
  if (process.env.PIPELINE_TEST_CONFIRM !== PIPELINE_CONFIRM) {
    throw new Error('Refusing pipeline test without PIPELINE_TEST_CONFIRM');
  }
  if (process.env.R2_DEV_INTEGRATION !== R2_CONFIRMATION) {
    throw new Error('Refusing pipeline test without R2_DEV_INTEGRATION');
  }
  const identity = new URL(url);
  const host = identity.hostname.replace(/^\[|\]$/g, '');
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
    throw new Error('Refusing pipeline test: PostgreSQL host is not local');
  }
  const name = decodeURIComponent(identity.pathname.replace(/^\//, '')).toLowerCase();
  if (!name.includes('test') || name.includes('prod')) {
    throw new Error('Refusing pipeline test: database name is not a local test database');
  }
  const lowered = url.toLowerCase();
  if (lowered.includes('rlwy') || lowered.includes('railway') || lowered.includes('amazonaws')) {
    throw new Error('Refusing pipeline test: database URL looks remote');
  }
}

function readDevelopmentR2() {
  const file = parse(readFileSync(new URL('../../.env', import.meta.url)));
  const values: Record<string, string> = {};
  for (const field of [
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET',
    'R2_ENDPOINT',
  ]) {
    const fromShell = process.env[field];
    const value = typeof fromShell === 'string' && fromShell.length > 0 ? fromShell : file[field];
    if (typeof value === 'string') {
      values[field] = value;
    }
  }
  if (values.R2_BUCKET !== DEV_VIDEO_BUCKET || values.R2_BUCKET === PROD_VIDEO_BUCKET) {
    throw new Error('Refusing pipeline test: bucket must be pacificvido-dev-videos');
  }
  const validated = validateEnv({
    NODE_ENV: 'development',
    PORT: '3000',
    DATABASE_URL: 'postgresql://postgres@127.0.0.1:55432/pacificvido_api_unused',
    FRONTEND_URL: 'http://localhost:3001',
    EMAIL_FROM: 'noreply@example.com',
    EMAIL_PROVIDER: 'log',
    JWT_SECRET: 'test-jwt-signing-key-9f3c2a7b1e8d4c6f',
    ...values,
  });
  if (validated.r2 === null || validated.r2.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error('Refusing pipeline test: bucket must be pacificvido-dev-videos');
  }
  return validated.r2;
}

function findBinary(name: 'ffmpeg' | 'ffprobe'): string {
  const envName = name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  const fromEnv = process.env[envName];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  const root = path.resolve('tools/ffmpeg');
  const found: string[] = [];
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.toLowerCase() === `${name}.exe`) {
        found.push(full);
      }
    }
  };
  walk(root);
  const preferred = found.find((file) => file.includes(`${path.sep}bin${path.sep}`)) ?? found[0];
  if (preferred === undefined) {
    throw new Error(`${name} was not found under tools/ffmpeg`);
  }
  return preferred;
}

async function synthesize(options: {
  ffmpeg: string;
  size: string;
  audio: boolean;
}): Promise<Buffer> {
  const directory = await mkdtemp(path.join(tmpdir(), 'pv-source-'));
  const file = path.join(directory, 'source.mp4');
  try {
    const args = [
      '-hide_banner',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${options.size}:rate=30:duration=1`,
    ];
    if (options.audio) {
      args.push(
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=1000:sample_rate=48000:duration=1',
        '-shortest',
        '-c:a',
        'aac',
      );
    } else {
      args.push('-an');
    }
    args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mp4', file);
    await runProcess(options.ffmpeg, args);
    return await readFile(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function runProcess(executable: string, args: readonly string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) {
        resolve({ stdout: Buffer.concat(stdout).toString('utf8') });
        return;
      }
      reject(new Error(`exit ${code}`));
    });
  });
}

async function putPart(url: string, body: Buffer): Promise<string> {
  const response = await fetch(url, {
    method: 'PUT',
    body,
    headers: { 'content-length': String(body.byteLength) },
    redirect: 'manual',
  });
  if (response.status !== 200) {
    throw new Error(`part upload was not accepted (${response.status})`);
  }
  const etag = response.headers.get('etag');
  await response.arrayBuffer().catch(() => undefined);
  if (etag === null || etag.length === 0) {
    throw new Error('part upload did not return an etag');
  }
  return etag;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error('pipeline wait elapsed');
}

async function removeOwnedPrefix(
  storageClient: S3Client | undefined,
  prefix: string,
): Promise<{ objects: number; uploads: number; failures: number }> {
  if (
    storageClient === undefined ||
    !prefix.startsWith('videos/') ||
    prefix.split('/').length < 4
  ) {
    throw new Error('Refusing cleanup outside an owned video prefix');
  }
  let failures = 0;
  const objects = await listObjectKeys(storageClient, prefix);
  for (const key of objects) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    try {
      await storageClient.send(new DeleteObjectCommand({ Bucket: DEV_VIDEO_BUCKET, Key: key }));
    } catch {
      failures += 1;
    }
  }
  const uploads = await listUploads(storageClient, prefix);
  for (const upload of uploads) {
    try {
      await storageClient.send(
        new AbortMultipartUploadCommand({
          Bucket: DEV_VIDEO_BUCKET,
          Key: upload.key,
          UploadId: upload.uploadId,
        }),
      );
    } catch {
      failures += 1;
    }
  }
  return { objects: objects.length, uploads: uploads.length, failures };
}

async function countPrefix(
  storageClient: S3Client,
  prefix: string,
): Promise<{ objects: number; uploads: number }> {
  const objects = await listObjectKeys(storageClient, prefix);
  const uploads = await listUploads(storageClient, prefix);
  return { objects: objects.length, uploads: uploads.length };
}

async function listObjectKeys(storageClient: S3Client, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const output = await storageClient.send(
      new ListObjectsV2Command({
        Bucket: DEV_VIDEO_BUCKET,
        Prefix: prefix,
        ContinuationToken: token,
      }),
    );
    for (const object of output.Contents ?? []) {
      if (typeof object.Key === 'string' && object.Key.startsWith(prefix)) {
        keys.push(object.Key);
      }
    }
    if (output.IsTruncated !== true || output.NextContinuationToken === undefined) {
      return keys;
    }
    token = output.NextContinuationToken;
  }
  throw new Error('object list pagination did not finish');
}

async function listUploads(
  storageClient: S3Client,
  prefix: string,
): Promise<{ key: string; uploadId: string }[]> {
  const uploads: { key: string; uploadId: string }[] = [];
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const output = await storageClient.send(
      new ListMultipartUploadsCommand({
        Bucket: DEV_VIDEO_BUCKET,
        Prefix: prefix,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadIdMarker,
      }),
    );
    for (const upload of output.Uploads ?? []) {
      if (
        typeof upload.Key === 'string' &&
        upload.Key.startsWith(prefix) &&
        typeof upload.UploadId === 'string'
      ) {
        uploads.push({ key: upload.Key, uploadId: upload.UploadId });
      }
    }
    if (
      output.IsTruncated !== true ||
      output.NextKeyMarker === undefined ||
      output.NextUploadIdMarker === undefined
    ) {
      return uploads;
    }
    keyMarker = output.NextKeyMarker;
    uploadIdMarker = output.NextUploadIdMarker;
  }
  throw new Error('upload list pagination did not finish');
}

async function removePreviousRunObjects(
  databaseClient: PrismaClient,
  storageClient: S3Client,
): Promise<void> {
  const videos = await databaseClient.video.findMany({
    where: { owner: { email: { endsWith: EMAIL_SUFFIX } } },
    select: { id: true },
  });
  for (const video of videos) {
    for (const folder of ['original', 'renditions', 'thumbnails', 'posters'] as const) {
      const removed = await removeOwnedPrefix(
        storageClient,
        `videos/${video.id}/${folder}/`,
      );
      if (removed.failures !== 0) {
        throw new Error('owned pipeline objects from the previous run remain');
      }
    }
  }
}

async function cleanupUsers(databaseClient: PrismaClient): Promise<void> {
  const users = await databaseClient.user.findMany({
    where: { email: { endsWith: EMAIL_SUFFIX } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);
  if (ids.length === 0) {
    return;
  }
  await databaseClient.videoProcessingJob.deleteMany({
    where: { video: { ownerId: { in: ids } } },
  });
  await databaseClient.videoUploadSession.deleteMany({
    where: { initiatedById: { in: ids } },
  });
  await databaseClient.videoFile.deleteMany({
    where: { video: { ownerId: { in: ids } } },
  });
  await databaseClient.video.deleteMany({ where: { ownerId: { in: ids } } });
  await databaseClient.user.deleteMany({ where: { id: { in: ids } } });
}
