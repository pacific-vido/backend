import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { API_GLOBAL_PREFIX } from '../../src/common/constants.js';
import { validateEnv } from '../../src/config/env.validation.js';
import { configureHttp } from '../../src/configure-http.js';
import { PrismaService } from '../../src/database/prisma.service.js';
import {
  PrismaClient,
  VideoFileKind,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
  VideoUploadSessionStatus,
} from '../../src/generated/prisma/client.js';
import {
  DEV_VIDEO_BUCKET,
  PROD_VIDEO_BUCKET,
} from '../../src/modules/storage/storage.constants.js';
import { createObjectStorage } from '../../src/modules/storage/storage.module.js';
import { StorageService } from '../../src/modules/storage/storage.service.js';
import {
  setBeforeUploadFinalizeHook,
  UploadFinalizeInterrupted,
} from '../../src/modules/videos/upload-test-hooks.js';
import {
  applyIntegrationSchema,
  resolveIntegrationDatabase,
} from '../support/integration-database.js';

const R2_CONFIRMATION = 'confirm-pacificvido-dev-videos';
const EMAIL_SUFFIX = '@video-pipeline.pacificvido.test';
const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';
const PART_BYTES = 16 * 1024 * 1024;
const LAST_PART_BYTES = 4096;

const database = resolveIntegrationDatabase();
const optedIn = process.env.R2_DEV_INTEGRATION === R2_CONFIRMATION;

