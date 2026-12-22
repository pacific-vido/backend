import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  RoomMemberRole,
  VideoFileKind,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
  VideoUploadSessionStatus,
} from '../src/generated/prisma/client.js';
import { USER_ORIGINAL_QUOTA_BYTES } from '../src/modules/videos/domain/limits.js';
import { partContentLength } from '../src/modules/videos/domain/part-plan.js';
import { UploadLifecycleService } from '../src/modules/videos/upload-lifecycle.service.js';
import { UploadRateLimitService } from '../src/modules/videos/upload-rate-limit.service.js';
import { UploadReconciliationService } from '../src/modules/videos/upload-reconciliation.service.js';
import { UploadSessionsService } from '../src/modules/videos/upload-sessions.service.js';
import {
  setBeforeUploadFinalizeHook,
  UploadFinalizeInterrupted,
} from '../src/modules/videos/upload-test-hooks.js';
import { StorageError, StorageErrorCode } from '../src/modules/storage/storage.errors.js';
import type { StorageService } from '../src/modules/storage/storage.service.js';
import type { PrismaService } from '../src/database/prisma.service.js';
import { setBeforeUserLockHook } from '../src/database/locks/user-lock.js';
import { RoomAccessService } from '../src/modules/rooms/services/room-access.service.js';
import { RoomsService } from '../src/modules/rooms/rooms.service.js';
import { UploadSweeperService } from '../src/modules/videos/upload-sweeper.service.js';
import {
  applyIntegrationSchema,
  createIntegrationPrisma,
  resolveIntegrationDatabase,
} from './support/integration-database.js';
import { FakeObjectStorage } from './support/fake-object-storage.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@video-upload.pacificvido.test';
const FINGERPRINT = 'ab'.repeat(32);

