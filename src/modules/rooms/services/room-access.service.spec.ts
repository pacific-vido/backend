import { randomUUID } from 'node:crypto';
import {
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { PrismaService } from '../../../database/prisma.service.js';
import { GlobalRole } from '../../../generated/prisma/client.js';
import { InMemoryAuthDatabase } from '../../../../test/support/in-memory-auth-db.js';
import type { StoredRoom } from '../../../../test/support/in-memory-room-delegate.js';
import { ROOM_NOT_FOUND_MESSAGE } from '../policies/room-access.policy.js';
import { RoomAccessService, type RoomDb } from './room-access.service.js';

describe('RoomAccessService', () => {
  it('treats the owner as OWNER without a membership row', async () => {
    const { database, access } = setup();
    const ownerId = randomUUID();
    const room = seedRoom(database, ownerId);

    await expect(access.getRoomRole(room.id, ownerId)).resolves.toBe('OWNER');
    await expect(access.requireRoomOwner(room.id, ownerId)).resolves.toMatchObject({
      role: 'OWNER',
      room: { id: room.id, ownerId },
    });
    expect(database.roomMembers).toEqual([]);
  });

  it('reads EDITOR and VIEWER from membership', async () => {
    const { database, access } = setup();
    const ownerId = randomUUID();
    const editorId = randomUUID();
    const viewerId = randomUUID();
    const room = seedRoom(database, ownerId);
    seedMember(database, room.id, editorId, 'EDITOR');
    seedMember(database, room.id, viewerId, 'VIEWER');

    await expect(access.getRoomRole(room.id, editorId)).resolves.toBe('EDITOR');
    await expect(access.getRoomRole(room.id, viewerId)).resolves.toBe('VIEWER');
    await expect(
      access.requireRoomRole(room.id, editorId, ['EDITOR', 'VIEWER']),
    ).resolves.toMatchObject({ role: 'EDITOR' });
    await expect(
      access.requireRoomRole(room.id, viewerId, ['EDITOR', 'VIEWER']),
    ).resolves.toMatchObject({ role: 'VIEWER' });
  });

  it('gives no access without membership, including moderator and super admin', async () => {
    const { database, access } = setup();
    const ownerId = randomUUID();
    const strangerId = randomUUID();
    const moderatorId = seedUser(database, GlobalRole.MODERATOR);
    const superAdminId = seedUser(database, GlobalRole.SUPER_ADMIN);
    const room = seedRoom(database, ownerId);

    await expect(access.getRoomRole(room.id, strangerId)).resolves.toBeNull();
    await expect(access.getRoomRole(room.id, moderatorId)).resolves.toBeNull();
    await expect(access.getRoomRole(room.id, superAdminId)).resolves.toBeNull();
    await expect(
      access.requireRoomAccess(room.id, superAdminId),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects an editor or viewer owner check and allows several roles', async () => {
    const { database, access } = setup();
    const ownerId = randomUUID();
    const editorId = randomUUID();
    const viewerId = randomUUID();
    const room = seedRoom(database, ownerId);
    seedMember(database, room.id, editorId, 'EDITOR');
    seedMember(database, room.id, viewerId, 'VIEWER');

    await expect(
      access.requireRoomRole(room.id, ownerId, ['OWNER', 'EDITOR']),
    ).resolves.toMatchObject({ role: 'OWNER' });
    await expect(access.requireRoomOwner(room.id, editorId)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(access.requireRoomOwner(room.id, viewerId)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      access.requireRoomRole(room.id, viewerId, ['EDITOR']),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('uses the same not-found error for a missing room and an inaccessible room', async () => {
    const { database, access } = setup();
    const ownerId = randomUUID();
    const strangerId = randomUUID();
    const room = seedRoom(database, ownerId);

    const missing = await rejection(
      access.requireRoomAccess(randomUUID(), strangerId),
    );
    const hidden = await rejection(access.requireRoomAccess(room.id, strangerId));

    expect(missing).toBeInstanceOf(NotFoundException);
    expect(hidden).toBeInstanceOf(NotFoundException);
    expect(missing.getResponse()).toEqual(hidden.getResponse());
    expect(JSON.stringify(missing.getResponse())).toContain(ROOM_NOT_FOUND_MESSAGE);
    expect(JSON.stringify(missing.getResponse())).not.toContain(room.title);
  });

  it('sees a room created in the same transaction and drops it on rollback', async () => {
    const { database, access } = setup();
    const ownerId = randomUUID();

    await expect(
      database.client.$transaction(async (tx) => {
        const created = await tx.room.create({
          data: {
            ownerId,
            title: 'Uncommitted',
            description: '',
          },
        });
        const role = await access.getRoomRole(
          String(created.id),
          ownerId,
          tx as unknown as RoomDb,
        );
        expect(role).toBe('OWNER');
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');

    expect(database.rooms).toEqual([]);
  });

  it('sees a membership role change and loses access when the row is removed', async () => {
    const { database, access } = setup();
    const ownerId = randomUUID();
    const memberId = randomUUID();
    const room = seedRoom(database, ownerId);
    const membership = seedMember(database, room.id, memberId, 'EDITOR');

    await expect(access.getRoomRole(room.id, memberId)).resolves.toBe('EDITOR');
    membership.role = 'VIEWER';
    await expect(access.getRoomRole(room.id, memberId)).resolves.toBe('VIEWER');

    database.roomMembers.splice(0, database.roomMembers.length);
    await expect(access.getRoomRole(room.id, memberId)).resolves.toBeNull();
    await expect(access.requireRoomAccess(room.id, memberId)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(access.getRoomRole(room.id, ownerId)).resolves.toBe('OWNER');
  });
});

function setup(): {
  database: InMemoryAuthDatabase;
  access: RoomAccessService;
} {
  const database = new InMemoryAuthDatabase();
  const access = new RoomAccessService(
    database.client as unknown as PrismaService,
  );
  return { database, access };
}

function seedUser(database: InMemoryAuthDatabase, globalRole: string): string {
  const id = randomUUID();
  database.users.push({
    id,
    email: `${id}@example.com`,
    displayName: 'Room Actor',
    passwordHash: 'hash',
    globalRole,
    emailVerifiedAt: new Date('2026-06-01T00:00:00.000Z'),
    disabledAt: null,
  });
  return id;
}

function seedRoom(database: InMemoryAuthDatabase, ownerId: string): StoredRoom {
  const now = new Date('2026-06-01T00:00:00.000Z');
  const room: StoredRoom = {
    id: randomUUID(),
    ownerId,
    title: 'Private room',
    description: 'Notes',
    createdAt: now,
    updatedAt: now,
  };
  database.rooms.push(room);
  return room;
}

function seedMember(
  database: InMemoryAuthDatabase,
  roomId: string,
  userId: string,
  role: 'EDITOR' | 'VIEWER',
): { role: 'EDITOR' | 'VIEWER' } {
  const membership = {
    id: randomUUID(),
    roomId,
    userId,
    role,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
  };
  database.roomMembers.push(membership);
  return membership;
}

async function rejection(promise: Promise<unknown>): Promise<NotFoundException> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(NotFoundException);
    return error as NotFoundException;
  }
  throw new Error('room access was granted');
}