describe.skipIf(database.status !== 'ready' || !optedIn)(
  'development R2 upload pipeline',
  () => {
    const url = database.status === 'ready' ? database.url : '';
    const videoIds = new Set<string>();
    let prisma: PrismaClient;
    let storage: StorageService;
    let client: S3Client;
    let app: INestApplication<App>;
    let token = '';
    let userId = '';
    const cleanupNotes: string[] = [];

    beforeAll(async () => {
      assertPipelineGuards(url);
      applyIntegrationSchema(url);
      process.env.NODE_ENV = 'test';
      process.env.UPLOAD_SWEEPER = 'off';
      const r2 = readDevelopmentR2();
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
      process.env.DATABASE_URL = url;
      process.env.FRONTEND_URL = 'http://localhost:3001';
      process.env.EMAIL_FROM = 'noreply@example.com';
      process.env.EMAIL_PROVIDER = 'log';
      process.env.JWT_SECRET = 'test-jwt-signing-key-9f3c2a7b1e8d4c6f';
      const { AppModule } = await import('../../src/app.module.js');
      const adapter = new PrismaPg({
        connectionString: url,
        connectionTimeoutMillis: 5_000,
      });
      prisma = new PrismaClient({ adapter });
      await prisma.$connect();
      await cleanupUsers(prisma);
      const opened = createObjectStorage(r2, { logger: { warn() {} } });
      storage = opened.service;
      client = opened.client;
      const moduleFixture = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(StorageService)
        .useValue(storage)
        .compile();
      app = moduleFixture.createNestApplication();
      configureHttp(app);
      app.setGlobalPrefix(API_GLOBAL_PREFIX);
      await app.init();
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
      const login = await request(app.getHttpServer())
        .post('/api/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);
      token = login.body.accessToken as string;
    });

    afterEach(async () => {
      setBeforeUploadFinalizeHook(undefined);
      if (prisma !== undefined && userId !== '') {
        await prisma.videoProcessingJob.deleteMany({
          where: { video: { ownerId: userId } },
        });
        await prisma.videoUploadSession.deleteMany({
          where: { initiatedById: userId },
        });
        await prisma.videoFile.deleteMany({
          where: { video: { ownerId: userId } },
        });
        await prisma.video.deleteMany({ where: { ownerId: userId } });
      }
    });

    afterAll(async () => {
      setBeforeUploadFinalizeHook(undefined);
      try {
        for (const videoId of videoIds) {
          const prefix = `videos/${videoId}/original/`;
          const removed = await removeOwnedPrefix(client, prefix);
          cleanupNotes.push(
            `${prefix} objects ${removed.objects}, uploads ${removed.uploads}, failures ${removed.failures}`,
          );
          const left = await countPrefix(client, prefix);
          if (left.objects !== 0 || left.uploads !== 0 || removed.failures !== 0) {
            throw new Error(
              `owned prefix remains: objects ${left.objects}, uploads ${left.uploads}, failures ${removed.failures}`,
            );
          }
        }
      } finally {
        if (prisma !== undefined) {
          await cleanupUsers(prisma);
          await prisma.$disconnect();
        }
        if (app !== undefined) {
          await app.close();
        }
        delete process.env.DATABASE_URL;
      }
      if (cleanupNotes.length > 0) {
        console.log(`PV-VIDEO-007 cleanup ${cleanupNotes.join('; ')}`);
      }
    });

    it('uploads a small synthetic object and keeps a single original and job', async () => {
      const bytes = Buffer.alloc(2048, 0x11);
      const created = await uploadOriginal(bytes, 'Small synthetic');
      const head = await storage.headObject({ storageKey: created.storageKey });
      expect(head.exists).toBe(true);
      expect(head.byteSize).toBe(bytes.length);
      await expectSingleProcessing(created.videoId, bytes.length);
      const repeated = await complete(created, created.etags);
      expect(repeated.body).toMatchObject({
        status: 'COMPLETED',
        processingStatus: 'PROCESSING',
      });
      await expectSingleProcessing(created.videoId, bytes.length);
      expect(created.processingStatus).not.toBe('READY');
    });

    it('uploads a 16 MiB part and a smaller final part', async () => {
      const bytes = Buffer.alloc(PART_BYTES + LAST_PART_BYTES, 0x5a);
      const created = await uploadOriginal(bytes, 'Multipart synthetic');
      expect(created.partLengths).toEqual([
        String(PART_BYTES),
        String(LAST_PART_BYTES),
      ]);
      const head = await storage.headObject({ storageKey: created.storageKey });
      expect(head.exists).toBe(true);
      expect(head.byteSize).toBe(PART_BYTES + LAST_PART_BYTES);
      await expectSingleProcessing(created.videoId, bytes.length);
    });

    it('registers the original after R2 complete when the final database transaction fails', async () => {
      const bytes = Buffer.alloc(1024, 0x22);
      const created = await startUpload(bytes, 'Interrupted synthetic');
      setBeforeUploadFinalizeHook(() => {
        throw new UploadFinalizeInterrupted();
      });
      const failed = await request(app.getHttpServer())
        .post(`/api/videos/${created.videoId}/uploads/${created.sessionId}/complete`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          fileFingerprint: created.fingerprint,
          parts: created.etags,
        });
      expect(failed.status).toBe(503);
      setBeforeUploadFinalizeHook(undefined);
      const session = await prisma.videoUploadSession.findUniqueOrThrow({
        where: { id: created.sessionId },
      });
      expect(session.status).toBe(VideoUploadSessionStatus.COMPLETING);
      expect(
        await prisma.videoFile.count({
          where: { videoId: created.videoId, kind: VideoFileKind.ORIGINAL },
        }),
      ).toBe(0);
      const head = await storage.headObject({ storageKey: created.storageKey });
      expect(head.exists).toBe(true);
      expect(head.byteSize).toBe(bytes.length);
      await prisma.videoUploadSession.update({
        where: { id: created.sessionId },
        data: { leaseUntil: new Date(session.createdAt.getTime() + 1) },
      });
      const recovered = await complete(created, created.etags);
      expect(recovered.body).toMatchObject({
        status: 'COMPLETED',
        processingStatus: 'PROCESSING',
      });
      await expectSingleProcessing(created.videoId, bytes.length);
    });

    async function uploadOriginal(bytes: Buffer, title: string): Promise<Uploaded> {
      const created = await startUpload(bytes, title);
      const finished = await complete(created, created.etags);
      expect(finished.body.processingStatus).toBe('PROCESSING');
      return { ...created, processingStatus: finished.body.processingStatus as string };
    }

    async function startUpload(bytes: Buffer, title: string): Promise<Uploaded> {
      const fingerprint = createHash('sha256').update(bytes).digest('hex');
      const response = await request(app.getHttpServer())
        .post('/api/videos')
        .set('Authorization', `Bearer ${token}`)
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
        status: string;
        partCount: number;
        parts: { partNumber: number; url: string; contentLength: string }[];
      };
      videoIds.add(body.videoId);
      expect(body.status).toBe('OPEN');
      expect(body).not.toHaveProperty('uploadId');
      expect(body).not.toHaveProperty('storageKey');
      expect(body).not.toHaveProperty('bucket');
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
        if (slice.length !== length) {
          throw new Error('part length does not match the planned slice');
        }
        etags.push({
          partNumber: part.partNumber,
          etag: await putPart(part.url, slice),
        });
        offset += length;
      }
      expect(offset).toBe(bytes.length);
      const resumed = await request(app.getHttpServer())
        .get(`/api/videos/${body.videoId}/uploads/${body.sessionId}`)
        .query({ fileFingerprint: fingerprint })
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(resumed.body.confirmedParts).toHaveLength(body.partCount);
      expect(resumed.body.resumable).toBe(true);
      expect(resumed.body).not.toHaveProperty('uploadId');
      expect(resumed.body).not.toHaveProperty('storageKey');
      expect(resumed.body).not.toHaveProperty('bucket');
      return {
        videoId: body.videoId,
        sessionId: body.sessionId,
        storageKey: session.storageKey,
        fingerprint,
        etags,
        partLengths: body.parts.map((part) => part.contentLength),
        processingStatus: 'UPLOADING',
      };
    }

    async function complete(
      created: Uploaded,
      parts: { partNumber: number; etag: string }[],
    ) {
      return request(app.getHttpServer())
        .post(`/api/videos/${created.videoId}/uploads/${created.sessionId}/complete`)
        .set('Authorization', `Bearer ${token}`)
        .send({ fileFingerprint: created.fingerprint, parts })
        .expect(200);
    }

    async function expectSingleProcessing(videoId: string, byteSize: number): Promise<void> {
      const video = await prisma.video.findUniqueOrThrow({ where: { id: videoId } });
      expect(video.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
      expect(video.ownerId).toBe(userId);
      const files = await prisma.videoFile.findMany({
        where: { videoId, kind: VideoFileKind.ORIGINAL },
      });
      expect(files).toHaveLength(1);
      expect(files[0]?.byteSize).toBe(BigInt(byteSize));
      expect(files[0]?.bucket).toBe(DEV_VIDEO_BUCKET);
      const jobs = await prisma.videoProcessingJob.findMany({ where: { videoId } });
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.status).toBe(VideoProcessingJobStatus.PENDING);
    }
  },
);

