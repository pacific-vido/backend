import { randomUUID } from 'node:crypto';
import {
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/database/prisma.service.js';
import { setBeforeGlobalAdminLockHook } from '../src/database/locks/global-role-lock.js';
import { setBeforeUserLockHook } from '../src/database/locks/user-lock.js';
import {
  GlobalRole,
  ModerationAction,
  PrismaClient,
  RoomMemberRole,
  VideoFileKind,
  VideoModerationStatus,
} from '../src/generated/prisma/client.js';
import { AdminUsersService } from '../src/modules/admin/admin-users.service.js';
import { RoomAccessService } from '../src/modules/rooms/services/room-access.service.js';
import { RoomsService } from '../src/modules/rooms/rooms.service.js';
import {
  applyIntegrationSchema,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@integration.pacificvido.test';

describe.skipIf(ready === undefined)('PostgreSQL rooms', () => {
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
    setBeforeGlobalAdminLockHook(undefined);
    setBeforeUserLockHook(undefined);
    await cleanup(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('rejects the room owner as a room member', async () => {
    const ownerId = await createUser(prisma);
    const roomId = await createRoom(prisma, ownerId, 'Owner boundary');

    await expect(
      prisma.roomMember.create({
        data: {
          roomId,
          userId: ownerId,
          role: RoomMemberRole.EDITOR,
        },
      }),
    ).rejects.toThrow(/room owner cannot be a room member/);

    expect(
      await prisma.roomMember.count({ where: { roomId, userId: ownerId } }),
    ).toBe(0);
  });

  it('rejects a change of room ownerId', async () => {
    const ownerId = await createUser(prisma);
    const otherId = await createUser(prisma);
    const roomId = await createRoom(prisma, ownerId, 'Immutable owner');

    await expect(
      prisma.room.update({
        where: { id: roomId },
        data: { ownerId: otherId },
      }),
    ).rejects.toThrow(/owner change is not supported/);

    const stored = await prisma.room.findUniqueOrThrow({ where: { id: roomId } });
    expect(stored.ownerId).toBe(ownerId);
  });

  it('searches a literal percent sign', async () => {
    const ownerId = await createUser(prisma);
    const rooms = roomsOf(prisma);
    const match = await rooms.create(ownerId, { title: '100% ready' });
    await rooms.create(ownerId, { title: '100 ready' });

    const listed = await rooms.list(ownerId, { search: '%' });

    expect(listed.items.map((item) => item.id)).toEqual([match.id]);
  });

  it('cascades room rows and leaves videos, files, and other rooms', async () => {
    const ownerId = await createUser(prisma);
    const memberId = await createUser(prisma);
    const keptId = await createRoom(prisma, ownerId, 'Kept room');
    const roomId = await createRoom(prisma, ownerId, 'Deleted room');
    await prisma.roomMember.create({
      data: { roomId, userId: memberId, role: RoomMemberRole.VIEWER },
    });
    await prisma.roomInvitation.create({
      data: {
        roomId,
        email: `guest${randomUUID()}@integration.pacificvido.test`,
        invitedById: ownerId,
        tokenHash: 'ab'.repeat(32),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const video = await prisma.video.create({
      data: { ownerId, title: 'Source video', description: 'Kept' },
      select: { id: true },
    });
    const file = await prisma.videoFile.create({
      data: {
        videoId: video.id,
        kind: VideoFileKind.ORIGINAL,
        bucket: 'integration-test',
        storageKey: `integration/${video.id}/original`,
        byteSize: 1,
        mimeType: 'video/mp4',
      },
      select: { id: true },
    });
    await prisma.roomVideo.create({
      data: { roomId, videoId: video.id, addedById: ownerId },
    });
    await prisma.roomVideo.create({
      data: { roomId: keptId, videoId: video.id, addedById: ownerId },
    });
    await prisma.roomVideoRestriction.create({
      data: {
        roomId,
        videoId: video.id,
        userId: memberId,
        createdById: ownerId,
      },
    });
    const roomPlaylist = await prisma.playlist.create({
      data: {
        ownerId,
        roomId,
        title: 'Room playlist',
        visibility: 'PRIVATE',
      },
      select: { id: true },
    });
    await prisma.playlistVideo.create({
      data: {
        playlistId: roomPlaylist.id,
        videoId: video.id,
        position: 0,
        addedById: ownerId,
      },
    });
    const personal = await prisma.playlist.create({
      data: {
        ownerId,
        title: 'Personal playlist',
        visibility: 'PRIVATE',
      },
      select: { id: true },
    });
    const personalItem = await prisma.playlistVideo.create({
      data: {
        playlistId: personal.id,
        videoId: video.id,
        position: 0,
        addedById: ownerId,
      },
      select: { id: true },
    });
    const comment = await prisma.videoComment.create({
      data: { videoId: video.id, authorId: ownerId, body: 'Kept comment' },
      select: { id: true },
    });
    const bookmark = await prisma.videoBookmark.create({
      data: { userId: ownerId, videoId: video.id, timecodeSeconds: 0 },
      select: { id: true },
    });
    await prisma.videoLike.create({
      data: { userId: ownerId, videoId: video.id },
    });
    await expect(
      prisma.videoView.create({
        data: { videoId: video.id, userId: ownerId },
      }),
    ).rejects.toThrow(/owner views are not counted/);
    expect(
      await prisma.videoView.count({
        where: { videoId: video.id, userId: ownerId },
      }),
    ).toBe(0);
    const view = await prisma.videoView.create({
      data: { videoId: video.id, userId: memberId },
      select: { id: true },
    });
    const moderation = await prisma.videoModerationAction.create({
      data: {
        videoId: video.id,
        actorId: ownerId,
        action: ModerationAction.HIDE_FROM_FEED,
        fromStatus: VideoModerationStatus.CLEAR,
        toStatus: VideoModerationStatus.HIDDEN_FROM_FEED,
      },
      select: { id: true },
    });

    await roomsOf(prisma).remove(ownerId, roomId);

    expect(await prisma.room.findUnique({ where: { id: roomId } })).toBeNull();
    expect(await prisma.roomMember.count({ where: { roomId } })).toBe(0);
    expect(await prisma.roomInvitation.count({ where: { roomId } })).toBe(0);
    expect(await prisma.roomVideo.count({ where: { roomId } })).toBe(0);
    expect(await prisma.roomVideoRestriction.count({ where: { roomId } })).toBe(0);
    expect(await prisma.playlist.count({ where: { id: roomPlaylist.id } })).toBe(0);
    expect(
      await prisma.playlistVideo.count({ where: { playlistId: roomPlaylist.id } }),
    ).toBe(0);
    expect(await prisma.video.findUnique({ where: { id: video.id } })).toMatchObject({
      id: video.id,
      ownerId,
    });
    expect(await prisma.videoFile.findUnique({ where: { id: file.id } })).toMatchObject({
      id: file.id,
    });
    expect(
      await prisma.roomVideo.count({ where: { roomId: keptId, videoId: video.id } }),
    ).toBe(1);
    expect(await prisma.playlist.findUnique({ where: { id: personal.id } })).toMatchObject({
      id: personal.id,
      roomId: null,
    });
    expect(
      await prisma.playlistVideo.findUnique({ where: { id: personalItem.id } }),
    ).toMatchObject({ id: personalItem.id });
    expect(await prisma.videoComment.findUnique({ where: { id: comment.id } })).toMatchObject({
      id: comment.id,
    });
    expect(
      await prisma.videoBookmark.findUnique({ where: { id: bookmark.id } }),
    ).toMatchObject({ id: bookmark.id });
    expect(
      await prisma.videoLike.findUnique({
        where: { userId_videoId: { userId: ownerId, videoId: video.id } },
      }),
    ).not.toBeNull();
    expect(await prisma.videoView.findUnique({ where: { id: view.id } })).toMatchObject({
      id: view.id,
    });
    expect(
      await prisma.videoModerationAction.findUnique({ where: { id: moderation.id } }),
    ).toMatchObject({ id: moderation.id });
    expect(await prisma.user.findUnique({ where: { id: ownerId } })).not.toBeNull();
    expect(await prisma.user.findUnique({ where: { id: memberId } })).not.toBeNull();
  });

  it('lets one of two concurrent deletes win and does not return 500', async () => {
    const ownerId = await createUser(prisma);
    const roomId = await createRoom(prisma, ownerId, 'Delete race');
    const rooms = roomsOf(prisma);
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async (userId) => {
      if (userId === ownerId) {
        await barrier.wait();
      }
    });

    const results = await Promise.allSettled([
      rooms.remove(ownerId, roomId),
      rooms.remove(ownerId, roomId),
    ]);

    expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((entry) => entry.status === 'rejected');
    expect(rejected?.status).toBe('rejected');
    if (rejected?.status === 'rejected') {
      expect(rejected.reason).toBeInstanceOf(NotFoundException);
      expect(rejected.reason).not.toBeInstanceOf(InternalServerErrorException);
    }
    expect(await prisma.room.findUnique({ where: { id: roomId } })).toBeNull();
  });

  it('resolves a concurrent update and delete without a server error', async () => {
    const ownerId = await createUser(prisma);
    const roomId = await createRoom(prisma, ownerId, 'Update race');
    const rooms = roomsOf(prisma);
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async (userId) => {
      if (userId === ownerId) {
        await barrier.wait();
      }
    });

    const results = await Promise.allSettled([
      rooms.update(ownerId, roomId, { title: 'Updated during delete' }),
      rooms.remove(ownerId, roomId),
    ]);

    expect(await prisma.room.findUnique({ where: { id: roomId } })).toBeNull();
    expect(results[1]?.status).toBe('fulfilled');
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(NotFoundException);
        expect(result.reason).not.toBeInstanceOf(InternalServerErrorException);
      }
    }
  });

  it('keeps a blocked owner from creating or changing a room', async () => {
    const adminId = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const ownerId = await createUser(prisma);
    const roomId = await createRoom(prisma, ownerId, 'Blocked owner');
    const rooms = roomsOf(prisma);
    const admin = new AdminUsersService(prisma as unknown as PrismaService);
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async (userId) => {
      if (userId === ownerId) {
        await barrier.wait();
      }
    });

    const created = await Promise.allSettled([
      admin.updateStatus(adminId, ownerId, true),
      rooms.create(ownerId, { title: 'Created while blocked' }),
    ]);

    expect(created[0]?.status).toBe('fulfilled');
    if (created[1]?.status === 'rejected') {
      expect(created[1].reason).toBeInstanceOf(UnauthorizedException);
      expect(created[1].reason).not.toBeInstanceOf(InternalServerErrorException);
    }
    const afterCreate = await prisma.room.count({
      where: { ownerId, title: 'Created while blocked' },
    });
    expect(afterCreate === 0 || afterCreate === 1).toBe(true);
    await expect(
      rooms.create(ownerId, { title: 'After the block' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(
      await prisma.room.count({
        where: { ownerId, title: 'Created while blocked' },
      }),
    ).toBe(afterCreate);

    await admin.updateStatus(adminId, ownerId, false);
    const second = createBarrier(2);
    setBeforeUserLockHook(async (userId) => {
      if (userId === ownerId) {
        await second.wait();
      }
    });
    const changed = await Promise.allSettled([
      admin.updateStatus(adminId, ownerId, true),
      rooms.update(ownerId, roomId, { title: 'Changed while blocked' }),
    ]);
    expect(changed[0]?.status).toBe('fulfilled');
    if (changed[1]?.status === 'rejected') {
      expect(changed[1].reason).toBeInstanceOf(UnauthorizedException);
    }
    const stored = await prisma.room.findUniqueOrThrow({ where: { id: roomId } });
    expect(['Blocked owner', 'Changed while blocked']).toContain(stored.title);
    const title = stored.title;
    await expect(
      rooms.update(ownerId, roomId, { title: 'After the second block' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(
      (await prisma.room.findUniqueOrThrow({ where: { id: roomId } })).title,
    ).toBe(title);
  });
});

function roomsOf(prisma: PrismaClient): RoomsService {
  const database = prisma as unknown as PrismaService;
  return new RoomsService(database, new RoomAccessService(database));
}

async function createUser(
  prisma: PrismaClient,
  globalRole: GlobalRole = GlobalRole.USER,
): Promise<string> {
  const created = await prisma.user.create({
    data: {
      email: `${randomUUID()}${EMAIL_SUFFIX}`,
      displayName: 'Integration User',
      passwordHash: 'integration-password-hash',
      globalRole,
      emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
      disabledAt: null,
    },
    select: { id: true },
  });
  return created.id;
}

async function createRoom(
  prisma: PrismaClient,
  ownerId: string,
  title: string,
): Promise<string> {
  const created = await prisma.room.create({
    data: { ownerId, title, description: '' },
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
  await prisma.room.deleteMany({ where: { ownerId: { in: ids } } });
  await prisma.playlist.deleteMany({ where: { ownerId: { in: ids } } });
  await prisma.videoModerationAction.deleteMany({
    where: { actorId: { in: ids } },
  });
  await prisma.videoFile.deleteMany({
    where: { video: { ownerId: { in: ids } } },
  });
  await prisma.video.deleteMany({ where: { ownerId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}

function createBarrier(parties: number): { wait: () => Promise<void> } {
  let arrived = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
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