describe.skipIf(ready === undefined)('PostgreSQL video upload lifecycle', () => {
  const url = ready?.url ?? '';
  let prisma: PrismaClient;
  let storage: FakeObjectStorage;
  let sessions: UploadSessionsService;
  let lifecycle: UploadLifecycleService;
  let sweeper: UploadSweeperService;
  let rooms: RoomsService;

  beforeAll(async () => {
    applyIntegrationSchema(url);
    prisma = createIntegrationPrisma(url);
    await prisma.$connect();
    storage = new FakeObjectStorage();
    const storageService = storage as unknown as StorageService;
    const database = prisma as unknown as PrismaService;
    lifecycle = new UploadLifecycleService(database, storageService);
    const reconciliation = new UploadReconciliationService(
      lifecycle,
      storageService,
    );
    sessions = new UploadSessionsService(
      lifecycle,
      reconciliation,
      storageService,
      new UploadRateLimitService(),
    );
    sweeper = new UploadSweeperService(
      database,
      lifecycle,
      reconciliation,
      storageService,
    );
    rooms = new RoomsService(database, new RoomAccessService(database));
  });

  afterEach(async () => {
    setBeforeUploadFinalizeHook(undefined);
    setBeforeUserLockHook(undefined);
    storage.reset();
    await cleanup(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('lets two active uploads win and rejects the third concurrent create', async () => {
    const ownerId = await createUser(prisma);
    const results = await Promise.allSettled([
      create(sessions, ownerId, 'One'),
      create(sessions, ownerId, 'Two'),
      create(sessions, ownerId, 'Three'),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(rejectionCode(rejected[0])).toBe('UPLOAD_LIMIT');
    expect(await prisma.video.count({ where: { ownerId } })).toBe(2);
  });

  it('keeps concurrent quota requests inside the original quota', async () => {
    const ownerId = await createUser(prisma);
    const existingId = await createVideo(prisma, ownerId, 'Stored');
    await prisma.videoFile.create({
      data: {
        videoId: existingId,
        kind: VideoFileKind.ORIGINAL,
        bucket: 'pacificvido-dev-videos',
        storageKey: `videos/${existingId}/original/${randomUUID()}`,
        byteSize: USER_ORIGINAL_QUOTA_BYTES - 1500n,
        mimeType: 'video/mp4',
      },
    });
    const results = await Promise.allSettled([
      create(sessions, ownerId, 'A', '1000'),
      create(sessions, ownerId, 'B', '1000'),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejectionCode(rejected[0])).toBe('QUOTA_EXCEEDED');
  });

  it('returns one video when two requests share an idempotency key', async () => {
    const ownerId = await createUser(prisma);
    const key = randomUUID();
    const [first, second] = await Promise.all([
      create(sessions, ownerId, 'Same', '65536', key),
      create(sessions, ownerId, 'Same', '65536', key),
    ]);
    expect(second.body.videoId).toBe(first.body.videoId);
    expect(second.body.sessionId).toBe(first.body.sessionId);
    expect(await prisma.video.count({ where: { ownerId } })).toBe(1);
    expect(storage.createCalls).toBe(1);
    await expect(
      create(sessions, ownerId, 'Different', '65536', key),
    ).rejects.toMatchObject({
      response: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(await prisma.video.count({ where: { ownerId } })).toBe(1);
  });

  it('places a video for an owner or editor and rolls back a viewer or stranger', async () => {
    const ownerId = await createUser(prisma);
    const editorId = await createUser(prisma);
    const viewerId = await createUser(prisma);
    const strangerId = await createUser(prisma, 'SUPER_ADMIN');
    const roomId = await createRoom(prisma, ownerId);
    await prisma.roomMember.create({
      data: { roomId, userId: editorId, role: RoomMemberRole.EDITOR },
    });
    await prisma.roomMember.create({
      data: { roomId, userId: viewerId, role: RoomMemberRole.VIEWER },
    });

    const owned = await create(sessions, ownerId, 'Owned', '65536', randomUUID(), roomId);
    const edited = await create(sessions, editorId, 'Edited', '65536', randomUUID(), roomId);
    expect(
      await prisma.roomVideo.count({
        where: { roomId, videoId: { in: [owned.body.videoId, edited.body.videoId] } },
      }),
    ).toBe(2);

    await expect(
      create(sessions, viewerId, 'Viewed', '65536', randomUUID(), roomId),
    ).rejects.toMatchObject({ response: { code: 'FORBIDDEN' } });
    await expect(
      create(sessions, strangerId, 'Admin', '65536', randomUUID(), roomId),
    ).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    expect(await prisma.video.count({ where: { ownerId: viewerId } })).toBe(0);
    expect(await prisma.video.count({ where: { ownerId: strangerId } })).toBe(0);
  });

  it('lets complete or abort win, then repeat complete stays singular', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Race');
    await stage(prisma, storage, created.body.sessionId);
    const parts = await clientParts(prisma, created.body.sessionId);
    const results = await Promise.allSettled([
      sessions.complete(ownerId, created.body.videoId, created.body.sessionId, parts, FINGERPRINT),
      sessions.abort(ownerId, created.body.videoId, created.body.sessionId),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejectionCode(rejected[0])).toBe('CONFLICT');
    const session = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    expect(['COMPLETED', 'ABORTED']).toContain(session.status);

    if (session.status === VideoUploadSessionStatus.ABORTED) {
      expect(await originalCount(prisma, created.body.videoId)).toBe(0);
      return;
    }
    const again = await sessions.complete(
      ownerId,
      created.body.videoId,
      created.body.sessionId,
      parts,
      FINGERPRINT,
    );
    expect(again.status).toBe(VideoUploadSessionStatus.COMPLETED);
    expect(again.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
    expect(await originalCount(prisma, created.body.videoId)).toBe(1);
    expect(await activeJobCount(prisma, created.body.videoId)).toBe(1);
  });

  it('releases a reservation on abort and keeps it when completion is uncertain', async () => {
    const ownerId = await createUser(prisma);
    const aborted = await create(sessions, ownerId, 'Abort me');
    await sessions.abort(ownerId, aborted.body.videoId, aborted.body.sessionId);
    const abortedRow = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: aborted.body.sessionId },
    });
    expect(abortedRow.status).toBe(VideoUploadSessionStatus.ABORTED);
    expect(await activeSessions(prisma, ownerId)).toBe(0);
    expect(await originalCount(prisma, aborted.body.videoId)).toBe(0);

    storage.completeError = new StorageError(
      StorageErrorCode.OPERATION_UNCERTAIN,
      'completeMultipartUpload',
    );
    const uncertain = await create(sessions, ownerId, 'Uncertain');
    await stage(prisma, storage, uncertain.body.sessionId);
    const parts = await clientParts(prisma, uncertain.body.sessionId);
    await expect(
      sessions.complete(
        ownerId,
        uncertain.body.videoId,
        uncertain.body.sessionId,
        parts,
        FINGERPRINT,
      ),
    ).rejects.toMatchObject({ status: 503 });
    const row = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: uncertain.body.sessionId },
    });
    expect(row.status).toBe(VideoUploadSessionStatus.COMPLETING);
    expect(await originalCount(prisma, uncertain.body.videoId)).toBe(0);
    expect(await activeSessions(prisma, ownerId)).toBe(1);
  });

  it('rejects a stale fence after the lease is reclaimed', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Fence');
    const claim = await lifecycle.claim(
      ownerId,
      created.body.videoId,
      created.body.sessionId,
      'COMPLETE',
      new Date(),
    );
    expect(claim.type).toBe('ready');
    if (claim.type !== 'ready') {
      return;
    }
    await prisma.videoUploadSession.update({
      where: { id: created.body.sessionId },
      data: { leaseUntil: new Date(Date.now() + 1_000) },
    });
    const reclaimed = await lifecycle.reclaimExpired(
      created.body.sessionId,
      'COMPLETE',
      new Date(Date.now() + 120_000),
    );
    expect(reclaimed.type).toBe('ready');
    if (reclaimed.type !== 'ready') {
      return;
    }
    expect(reclaimed.fence).toBe(claim.fence + 1);
    await expect(
      lifecycle.finalizeCompleted({
        sessionId: created.body.sessionId,
        fence: claim.fence,
        operationId: claim.operationId,
        byteSize: 65_536n,
        now: new Date(),
      }),
    ).resolves.toBe('stale');
    expect(await originalCount(prisma, created.body.videoId)).toBe(0);
    expect(await activeJobCount(prisma, created.body.videoId)).toBe(0);
  });

  it('registers the original without a job when the video is deleted or the owner is disabled during finalize', async () => {
    const deletedOwner = await createUser(prisma);
    const deleted = await create(sessions, deletedOwner, 'Deleted');
    await stage(prisma, storage, deleted.body.sessionId);
    setBeforeUploadFinalizeHook(async () => {
      await prisma.video.update({
        where: { id: deleted.body.videoId },
        data: { deletedAt: new Date() },
      });
    });
    const deletedResult = await sessions.complete(
      deletedOwner,
      deleted.body.videoId,
      deleted.body.sessionId,
      await clientParts(prisma, deleted.body.sessionId),
      FINGERPRINT,
    );
    expect(deletedResult.status).toBe(VideoUploadSessionStatus.COMPLETED);
    expect(deletedResult.processingStatus).toBe(VideoProcessingStatus.UPLOADING);
    expect(await originalCount(prisma, deleted.body.videoId)).toBe(1);
    expect(await activeJobCount(prisma, deleted.body.videoId)).toBe(0);

    setBeforeUploadFinalizeHook(undefined);
    const disabledOwner = await createUser(prisma);
    const disabled = await create(sessions, disabledOwner, 'Disabled');
    await stage(prisma, storage, disabled.body.sessionId);
    setBeforeUploadFinalizeHook(async () => {
      await prisma.user.update({
        where: { id: disabledOwner },
        data: { disabledAt: new Date() },
      });
    });
    const disabledResult = await sessions.complete(
      disabledOwner,
      disabled.body.videoId,
      disabled.body.sessionId,
      await clientParts(prisma, disabled.body.sessionId),
      FINGERPRINT,
    );
    expect(disabledResult.processingStatus).toBe(VideoProcessingStatus.UPLOADING);
    expect(await originalCount(prisma, disabled.body.videoId)).toBe(1);
    expect(await activeJobCount(prisma, disabled.body.videoId)).toBe(0);
  });

  it('finishes an upload after the editor membership is removed', async () => {
    const ownerId = await createUser(prisma);
    const editorId = await createUser(prisma);
    const roomId = await createRoom(prisma, ownerId);
    await prisma.roomMember.create({
      data: { roomId, userId: editorId, role: RoomMemberRole.EDITOR },
    });
    const created = await create(
      sessions,
      editorId,
      'Editor',
      '65536',
      randomUUID(),
      roomId,
    );
    await prisma.roomMember.deleteMany({ where: { roomId, userId: editorId } });
    await stage(prisma, storage, created.body.sessionId);
    const result = await sessions.complete(
      editorId,
      created.body.videoId,
      created.body.sessionId,
      await clientParts(prisma, created.body.sessionId),
      FINGERPRINT,
    );
    expect(result.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
    expect(await prisma.roomVideo.count({ where: { roomId, videoId: created.body.videoId } })).toBe(1);
    expect(await activeJobCount(prisma, created.body.videoId)).toBe(1);
  });

  it('keeps the R2 object when the final database transaction rolls back, then recovers it', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Rollback');
    await stage(prisma, storage, created.body.sessionId);
    setBeforeUploadFinalizeHook(async () => {
      throw new UploadFinalizeInterrupted();
    });
    await expect(
      sessions.complete(
        ownerId,
        created.body.videoId,
        created.body.sessionId,
        await clientParts(prisma, created.body.sessionId),
        FINGERPRINT,
      ),
    ).rejects.toMatchObject({ status: 503 });
    const session = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    expect(session.status).toBe(VideoUploadSessionStatus.COMPLETING);
    expect(await originalCount(prisma, created.body.videoId)).toBe(0);
    expect(storage.completeCalls).toBe(1);
    const head = await storage.headObject({ storageKey: session.storageKey });
    expect(head.exists).toBe(true);

    setBeforeUploadFinalizeHook(undefined);
    const stored = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: session.id },
    });
    await prisma.videoUploadSession.update({
      where: { id: session.id },
      data: { leaseUntil: new Date(stored.createdAt.getTime() + 1_000) },
    });
    const recovered = await sessions.complete(
      ownerId,
      created.body.videoId,
      created.body.sessionId,
      await clientParts(prisma, created.body.sessionId),
      FINGERPRINT,
      new Date(stored.createdAt.getTime() + 120_000),
    );
    expect(recovered.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
    expect(storage.completeCalls).toBe(1);
    expect(await originalCount(prisma, created.body.videoId)).toBe(1);
    expect(await activeJobCount(prisma, created.body.videoId)).toBe(1);
    const again = await sessions.complete(
      ownerId,
      created.body.videoId,
      created.body.sessionId,
      [],
      FINGERPRINT,
    );
    expect(again.status).toBe(VideoUploadSessionStatus.COMPLETED);
    expect(await originalCount(prisma, created.body.videoId)).toBe(1);
    expect(
      await prisma.videoProcessingJob.count({ where: { videoId: created.body.videoId } }),
    ).toBe(1);
  });

  it('does not register a foreign object that has the same declared size', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Foreign');
    await stage(prisma, storage, created.body.sessionId);
    const session = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    storage.plantObject(session.storageKey, Number(session.declaredByteSize), null);
    await expect(
      sessions.complete(
        ownerId,
        created.body.videoId,
        created.body.sessionId,
        await clientParts(prisma, created.body.sessionId),
        FINGERPRINT,
      ),
    ).rejects.toMatchObject({ status: 503 });
    const row = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    expect(row.status).toBe(VideoUploadSessionStatus.COMPLETING);
    expect(await originalCount(prisma, created.body.videoId)).toBe(0);
    expect(await activeSessions(prisma, ownerId)).toBe(1);
    expect(storage.completeCalls).toBe(0);
    expect(storage.abortCalls).toBe(0);
    const head = await storage.headObject({ storageKey: session.storageKey });
    expect(head.exists).toBe(true);
    if (head.exists) {
      expect(head.byteSize).toBe(Number(session.declaredByteSize));
      expect(head.sessionId).toBeNull();
    }
  });

  it('keeps an abort object that belongs to the session and does not queue a job', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Remains');
    const session = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    storage.plantObject(
      session.storageKey,
      Number(session.declaredByteSize),
      session.id,
    );
    const result = await sessions.abort(
      ownerId,
      created.body.videoId,
      created.body.sessionId,
    );
    expect(result.status).toBe(VideoUploadSessionStatus.FAILED);
    expect(result.failureCode).toBe('ABORT_OBJECT_REMAINS');
    expect(result.processingStatus).toBe(VideoProcessingStatus.FAILED);
    expect(await originalCount(prisma, created.body.videoId)).toBe(1);
    expect(await activeJobCount(prisma, created.body.videoId)).toBe(0);
    expect(await activeSessions(prisma, ownerId)).toBe(0);
    const head = await storage.headObject({ storageKey: session.storageKey });
    expect(head.exists).toBe(true);
    await expect(
      create(sessions, ownerId, 'Replacement', '65536', randomUUID()),
    ).resolves.toMatchObject({ statusCode: 201 });
    await expect(
      sessions.createUpload(
        ownerId,
        created.body.videoId,
        {
          declaredByteSize: '65536',
          mimeType: 'video/mp4',
          fileFingerprint: FINGERPRINT,
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ response: { code: 'RETRY_NOT_ALLOWED' } });
  });

  it('does not release the reservation when abort finds a foreign object of the same size', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Foreign abort');
    const session = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    storage.plantObject(session.storageKey, Number(session.declaredByteSize), null);
    await expect(
      sessions.abort(ownerId, created.body.videoId, created.body.sessionId),
    ).rejects.toMatchObject({ status: 503 });
    const row = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    expect(row.status).toBe(VideoUploadSessionStatus.ABORTING);
    expect(await originalCount(prisma, created.body.videoId)).toBe(0);
    expect(await activeSessions(prisma, ownerId)).toBe(1);
    expect(storage.abortCalls).toBe(0);
    const head = await storage.headObject({ storageKey: session.storageKey });
    expect(head.exists).toBe(true);
  });

  it('does not apply a complete that returns after its lease was replaced', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Late lease');
    await stage(prisma, storage, created.body.sessionId);
    storage.beforeComplete = async () => {
      const reclaimed = await lifecycle.reclaimExpired(
        created.body.sessionId,
        'COMPLETE',
        new Date(Date.now() + 10 * 60 * 1000),
      );
      expect(reclaimed.type).toBe('ready');
    };
    await expect(
      sessions.complete(
        ownerId,
        created.body.videoId,
        created.body.sessionId,
        await clientParts(prisma, created.body.sessionId),
        FINGERPRINT,
      ),
    ).rejects.toMatchObject({ response: { code: 'CONFLICT' } });
    const row = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    expect(row.status).toBe(VideoUploadSessionStatus.COMPLETING);
    expect(await originalCount(prisma, created.body.videoId)).toBe(0);
    expect(await activeSessions(prisma, ownerId)).toBe(1);
    const head = await storage.headObject({ storageKey: row.storageKey });
    expect(head.exists).toBe(true);

    storage.beforeComplete = null;
    const recovered = await sessions.complete(
      ownerId,
      created.body.videoId,
      created.body.sessionId,
      await clientParts(prisma, created.body.sessionId),
      FINGERPRINT,
      new Date(Date.now() + 20 * 60 * 1000),
    );
    expect(recovered.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
    expect(await originalCount(prisma, created.body.videoId)).toBe(1);
    expect(await activeJobCount(prisma, created.body.videoId)).toBe(1);
  });

  it('does not expire an upload while a same-size foreign object or a late object remains', async () => {
    const ownerId = await createUser(prisma);
    const foreign = await create(sessions, ownerId, 'Sweep foreign');
    const foreignRow = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: foreign.body.sessionId },
    });
    storage.plantObject(foreignRow.storageKey, Number(foreignRow.declaredByteSize), null);
    const foreignNow = await markJustExpired(prisma, foreign.body.sessionId);
    await sweeper.sweep(foreignNow);
    const kept = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: foreign.body.sessionId },
    });
    expect(kept.status).toBe(VideoUploadSessionStatus.OPEN);
    expect(await originalCount(prisma, foreign.body.videoId)).toBe(0);
    expect(await activeSessions(prisma, ownerId)).toBe(1);

    const late = await create(sessions, ownerId, 'Sweep late');
    const lateRow = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: late.body.sessionId },
    });
    const lateNow = await markJustExpired(prisma, late.body.sessionId);
    storage.afterAbort = (storageKey) => {
      storage.plantObject(storageKey, Number(lateRow.declaredByteSize), null);
    };
    await sweeper.sweep(lateNow);
    const stillOpen = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: late.body.sessionId },
    });
    expect(stillOpen.status).toBe(VideoUploadSessionStatus.OPEN);
    expect(await originalCount(prisma, late.body.videoId)).toBe(0);
    expect(await activeSessions(prisma, ownerId)).toBe(2);
    const head = await storage.headObject({ storageKey: lateRow.storageKey });
    expect(head.exists).toBe(true);
  });

  it('expires an upload only after the multipart is gone and the key is empty', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Sweep empty');
    const emptyNow = await markJustExpired(prisma, created.body.sessionId);
    await sweeper.sweep(emptyNow);
    const row = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    expect(row.status).toBe(VideoUploadSessionStatus.EXPIRED);
    expect(await originalCount(prisma, created.body.videoId)).toBe(0);
    expect(await activeSessions(prisma, ownerId)).toBe(0);
    expect(storage.abortCalls).toBe(1);
  });

  it('does not deadlock when complete and expiry lock the same upload', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Lock race');
    const expiryNow = await markJustExpired(prisma, created.body.sessionId);
    const barrier = createBarrier(2);
    setBeforeUserLockHook(() => barrier.wait());
    const results = await Promise.allSettled([
      lifecycle.claim(
        ownerId,
        created.body.videoId,
        created.body.sessionId,
        'COMPLETE',
        new Date(),
      ),
      lifecycle.expireOpen(created.body.sessionId, expiryNow),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
    const row = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    expect(['COMPLETING', 'EXPIRED']).toContain(row.status);
  });

  it('does not deadlock when a room update races video creation in that room', async () => {
    const ownerId = await createUser(prisma);
    const roomId = await createRoom(prisma, ownerId);
    const barrier = createBarrier(2);
    setBeforeUserLockHook(() => barrier.wait());
    const results = await Promise.allSettled([
      create(sessions, ownerId, 'In room', '65536', randomUUID(), roomId),
      rooms.update(ownerId, roomId, { title: 'Renamed upload room' }),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
    const room = await prisma.room.findUniqueOrThrow({ where: { id: roomId } });
    expect(room.title).toBe('Renamed upload room');
    expect(await prisma.roomVideo.count({ where: { roomId } })).toBe(1);
  });

  it('rejects a mismatched fingerprint without storage or state changes', async () => {
    const ownerId = await createUser(prisma);
    const created = await create(sessions, ownerId, 'Fingerprint');
    await stage(prisma, storage, created.body.sessionId);
    const before = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    const parts = await clientParts(prisma, created.body.sessionId);
    await expect(
      sessions.complete(
        ownerId,
        created.body.videoId,
        created.body.sessionId,
        parts,
        'ef'.repeat(32),
      ),
    ).rejects.toMatchObject({ response: { code: 'CONFLICT' } });
    const rejected = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: created.body.sessionId },
    });
    expect(rejected.status).toBe(VideoUploadSessionStatus.OPEN);
    expect(rejected.fence).toBe(before.fence);
    expect(rejected.leaseUntil).toEqual(before.leaseUntil);
    expect(storage.completeCalls).toBe(0);
    expect(await activeJobCount(prisma, created.body.videoId)).toBe(0);
    const recovery = new UploadReconciliationService(
      lifecycle,
      storage as unknown as StorageService,
    );
    await recovery.recoverCompleting(
      created.body.sessionId,
      new Date(Date.now() + 60_000),
    );
    expect(
      (
        await prisma.videoUploadSession.findUniqueOrThrow({
          where: { id: created.body.sessionId },
        })
      ).status,
    ).toBe(VideoUploadSessionStatus.OPEN);
    expect(storage.completeCalls).toBe(0);
    const completed = await sessions.complete(
      ownerId,
      created.body.videoId,
      created.body.sessionId,
      parts,
      FINGERPRINT,
    );
    expect(completed.status).toBe(VideoUploadSessionStatus.COMPLETED);
    const again = await sessions.complete(
      ownerId,
      created.body.videoId,
      created.body.sessionId,
      parts,
      FINGERPRINT,
    );
    expect(again.status).toBe(VideoUploadSessionStatus.COMPLETED);
    expect(await activeJobCount(prisma, created.body.videoId)).toBe(1);
  });
});