interface Uploaded {
  videoId: string;
  sessionId: string;
  storageKey: string;
  fingerprint: string;
  etags: { partNumber: number; etag: string }[];
  partLengths: string[];
  processingStatus: string;
}

function assertPipelineGuards(url: string): void {
  if (process.env.R2_DEV_INTEGRATION !== R2_CONFIRMATION) {
    throw new Error(
      'Refusing R2 upload pipeline without R2_DEV_INTEGRATION=confirm-pacificvido-dev-videos',
    );
  }
  const identity = new URL(url);
  const host = identity.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && host !== '::1') {
    throw new Error('Refusing R2 upload pipeline: PostgreSQL host is not local');
  }
  const name = decodeURIComponent(identity.pathname.replace(/^\//, ''));
  if (!name.includes('test') || name.toLowerCase().includes('prod')) {
    throw new Error('Refusing R2 upload pipeline: database name is not a local test database');
  }
  const lowered = url.toLowerCase();
  if (
    lowered.includes('rlwy') ||
    lowered.includes('railway') ||
    lowered.includes('amazonaws')
  ) {
    throw new Error('Refusing R2 upload pipeline: database URL looks remote');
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
    const value =
      typeof fromShell === 'string' && fromShell.length > 0 ? fromShell : file[field];
    if (typeof value === 'string') {
      values[field] = value;
    }
  }
  if (values.R2_BUCKET !== DEV_VIDEO_BUCKET || values.R2_BUCKET === PROD_VIDEO_BUCKET) {
    throw new Error('Refusing R2 upload pipeline: bucket must be pacificvido-dev-videos');
  }
  const validated = validateEnv({
    NODE_ENV: 'development',
    PORT: '3000',
    DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/not_used',
    FRONTEND_URL: 'http://localhost:3001',
    EMAIL_FROM: 'noreply@example.com',
    EMAIL_PROVIDER: 'log',
    JWT_SECRET: 'test-jwt-signing-key-9f3c2a7b1e8d4c6f',
    ...values,
  });
  if (validated.r2 === null || validated.r2.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error('Refusing R2 upload pipeline: bucket must be pacificvido-dev-videos');
  }
  return validated.r2;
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

async function removeOwnedPrefix(
  client: S3Client | undefined,
  prefix: string,
): Promise<{ objects: number; uploads: number; failures: number }> {
  if (client === undefined || !prefix.startsWith('videos/') || !prefix.includes('/original/')) {
    throw new Error('Refusing cleanup outside an owned original prefix');
  }
  let failures = 0;
  const objects = await listObjectKeys(client, prefix);
  for (const key of objects) {
    try {
      await client.send(
        new DeleteObjectCommand({ Bucket: DEV_VIDEO_BUCKET, Key: key }),
      );
    } catch (error: unknown) {
      failures += 1;
      cleanupFailure('delete', error);
    }
  }
  const uploads = await listUploads(client, prefix);
  for (const upload of uploads) {
    try {
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: DEV_VIDEO_BUCKET,
          Key: upload.key,
          UploadId: upload.uploadId,
        }),
      );
    } catch (error: unknown) {
      failures += 1;
      cleanupFailure('abort', error);
    }
  }
  return { objects: objects.length, uploads: uploads.length, failures };
}

function cleanupFailure(action: string, error: unknown): void {
  const name = error instanceof Error ? error.name : 'Error';
  console.log(`PV-VIDEO-007 cleanup ${action} failed (${name})`);
}

async function countPrefix(
  client: S3Client,
  prefix: string,
): Promise<{ objects: number; uploads: number }> {
  const objects = await listObjectKeys(client, prefix);
  const uploads = await listUploads(client, prefix);
  return { objects: objects.length, uploads: uploads.length };
}

async function listObjectKeys(client: S3Client, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const output = await client.send(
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
  client: S3Client,
  prefix: string,
): Promise<{ key: string; uploadId: string }[]> {
  const uploads: { key: string; uploadId: string }[] = [];
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const output = await client.send(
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

async function cleanupUsers(prisma: PrismaClient): Promise<void> {
  const users = await prisma.user.findMany({
    where: { email: { endsWith: EMAIL_SUFFIX } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);
  if (ids.length === 0) {
    return;
  }
  await prisma.videoProcessingJob.deleteMany({
    where: { video: { ownerId: { in: ids } } },
  });
  await prisma.videoUploadSession.deleteMany({
    where: { initiatedById: { in: ids } },
  });
  await prisma.videoFile.deleteMany({
    where: { video: { ownerId: { in: ids } } },
  });
  await prisma.video.deleteMany({ where: { ownerId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}
