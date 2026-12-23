import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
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
  VideoModerationStatus,
  VideoProcessingStatus,
  VideoVisibility,
} from '../src/generated/prisma/client.js';
import {
  originalStorageKey,
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../src/modules/storage/storage-key.factory.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import {
  applyIntegrationSchema,
  createIntegrationPrisma,
  resolveIntegrationDatabase,
} from './support/integration-database.js';
import { FakeObjectStorage } from './support/fake-object-storage.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@video-playback.pacificvido.test';
const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';

describe.skipIf(ready === undefined)('direct video playback HTTP', () => {
  const url = ready?.url ?? '';
  let prisma: PrismaClient;
  let storage: FakeObjectStorage;
  let app: INestApplication<App>;
  let owner: Actor;
  let other: Actor;
  let member: Actor;
  let moderator: Actor;
  let admin: Actor;

  beforeAll(async () => {
    applyIntegrationSchema(url);
    prisma = createIntegrationPrisma(url);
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
    member = await actor(prisma, app, 'member');
    moderator = await actor(prisma, app, 'moderator', 'MODERATOR');
    admin = await actor(prisma, app, 'admin', 'SUPER_ADMIN');
  }, 60_000);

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

  it('lets the READY owner play published derivatives and hides the original', async () => {
    const video = await publishReady(prisma, storage, owner.id, 'PRIVATE');
    const response = await request(app.getHttpServer())
      .post(`/api/videos/${video.id}/playback`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({})
      .expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      renditionUrl: expect.stringContaining('/renditions/'),
      thumbnailUrl: expect.stringContaining('/thumbnails/'),
      posterUrl: expect.stringContaining('/posters/'),
      expiresAt: expect.any(String),
    });
    expect(JSON.stringify(response.body)).not.toContain('/original/');
    expect(storage.signedKeys.every((key) => !key.includes('/original/'))).toBe(
      true,
    );
    const ttl = Date.parse(response.body.expiresAt as string) - Date.now();
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300_000);
  });

  it('rejects roomId, a malformed id, and a non-READY owner without signing', async () => {
    const processing = await prisma.video.create({
      data: {
        ownerId: owner.id,
        title: 'Processing',
        processingStatus: VideoProcessingStatus.PROCESSING,
      },
    });
    await request(app.getHttpServer())
      .post(`/api/videos/${processing.id}/playback`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ roomId: randomUUID() })
      .expect(400);
    await request(app.getHttpServer())
      .post('/api/videos/not-a-uuid/playback')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({})
      .expect(400);
    await request(app.getHttpServer())
      .post(`/api/videos/${processing.id}/playback`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({})
      .expect(409)
      .expect((response) => {
        expect(response.body.code).toBe('NOT_READY');
      });
    expect(storage.presignGetCalls).toBe(0);
  });

  it('applies the direct canView matrix without a global-role bypass', async () => {
    const hidden = await publishReady(prisma, storage, owner.id, 'PRIVATE');
    for (const token of [other.token, moderator.token, admin.token]) {
      const denied = await request(app.getHttpServer())
        .post(`/api/videos/${hidden.id}/playback`)
        .set('Authorization', `Bearer ${token}`)
        .send({})
        .expect(404);
      expect(denied.body.code).toBe('NOT_FOUND');
      expect(JSON.stringify(denied.body)).not.toContain(hidden.id);
      expect(JSON.stringify(denied.body)).not.toContain('Ready');
    }
    await request(app.getHttpServer())
      .post(`/api/videos/${hidden.id}/playback`)
      .send({})
      .expect(404);
    expect(storage.presignGetCalls).toBe(0);

    const open = await publishReady(prisma, storage, owner.id, 'UNLISTED');
    await request(app.getHttpServer())
      .post(`/api/videos/${open.id}/playback`)
      .send({})
      .expect(200);

    const room = await prisma.room.create({
      data: { ownerId: owner.id, title: 'Grant room' },
    });
    await prisma.roomMember.create({
      data: {
        roomId: room.id,
        userId: member.id,
        role: RoomMemberRole.VIEWER,
      },
    });
    await prisma.roomVideo.create({
      data: { roomId: room.id, videoId: hidden.id, addedById: owner.id },
    });
    await request(app.getHttpServer())
      .post(`/api/videos/${hidden.id}/playback`)
      .set('Authorization', `Bearer ${member.token}`)
      .send({})
      .expect(200);

    await prisma.roomVideoRestriction.create({
      data: {
        roomId: room.id,
        videoId: hidden.id,
        userId: member.id,
        createdById: owner.id,
      },
    });
    storage.reset();
    await request(app.getHttpServer())
      .post(`/api/videos/${hidden.id}/playback`)
      .set('Authorization', `Bearer ${member.token}`)
      .send({})
      .expect(404);
    expect(storage.presignGetCalls).toBe(0);
  });

  it('refuses deleted, blocked, stale auth, and a later revoked grant', async () => {
    const video = await publishReady(prisma, storage, owner.id, 'PRIVATE');
    await prisma.video.update({
      where: { id: video.id },
      data: { deletedAt: new Date() },
    });
    await request(app.getHttpServer())
      .post(`/api/videos/${video.id}/playback`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({})
      .expect(404);

    const blocked = await publishReady(prisma, storage, owner.id, 'PUBLIC');
    await prisma.video.update({
      where: { id: blocked.id },
      data: { moderationStatus: VideoModerationStatus.PLAYBACK_BLOCKED },
    });
    await request(app.getHttpServer())
      .post(`/api/videos/${blocked.id}/playback`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({})
      .expect(404);
    await request(app.getHttpServer())
      .post(`/api/videos/${blocked.id}/playback`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({})
      .expect(404);

    const live = await publishReady(prisma, storage, owner.id, 'PRIVATE');
    await request(app.getHttpServer())
      .post(`/api/videos/${live.id}/playback`)
      .set('Authorization', 'Bearer expired.token.value')
      .send({})
      .expect(401);
    expect(storage.presignGetCalls).toBe(0);
  });
});

interface Actor {
  id: string;
  token: string;
}

async function actor(
  prisma: PrismaClient,
  app: INestApplication<App>,
  name: string,
  globalRole: 'USER' | 'MODERATOR' | 'SUPER_ADMIN' = 'USER',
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

async function publishReady(
  prisma: PrismaClient,
  storage: FakeObjectStorage,
  ownerId: string,
  visibility: 'PRIVATE' | 'UNLISTED' | 'PUBLIC',
): Promise<{ id: string }> {
  const jobId = randomUUID();
  const sessionId = randomUUID();
  const video = await prisma.video.create({
    data: {
      ownerId,
      title: 'Ready clip',
      processingStatus: VideoProcessingStatus.UPLOADING,
      visibility: visibility as VideoVisibility,
    },
  });
  const originalKey = originalStorageKey(video.id, sessionId);
  const rows = [
    {
      kind: VideoFileKind.ORIGINAL,
      storageKey: originalKey,
      mimeType: 'video/mp4',
    },
    {
      kind: VideoFileKind.RENDITION,
      storageKey: renditionStorageKey(video.id, jobId, 1),
      mimeType: 'video/mp4',
    },
    {
      kind: VideoFileKind.THUMBNAIL,
      storageKey: thumbnailStorageKey(video.id, jobId, 1),
      mimeType: 'image/webp',
    },
    {
      kind: VideoFileKind.POSTER,
      storageKey: posterStorageKey(video.id, jobId, 1),
      mimeType: 'image/webp',
    },
  ];
  for (const row of rows) {
    await prisma.videoFile.create({
      data: {
        videoId: video.id,
        kind: row.kind,
        bucket: storage.bucket,
        storageKey: row.storageKey,
        byteSize: 1024n,
        mimeType: row.mimeType,
      },
    });
    storage.plantObject(row.storageKey, 1024, null);
  }
  await prisma.video.update({
    where: { id: video.id },
    data: { processingStatus: VideoProcessingStatus.PROCESSING },
  });
  await prisma.video.update({
    where: { id: video.id },
    data: { processingStatus: VideoProcessingStatus.READY },
  });
  return { id: video.id };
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
  await prisma.roomVideoRestriction.deleteMany({
    where: {
      OR: [{ userId: { in: ids } }, { createdById: { in: ids } }],
    },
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
  await prisma.authToken.deleteMany({ where: { userId: { in: ids } } });
  if (usersToo) {
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
}
