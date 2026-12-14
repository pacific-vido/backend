import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { API_GLOBAL_PREFIX } from '../src/common/constants.js';
import { configureHttp } from '../src/configure-http.js';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import {
  PrismaClient,
  RoomMemberRole,
  VideoFileKind,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
  VideoUploadSessionStatus,
} from '../src/generated/prisma/client.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import {
  ORIGINAL_BYTE_LIMIT,
  USER_ORIGINAL_QUOTA_BYTES,
} from '../src/modules/videos/domain/limits.js';
import { partContentLength } from '../src/modules/videos/domain/part-plan.js';
import {
  applyIntegrationSchema,
  resolveIntegrationDatabase,
} from './support/integration-database.js';
import { FakeObjectStorage } from './support/fake-object-storage.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@video-http.pacificvido.test';
const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';
const FINGERPRINT = 'cd'.repeat(32);

describe.skipIf(ready === undefined)('videos upload HTTP', () => {
  const url = ready?.url ?? '';
  let prisma: PrismaClient;
  let storage: FakeObjectStorage;
  let app: INestApplication<App>;
  let owner: Actor;
  let other: Actor;
  let editor: Actor;
  let viewer: Actor;
  let admin: Actor;
  let blocked: Actor;

  beforeAll(async () => {
    applyIntegrationSchema(url);
    const adapter = new PrismaPg({
      connectionString: url,
      connectionTimeoutMillis: 5_000,
    });
    prisma = new PrismaClient({ adapter });
    await prisma.$connect();
    await cleanup(prisma, true);
    storage = new FakeObjectStorage();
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
    owner = await actor(prisma, app, 'owner');
    other = await actor(prisma, app, 'other');
    editor = await actor(prisma, app, 'editor');
    viewer = await actor(prisma, app, 'viewer');
    admin = await actor(prisma, app, 'admin', 'SUPER_ADMIN');
    blocked = await actor(prisma, app, 'blocked');
  });

  afterEach(async () => {
    storage?.reset();
    if (prisma !== undefined) {
      await cleanup(prisma, false);
    }
  });

  afterAll(async () => {
    if (app !== undefined) {
      await app.close();
    }
    if (prisma !== undefined) {
      await cleanup(prisma, true);
      await prisma.$disconnect();
    }
  });

  it('rejects anonymous callers and hides another user video', async () => {
    const created = await createVideo(app, owner.token, 'Private');
    await request(app.getHttpServer()).get('/api/videos').expect(401);
    await request(app.getHttpServer())
      .post('/api/videos')
      .send(body('Anon'))
      .expect(401);
    await request(app.getHttpServer())
      .get(`/api/videos/${created.videoId}/uploads/${created.sessionId}`)
      .set('Authorization', `Bearer ${other.token}`)
      .expect(404)
      .expect((response) => {
        expect(response.body.code).toBe('NOT_FOUND');
        expect(JSON.stringify(response.body)).not.toContain(created.videoId);
      });
    await request(app.getHttpServer())
      .post(`/api/videos/${created.videoId}/uploads/${created.sessionId}/abort`)
      .set('Authorization', `Bearer ${other.token}`)
      .expect(404);
    const library = await request(app.getHttpServer())
      .get('/api/videos')
      .set('Authorization', `Bearer ${other.token}`)
      .expect(200);
    expect(library.body.items).toEqual([]);
    expect(library.body.pageInfo).toEqual({
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 0,
    });
    expect(library.headers['cache-control']).toBe('no-store');
  });

  it('lets an owner upload, resume, and complete once', async () => {
    const created = await createVideo(app, owner.token, 'Lesson');
    expect(created.statusCode).toBe(201);
    expect(created.body).toMatchObject({
      status: 'OPEN',
      processingStatus: 'UPLOADING',
      partCount: 1,
      failureCode: null,
    });
    expect(created.body.parts).toHaveLength(1);
    expect(JSON.stringify(created.body)).not.toMatch(/uploadId|storageKey/);
    expect(created.headers['cache-control']).toBe('no-store');
    await stage(prisma, storage, created.body.sessionId);

    const resumed = await request(app.getHttpServer())
      .get(`/api/videos/${created.body.videoId}/uploads/${created.body.sessionId}`)
      .query({ fileFingerprint: FINGERPRINT })
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(resumed.body).toMatchObject({
      sessionId: created.body.sessionId,
      status: 'OPEN',
      resumable: true,
      confirmedParts: [{ partNumber: 1, etag: '"etag-1"', size: '65536' }],
      confirmedByteSize: '65536',
      progress: '1.0000',
    });
    expect(JSON.stringify(resumed.body)).not.toMatch(/uploadId|storageKey|bucket/);

    const wrongFile = await request(app.getHttpServer())
      .get(`/api/videos/${created.body.videoId}/uploads/${created.body.sessionId}`)
      .query({ fileFingerprint: 'ab'.repeat(32) })
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(wrongFile.body.resumable).toBe(false);
    expect(wrongFile.body.confirmedParts).toEqual([]);

    await request(app.getHttpServer())
      .post(
        `/api/videos/${created.body.videoId}/uploads/${created.body.sessionId}/complete`,
      )
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        fileFingerprint: FINGERPRINT,
        parts: [{ partNumber: 1, etag: '"wrong"' }],
      })
      .expect(409)
      .expect((response) => {
        expect(response.body.code).toBe('CONFLICT');
      });

    const completed = await request(app.getHttpServer())
      .post(
        `/api/videos/${created.body.videoId}/uploads/${created.body.sessionId}/complete`,
      )
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        fileFingerprint: FINGERPRINT,
        parts: [{ partNumber: 1, etag: '"etag-1"' }],
      })
      .expect(200);
    expect(completed.body).toMatchObject({
      status: 'COMPLETED',
      processingStatus: 'PROCESSING',
      failureCode: null,
    });
    const repeated = await request(app.getHttpServer())
      .post(
        `/api/videos/${created.body.videoId}/uploads/${created.body.sessionId}/complete`,
      )
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        fileFingerprint: FINGERPRINT,
        parts: [{ partNumber: 1, etag: '"etag-1"' }],
      })
      .expect(200);
    expect(repeated.body.status).toBe('COMPLETED');
    expect(
      await prisma.videoFile.count({
        where: { videoId: created.body.videoId, kind: VideoFileKind.ORIGINAL },
      }),
    ).toBe(1);
    expect(
      await prisma.videoProcessingJob.count({
        where: {
          videoId: created.body.videoId,
          status: VideoProcessingJobStatus.PENDING,
        },
      }),
    ).toBe(1);
    const listed = await request(app.getHttpServer())
      .get('/api/videos')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(listed.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          videoId: created.body.videoId,
          visibility: 'PRIVATE',
          processingStatus: 'PROCESSING',
          byteSize: '65536',
        }),
      ]),
    );
  });

  it('places a video for an editor and refuses a viewer or a super admin stranger', async () => {
    const room = await prisma.room.create({
      data: { ownerId: owner.id, title: 'Class', description: '' },
      select: { id: true },
    });
    await prisma.roomMember.createMany({
      data: [
        { roomId: room.id, userId: editor.id, role: RoomMemberRole.EDITOR },
        { roomId: room.id, userId: viewer.id, role: RoomMemberRole.VIEWER },
      ],
    });
    const owned = await createVideo(app, owner.token, 'Owner cut', room.id);
    const edited = await createVideo(app, editor.token, 'Editor cut', room.id);
    expect(owned.statusCode).toBe(201);
    expect(edited.statusCode).toBe(201);
    expect(
      await prisma.roomVideo.count({
        where: { roomId: room.id, videoId: { in: [owned.body.videoId, edited.body.videoId] } },
      }),
    ).toBe(2);

    await request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${viewer.token}`)
      .set('Idempotency-Key', randomUUID())
      .send(body('Viewer cut', room.id))
      .expect(403)
      .expect((response) => {
        expect(response.body.code).toBe('FORBIDDEN');
      });
    await request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${admin.token}`)
      .set('Idempotency-Key', randomUUID())
      .send(body('Admin cut', room.id))
      .expect(404)
      .expect((response) => {
        expect(response.body.code).toBe('NOT_FOUND');
      });
    expect(await prisma.video.count({ where: { ownerId: viewer.id } })).toBe(0);
    expect(await prisma.video.count({ where: { ownerId: admin.id } })).toBe(0);
  });

  it('rejects a disabled user, a bad DTO, and quota or session limits', async () => {
    await prisma.user.update({
      where: { id: blocked.id },
      data: { disabledAt: new Date() },
    });
    await request(app.getHttpServer())
      .get('/api/videos')
      .set('Authorization', `Bearer ${blocked.token}`)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${owner.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ ...body('Bad'), ownerId: owner.id, mimeType: 'text/plain' })
      .expect(400);
    await request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${owner.token}`)
      .send(body('No key'))
      .expect(400)
      .expect((response) => {
        expect(response.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      });
    await request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${owner.token}`)
      .set('Idempotency-Key', randomUUID())
      .send(body('Huge', undefined, (ORIGINAL_BYTE_LIMIT + 1n).toString()))
      .expect(400)
      .expect((response) => {
        expect(response.body.code).toBe('VALIDATION');
      });

    const key = randomUUID();
    const first = await createVideo(app, owner.token, 'Same', undefined, key);
    const replay = await createVideo(app, owner.token, 'Same', undefined, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.body.videoId).toBe(first.body.videoId);
    expect(replay.body.sessionId).toBe(first.body.sessionId);
    await request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${owner.token}`)
      .set('Idempotency-Key', key)
      .send(body('Different'))
      .expect(409)
      .expect((response) => {
        expect(response.body.code).toBe('IDEMPOTENCY_CONFLICT');
      });

    await createVideo(app, owner.token, 'Second active');
    await request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${owner.token}`)
      .set('Idempotency-Key', randomUUID())
      .send(body('Third active'))
      .expect(409)
      .expect((response) => {
        expect(response.body.code).toBe('UPLOAD_LIMIT');
      });

    await cleanup(prisma, false);
    const stored = await prisma.video.create({
      data: { ownerId: owner.id, title: 'Stored', description: '' },
      select: { id: true },
    });
    await prisma.videoFile.create({
      data: {
        videoId: stored.id,
        kind: VideoFileKind.ORIGINAL,
        bucket: 'pacificvido-dev-videos',
        storageKey: `videos/${stored.id}/original/${randomUUID()}`,
        byteSize: USER_ORIGINAL_QUOTA_BYTES - 100n,
        mimeType: 'video/mp4',
      },
    });
    await request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${owner.token}`)
      .set('Idempotency-Key', randomUUID())
      .send(body('Over quota', undefined, '1000'))
      .expect(409)
      .expect((response) => {
        expect(response.body.code).toBe('QUOTA_EXCEEDED');
      });
  });

  it('aborts an open upload and rate limits part URLs', async () => {
    const created = await createVideo(app, other.token, 'Stop');
    const aborted = await request(app.getHttpServer())
      .post(
        `/api/videos/${created.body.videoId}/uploads/${created.body.sessionId}/abort`,
      )
      .set('Authorization', `Bearer ${other.token}`)
      .expect(200);
    expect(aborted.body).toMatchObject({
      status: 'ABORTED',
      processingStatus: 'FAILED',
    });
    const row = await prisma.video.findUniqueOrThrow({
      where: { id: created.body.videoId },
    });
    expect(row.processingStatus).toBe(VideoProcessingStatus.FAILED);
    expect(
      await prisma.videoUploadSession.findUniqueOrThrow({
        where: { id: created.body.sessionId },
      }),
    ).toMatchObject({ status: VideoUploadSessionStatus.ABORTED });

    const limited = await createVideo(app, other.token, 'Parts');
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await request(app.getHttpServer())
        .post(
          `/api/videos/${limited.body.videoId}/uploads/${limited.body.sessionId}/parts`,
        )
        .set('Authorization', `Bearer ${other.token}`)
        .send({ partNumbers: [1], fileFingerprint: FINGERPRINT })
        .expect(200);
    }
    await request(app.getHttpServer())
      .post(
        `/api/videos/${limited.body.videoId}/uploads/${limited.body.sessionId}/parts`,
      )
      .set('Authorization', `Bearer ${other.token}`)
      .send({ partNumbers: [1], fileFingerprint: FINGERPRINT })
      .expect(429)
      .expect((response) => {
        expect(response.body.code).toBe('RATE_LIMITED');
      });
  });

  it('lists the library when object storage is switched off', async () => {
    storage.enabled = false;
    try {
      const listed = await request(app.getHttpServer())
        .get('/api/videos')
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(listed.body.pageInfo.page).toBe(1);
      await request(app.getHttpServer())
        .post('/api/videos')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', randomUUID())
        .send(body('Offline'))
        .expect(503)
        .expect((response) => {
          expect(response.body.code).toBe('STORAGE_NOT_CONFIGURED');
        });
    } finally {
      storage.enabled = true;
    }
  });
});

interface Actor {
  id: string;
  token: string;
}

interface Created {
  statusCode: number;
  headers: Record<string, string>;
  body: {
    videoId: string;
    sessionId: string;
    status: string;
    processingStatus: string;
    partCount: number;
    failureCode: string | null;
    parts: { partNumber: number; url: string; contentLength: string }[];
  };
}

function body(title: string, roomId?: string, declaredByteSize = '65536') {
  return {
    title,
    declaredByteSize,
    mimeType: 'video/mp4',
    fileFingerprint: FINGERPRINT,
    ...(roomId === undefined ? {} : { roomId }),
  };
}

async function actor(
  prisma: PrismaClient,
  app: INestApplication<App>,
  name: string,
  globalRole: 'USER' | 'SUPER_ADMIN' = 'USER',
): Promise<Actor> {
  const email = `${name}-${randomUUID()}${EMAIL_SUFFIX}`;
  const created = await prisma.user.create({
    data: {
      email,
      displayName: name,
      passwordHash: PASSWORD_HASH,
      emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
      globalRole,
    },
    select: { id: true },
  });
  const response = await request(app.getHttpServer())
    .post('/api/auth/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  return { id: created.id, token: response.body.accessToken as string };
}

async function createVideo(
  app: INestApplication<App>,
  token: string,
  title: string,
  roomId?: string,
  idempotencyKey = randomUUID(),
): Promise<Created> {
  const response = await request(app.getHttpServer())
    .post('/api/videos')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', idempotencyKey)
    .send(body(title, roomId));
  expect([200, 201]).toContain(response.status);
  return {
    statusCode: response.status,
    headers: response.headers as Record<string, string>,
    body: response.body as Created['body'],
  };
}

async function stage(
  prisma: PrismaClient,
  storage: FakeObjectStorage,
  sessionId: string,
): Promise<void> {
  const session = await prisma.videoUploadSession.findUniqueOrThrow({
    where: { id: sessionId },
  });
  const plan = {
    partSizeBytes: session.partSizeBytes,
    partCount: session.partCount,
  };
  for (let partNumber = 1; partNumber <= session.partCount; partNumber += 1) {
    const size = partContentLength(plan, session.declaredByteSize, partNumber);
    if (size === undefined) {
      throw new Error('part length was not planned');
    }
    storage.putPart(session.storageKey, partNumber, size);
  }
}

async function cleanup(prisma: PrismaClient, usersToo: boolean): Promise<void> {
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
  await prisma.roomVideo.deleteMany({
    where: { OR: [{ addedById: { in: ids } }, { video: { ownerId: { in: ids } } }] },
  });
  await prisma.videoFile.deleteMany({
    where: { video: { ownerId: { in: ids } } },
  });
  await prisma.video.deleteMany({ where: { ownerId: { in: ids } } });
  await prisma.roomMember.deleteMany({ where: { userId: { in: ids } } });
  await prisma.room.deleteMany({ where: { ownerId: { in: ids } } });
  if (usersToo) {
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
}