function create(
  sessions: UploadSessionsService,
  ownerId: string,
  title: string,
  declaredByteSize = '65536',
  idempotencyKey = randomUUID(),
  roomId?: string,
) {
  return sessions.createVideo(
    ownerId,
    {
      title,
      declaredByteSize,
      mimeType: 'video/mp4',
      fileFingerprint: FINGERPRINT,
      roomId,
    },
    idempotencyKey,
  );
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

async function clientParts(prisma: PrismaClient, sessionId: string) {
  const session = await prisma.videoUploadSession.findUniqueOrThrow({
    where: { id: sessionId },
    select: { partCount: true },
  });
  return Array.from({ length: session.partCount }, (_, index) => ({
    partNumber: index + 1,
    etag: `"etag-${index + 1}"`,
  }));
}

async function createUser(
  prisma: PrismaClient,
  globalRole: 'USER' | 'SUPER_ADMIN' = 'USER',
): Promise<string> {
  const created = await prisma.user.create({
    data: {
      email: `${randomUUID()}${EMAIL_SUFFIX}`,
      displayName: 'Upload User',
      passwordHash: 'integration-password-hash',
      emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
      globalRole,
    },
    select: { id: true },
  });
  return created.id;
}

async function createVideo(
  prisma: PrismaClient,
  ownerId: string,
  title: string,
): Promise<string> {
  const created = await prisma.video.create({
    data: { ownerId, title, description: '' },
    select: { id: true },
  });
  return created.id;
}

async function createRoom(prisma: PrismaClient, ownerId: string): Promise<string> {
  const created = await prisma.room.create({
    data: { ownerId, title: 'Upload room', description: '' },
    select: { id: true },
  });
  return created.id;
}

async function originalCount(prisma: PrismaClient, videoId: string): Promise<number> {
  return prisma.videoFile.count({
    where: { videoId, kind: VideoFileKind.ORIGINAL },
  });
}

async function activeJobCount(prisma: PrismaClient, videoId: string): Promise<number> {
  return prisma.videoProcessingJob.count({
    where: {
      videoId,
      status: {
        in: [VideoProcessingJobStatus.PENDING, VideoProcessingJobStatus.RUNNING],
      },
    },
  });
}

async function activeSessions(prisma: PrismaClient, ownerId: string): Promise<number> {
  return prisma.videoUploadSession.count({
    where: {
      initiatedById: ownerId,
      status: {
        in: [
          VideoUploadSessionStatus.INITIALIZING,
          VideoUploadSessionStatus.OPEN,
          VideoUploadSessionStatus.COMPLETING,
          VideoUploadSessionStatus.ABORTING,
        ],
      },
    },
  });
}

function rejectionCode(result: PromiseRejectedResult | undefined): string | undefined {
  const reason: unknown = result?.reason;
  if (typeof reason !== 'object' || reason === null || !('response' in reason)) {
    return undefined;
  }
  const response = reason.response;
  if (typeof response !== 'object' || response === null || !('code' in response)) {
    return undefined;
  }
  return typeof response.code === 'string' ? response.code : undefined;
}

async function markJustExpired(
  prisma: PrismaClient,
  sessionId: string,
): Promise<Date> {
  const row = await prisma.videoUploadSession.findUniqueOrThrow({
    where: { id: sessionId },
    select: { createdAt: true },
  });
  const expiresAt = new Date(row.createdAt.getTime() + 1_000);
  await prisma.videoUploadSession.update({
    where: { id: sessionId },
    data: { expiresAt },
  });
  return new Date(expiresAt.getTime() + 1_000);
}

function createBarrier(parties: number): { wait: () => Promise<void> } {
  let arrived = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('lock barrier timed out'));
    }, 8_000);
    release = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  return {
    wait: async () => {
      arrived += 1;
      if (arrived >= parties) {
        release?.();
      }
      await gate;
    },
  };
}

async function cleanup(prisma: PrismaClient): Promise<void> {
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
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}
