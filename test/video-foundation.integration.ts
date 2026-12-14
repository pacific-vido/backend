import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  Prisma,
  PrismaClient,
  RoomMemberRole,
  VideoFileKind,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
  VideoUploadSessionStatus,
} from '../src/generated/prisma/client.js';
import {
  applyIntegrationSchema,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@video-foundation.pacificvido.test';
const FINGERPRINT = 'ab'.repeat(32);
const BUCKET = 'pacificvido-test-videos';

const PREVIOUS_TRIGGERS = [
  'playlist_videos_same_room_trg',
  'playlists_room_immutable_trg',
  'room_invitations_owner_only_trg',
  'room_members_not_owner_trg',
  'room_video_restrictions_owner_only_trg',
  'room_videos_place_rules_trg',
  'room_videos_remove_playlist_items_trg',
  'rooms_owner_immutable_trg',
  'video_comments_hide_role_trg',
  'video_comments_parent_immutable_trg',
  'video_comments_parent_trg',
  'video_comments_removal_immutable_trg',
  'video_comments_video_immutable_trg',
  'video_views_record_rules_trg',
  'videos_deleted_at_immutable_trg',
  'videos_owner_immutable_trg',
  'videos_published_at_trg',
  'videos_soft_delete_cleanup_trg',
];

const NEW_TRIGGERS = [
  'video_processing_jobs_original_trg',
  'video_upload_sessions_owner_trg',
  'videos_processing_files_trg',
];

describe.skipIf(ready === undefined)('PostgreSQL video foundation', () => {
  const url = ready?.url ?? '';
  let prisma: PrismaClient;

  beforeAll(async () => {
    applyIntegrationSchema(url);
    const adapter = new PrismaPg({
      connectionString: url,
      connectionTimeoutMillis: 5_000,
    });
    prisma = new PrismaClient({ adapter });
    await prisma.$connect();
  });

  afterEach(async () => {
    await cleanup(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('creates an upload session for the video owner', async () => {
    const ownerId = await createUser(prisma);
    const videoId = await createVideo(prisma, ownerId);
    const sessionId = await createSession(prisma, videoId, ownerId);

    const stored = await prisma.videoUploadSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    expect(stored.status).toBe(VideoUploadSessionStatus.INITIALIZING);
    expect(stored.fence).toBe(0);
    expect(stored.initiatedById).toBe(ownerId);
  });

  it('rejects a missing video, another owner, and a deleted video', async () => {
    const ownerId = await createUser(prisma);
    const otherId = await createUser(prisma);
    const videoId = await createVideo(prisma, ownerId);

    await expect(
      createSession(prisma, randomUUID(), ownerId),
    ).rejects.toThrow(/video not found|foreign key/i);
    await expect(createSession(prisma, videoId, otherId)).rejects.toThrow(
      /upload session initiator must be the video owner/,
    );

    await prisma.video.update({
      where: { id: videoId },
      data: { deletedAt: new Date('2026-12-02T00:00:00.000Z') },
    });
    await expect(createSession(prisma, videoId, ownerId)).rejects.toThrow(
      /deleted video cannot open an upload session/,
    );
  });

  it('rejects a second active session, a bad size, a missing upload id, and a repeated key', async () => {
    const ownerId = await createUser(prisma);
    const activeVideoId = await createVideo(prisma, ownerId);
    await createSession(prisma, activeVideoId, ownerId);
    await expect(
      createSession(prisma, activeVideoId, ownerId),
    ).rejects.toThrow(/video_upload_sessions_one_active_video_key/);

    const sizeVideoId = await createVideo(prisma, ownerId);
    await expect(
      prisma.videoUploadSession.create({
        data: sessionData(sizeVideoId, ownerId, { declaredByteSize: 0n }),
      }),
    ).rejects.toThrow(/video_upload_sessions_declared_byte_size_chk|part_shape_chk/);

    const openVideoId = await createVideo(prisma, ownerId);
    await expect(
      prisma.videoUploadSession.create({
        data: sessionData(openVideoId, ownerId, {
          status: VideoUploadSessionStatus.OPEN,
        }),
      }),
    ).rejects.toThrow(/video_upload_sessions_upload_id_chk/);

    const idempotencyKey = randomUUID();
    const requestHash = 'cd'.repeat(32);
    const firstVideoId = await createVideo(prisma, ownerId);
    await prisma.videoUploadSession.create({
      data: sessionData(firstVideoId, ownerId, { idempotencyKey, requestHash }),
    });
    const secondVideoId = await createVideo(prisma, ownerId);
    await expect(
      prisma.videoUploadSession.create({
        data: sessionData(secondVideoId, ownerId, {
          idempotencyKey,
          requestHash,
        }),
      }),
    ).rejects.toThrow(/video_upload_sessions_idempotency_key/);
  });

  it('lets one active session win when two inserts race', async () => {
    const ownerId = await createUser(prisma);
    const videoId = await createVideo(prisma, ownerId);
    const results = await Promise.allSettled([
      createSession(prisma, videoId, ownerId),
      createSession(prisma, videoId, ownerId),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejectionText(rejected[0])).toMatch(
      /video_upload_sessions_one_active_video_key/,
    );
    expect(await prisma.videoUploadSession.count({ where: { videoId } })).toBe(1);
  });

  it('keeps historical failures and one active processing job', async () => {
    const ownerId = await createUser(prisma);
    const videoId = await createVideo(prisma, ownerId);
    const originalId = await createOriginal(prisma, videoId);

    await prisma.videoProcessingJob.create({
      data: failedJob(videoId, originalId),
    });
    await prisma.videoProcessingJob.create({
      data: { videoId, sourceFileId: originalId },
    });
    await expect(
      prisma.videoProcessingJob.create({
        data: { videoId, sourceFileId: originalId },
      }),
    ).rejects.toThrow(/video_processing_jobs_one_active_video_key/);

    const otherId = await createOriginal(prisma, await createVideo(prisma, ownerId));
    await expect(
      prisma.videoProcessingJob.create({
        data: { videoId, sourceFileId: otherId },
      }),
    ).rejects.toThrow(/same video/);
    await expect(
      prisma.videoProcessingJob.create({
        data: {
          videoId,
          sourceFileId: await createFile(
            prisma,
            videoId,
            VideoFileKind.THUMBNAIL,
          ),
        },
      }),
    ).rejects.toThrow(/must be an original/);
    const permanentVideoId = await createVideo(prisma, ownerId);
    const permanentOriginalId = await createOriginal(prisma, permanentVideoId);
    await expect(
      prisma.videoProcessingJob.create({
        data: {
          videoId: permanentVideoId,
          sourceFileId: permanentOriginalId,
          permanent: true,
        },
      }),
    ).rejects.toThrow(/video_processing_jobs_permanent_chk/);
  });

  it('lets one active job win when two inserts race', async () => {
    const ownerId = await createUser(prisma);
    const videoId = await createVideo(prisma, ownerId);
    const originalId = await createOriginal(prisma, videoId);
    const results = await Promise.allSettled([
      prisma.videoProcessingJob.create({
        data: { videoId, sourceFileId: originalId },
      }),
      prisma.videoProcessingJob.create({
        data: { videoId, sourceFileId: originalId },
      }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(
      await prisma.videoProcessingJob.count({
        where: { videoId, status: 'PENDING' },
      }),
    ).toBe(1);
  });

  it('sees files written earlier in the same transaction', async () => {
    const ownerId = await createUser(prisma);
    const videoId = await createVideo(prisma, ownerId);

    await expect(
      prisma.video.update({
        where: { id: videoId },
        data: { processingStatus: VideoProcessingStatus.PROCESSING },
      }),
    ).rejects.toThrow(/processing requires an original file/);

    await prisma.$transaction(async (tx) => {
      await tx.videoFile.create({ data: fileData(videoId, VideoFileKind.ORIGINAL) });
      await tx.video.update({
        where: { id: videoId },
        data: { processingStatus: VideoProcessingStatus.PROCESSING },
      });
    });

    await prisma.$transaction(async (tx) => {
      await tx.videoFile.create({ data: fileData(videoId, VideoFileKind.RENDITION) });
      await tx.videoFile.create({ data: fileData(videoId, VideoFileKind.THUMBNAIL) });
      await tx.videoFile.create({ data: fileData(videoId, VideoFileKind.POSTER) });
      await tx.video.update({
        where: { id: videoId },
        data: { processingStatus: VideoProcessingStatus.READY },
      });
    });

    await expect(
      prisma.video.update({
        where: { id: videoId },
        data: { processingStatus: VideoProcessingStatus.PROCESSING },
      }),
    ).rejects.toThrow(/ready video cannot return to processing/);
  });

  it('restricts deletes and still soft-deletes placements', async () => {
    const ownerId = await createUser(prisma);
    const videoId = await createVideo(prisma, ownerId);
    const roomId = await prisma.room
      .create({
        data: { ownerId, title: 'Foundation room', description: '' },
        select: { id: true },
      })
      .then((room) => room.id);
    await prisma.roomVideo.create({
      data: { roomId, videoId, addedById: ownerId },
    });
    const sessionId = await createSession(prisma, videoId, ownerId);
    const originalId = await createOriginal(prisma, videoId);
    await prisma.videoProcessingJob.create({
      data: { videoId, sourceFileId: originalId },
    });

    await expect(
      prisma.videoFile.delete({ where: { id: originalId } }),
    ).rejects.toThrow(/video_processing_jobs_source_file_id_fkey/);
    await prisma.videoProcessingJob.deleteMany({ where: { videoId } });
    await prisma.videoFile.delete({ where: { id: originalId } });
    await expect(
      prisma.video.delete({ where: { id: videoId } }),
    ).rejects.toThrow(/video_upload_sessions_video_id_fkey/);
    await expect(
      prisma.user.delete({ where: { id: ownerId } }),
    ).rejects.toThrow(/foreign key|Restrict/i);

    await prisma.video.update({
      where: { id: videoId },
      data: { deletedAt: new Date('2026-12-03T00:00:00.000Z') },
    });
    expect(await prisma.roomVideo.count({ where: { videoId } })).toBe(0);
    expect(
      await prisma.videoUploadSession.findUnique({ where: { id: sessionId } }),
    ).not.toBeNull();
    expect(await prisma.video.count({ where: { id: videoId } })).toBe(1);
  });

  it('keeps the previous triggers and does not change video columns', async () => {
    const ownerId = await createUser(prisma);
    const videoId = await createVideo(prisma, ownerId);
    const room = await prisma.room.create({
      data: { ownerId, title: 'Owner boundary', description: '' },
      select: { id: true },
    });
    await expect(
      prisma.roomMember.create({
        data: { roomId: room.id, userId: ownerId, role: RoomMemberRole.EDITOR },
      }),
    ).rejects.toThrow(/room owner cannot be a room member/);
    const otherId = await createUser(prisma);
    await expect(
      prisma.video.update({
        where: { id: videoId },
        data: { ownerId: otherId },
      }),
    ).rejects.toThrow(/owner change is not supported/);

    const triggers = await names(prisma, `
      SELECT t.tgname::text AS name
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND NOT t.tgisinternal
    `);
    expect(triggers).toEqual([...PREVIOUS_TRIGGERS, ...NEW_TRIGGERS].sort());

    const functions = await names(prisma, `
      SELECT p.proname::text AS name
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
    `);
    expect(functions).toContain('videos_soft_delete_cleanup');
    expect(functions).toContain('videos_processing_files');
    const cleanup = await source(prisma, 'videos_soft_delete_cleanup');
    expect(cleanup).toContain('DELETE FROM playlist_videos');
    expect(cleanup).toContain('DELETE FROM room_videos');
    expect(cleanup).not.toContain('video_upload_sessions');

    const videoColumns = await names(prisma, `
      SELECT column_name::text AS name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'videos'
    `);
    expect(videoColumns).toEqual([
      'comments_enabled',
      'created_at',
      'deleted_at',
      'description',
      'id',
      'listed_in_feed',
      'moderation_status',
      'owner_id',
      'processing_status',
      'published_at',
      'title',
      'updated_at',
      'view_count',
      'visibility',
    ]);

    const indexes = await names(prisma, `
      SELECT indexname::text AS name
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'video_files_one_original_key',
          'video_files_one_thumbnail_key',
          'video_files_one_poster_key',
          'video_upload_sessions_one_active_video_key',
          'video_processing_jobs_pending_run_after_idx'
        )
    `);
    expect(indexes).toEqual([
      'video_files_one_original_key',
      'video_files_one_poster_key',
      'video_files_one_thumbnail_key',
      'video_processing_jobs_pending_run_after_idx',
      'video_upload_sessions_one_active_video_key',
    ]);
  });
});

function sessionData(
  videoId: string,
  ownerId: string,
  overrides: Partial<Prisma.VideoUploadSessionUncheckedCreateInput> = {},
): Prisma.VideoUploadSessionUncheckedCreateInput {
  const id = randomUUID();
  return {
    id,
    videoId,
    initiatedById: ownerId,
    bucket: BUCKET,
    storageKey: `videos/${videoId}/original/${id}`,
    declaredByteSize: 1024n,
    partSizeBytes: 16_777_216,
    partCount: 1,
    mimeType: 'video/mp4',
    fileFingerprint: FINGERPRINT,
    expiresAt: new Date('2026-12-02T00:00:00.000Z'),
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  };
}

async function createSession(
  prisma: PrismaClient,
  videoId: string,
  ownerId: string,
): Promise<string> {
  const created = await prisma.videoUploadSession.create({
    data: sessionData(videoId, ownerId),
    select: { id: true },
  });
  return created.id;
}

function fileData(videoId: string, kind: VideoFileKind) {
  const id = randomUUID();
  const image = kind === VideoFileKind.THUMBNAIL || kind === VideoFileKind.POSTER;
  return {
    id,
    videoId,
    kind,
    bucket: BUCKET,
    storageKey: `videos/${videoId}/${kind.toLowerCase()}/${id}`,
    byteSize: 100n,
    mimeType: image ? 'image/webp' : 'video/mp4',
  };
}

async function createFile(
  prisma: PrismaClient,
  videoId: string,
  kind: VideoFileKind,
): Promise<string> {
  const created = await prisma.videoFile.create({
    data: fileData(videoId, kind),
    select: { id: true },
  });
  return created.id;
}

async function createOriginal(
  prisma: PrismaClient,
  videoId: string,
): Promise<string> {
  return createFile(prisma, videoId, VideoFileKind.ORIGINAL);
}

function failedJob(videoId: string, sourceFileId: string) {
  return {
    videoId,
    sourceFileId,
    status: VideoProcessingJobStatus.FAILED,
    attempts: 1,
    permanent: true,
    finishedAt: new Date('2026-12-01T01:00:00.000Z'),
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    lastErrorCode: 'DURATION_EXCEEDED',
  };
}

async function createUser(prisma: PrismaClient): Promise<string> {
  const created = await prisma.user.create({
    data: {
      email: `${randomUUID()}${EMAIL_SUFFIX}`,
      displayName: 'Foundation User',
      passwordHash: 'integration-password-hash',
      emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
    },
    select: { id: true },
  });
  return created.id;
}

async function createVideo(
  prisma: PrismaClient,
  ownerId: string,
): Promise<string> {
  const created = await prisma.video.create({
    data: {
      ownerId,
      title: 'Foundation video',
      description: '',
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    },
    select: { id: true },
  });
  return created.id;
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
    where: { video: { ownerId: { in: ids } } },
  });
  await prisma.videoFile.deleteMany({
    where: { video: { ownerId: { in: ids } } },
  });
  await prisma.video.deleteMany({ where: { ownerId: { in: ids } } });
  await prisma.room.deleteMany({ where: { ownerId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}

function rejectionText(result: PromiseRejectedResult | undefined): string {
  const reason: unknown = result?.reason;
  return reason instanceof Error ? reason.message : String(reason);
}

async function names(prisma: PrismaClient, sql: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string }>>(sql);
  return rows.map((row) => row.name).sort();
}

async function source(prisma: PrismaClient, functionName: string): Promise<string> {
  const rows = await prisma.$queryRawUnsafe<Array<{ body: string }>>(
    'SELECT pg_get_functiondef(p.oid) AS body FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2',
    'public',
    functionName,
  );
  return rows[0]?.body ?? '';
}
