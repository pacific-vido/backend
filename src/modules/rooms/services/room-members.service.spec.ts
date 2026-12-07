import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../../database/prisma.service.js';
import { setBeforeUserLockHook } from '../../../database/locks/user-lock.js';
import { GlobalRole } from '../../../generated/prisma/client.js';
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from '../../../../test/support/in-memory-auth-db.js';
import type { StoredRoomInvitation } from '../../../../test/support/in-memory-room-delegate.js';
import {
  OWNER_CANNOT_BE_REMOVED_MESSAGE,
  OWNER_CANNOT_LEAVE_MESSAGE,
  OWNER_ROLE_CANNOT_CHANGE_MESSAGE,
  ROOM_MEMBER_NOT_FOUND_MESSAGE,
} from '../policies/room-membership.policy.js';
import { ROOM_NOT_FOUND_MESSAGE } from '../policies/room-access.policy.js';
import { RoomsService } from '../rooms.service.js';
import { RoomAccessService } from './room-access.service.js';
import { RoomMembersService } from './room-members.service.js';

describe('RoomMembersService', () => {
  let database: InMemoryAuthDatabase;
  let members: RoomMembersService;
  let rooms: RoomsService;
  let errorLog: ReturnType<typeof vi.spyOn>;

  afterEach(() => {
    setBeforeUserLockHook(undefined);
    errorLog?.mockRestore();
  });

  it('lists members for owner, editor, and viewer and hides the room from everyone else', async () => {
    const owner = boot('Owner Ada', 'owner@example.com');
    const editor = seedUser(database, 'Editor Bo', 'editor@example.com');
    const viewer = seedUser(database, 'Viewer Cy', 'viewer@example.com');
    const stranger = seedUser(database, 'Stranger', 'stranger@example.com');
    const admin = seedUser(database, 'Admin', 'admin@example.com', {
      globalRole: GlobalRole.SUPER_ADMIN,
    });
    const room = await rooms.create(owner.id, { title: 'Training' });
    seedMember(database, room.id, editor.id, 'EDITOR', '2026-06-02T00:00:00.000Z');
    seedMember(database, room.id, viewer.id, 'VIEWER', '2026-06-03T00:00:00.000Z');

    const asOwner = await members.list(owner.id, room.id);
    const asEditor = await members.list(editor.id, room.id);
    const asViewer = await members.list(viewer.id, room.id);
    const hidden = await rejection(members.list(stranger.id, room.id));
    const asAdmin = await rejection(members.list(admin.id, room.id));
    const missing = await rejection(members.list(owner.id, randomUUID()));

    expect(asOwner.items.map((item) => [item.userId, item.role, item.displayName])).toEqual([
      [owner.id, 'OWNER', 'Owner Ada'],
      [editor.id, 'EDITOR', 'Editor Bo'],
      [viewer.id, 'VIEWER', 'Viewer Cy'],
    ]);
    expect(asEditor).toEqual(asOwner);
    expect(asViewer).toEqual(asOwner);
    expect(hidden.getResponse()).toEqual(missing.getResponse());
    expect(asAdmin.getResponse()).toEqual(missing.getResponse());
    expect(JSON.stringify(asOwner)).not.toContain('@');
    expect(JSON.stringify(asOwner)).not.toContain('passwordHash');
    expect(JSON.stringify(asOwner)).not.toContain('SUPER_ADMIN');
    expect(Object.keys(asOwner.items[0] ?? {}).sort()).toEqual([
      'displayName',
      'joinedAt',
      'role',
      'userId',
    ]);
  });

  it('lets only the owner change a member between editor and viewer', async () => {
    const owner = boot('Owner Ada', 'owner@example.com');
    const editor = seedUser(database, 'Editor Bo', 'editor@example.com');
    const viewer = seedUser(database, 'Viewer Cy', 'viewer@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    seedMember(database, room.id, editor.id, 'EDITOR');
    seedMember(database, room.id, viewer.id, 'VIEWER');

    const updated = await members.updateRole(owner.id, room.id, editor.id, 'VIEWER');
    const unchanged = await members.updateRole(
      owner.id,
      room.id,
      editor.id,
      'VIEWER',
    );

    expect(updated).toMatchObject({ userId: editor.id, role: 'VIEWER' });
    expect(unchanged.role).toBe('VIEWER');
    expect(database.roomMembers.find((entry) => entry.userId === editor.id)?.role).toBe(
      'VIEWER',
    );
    await expect(rooms.getById(editor.id, room.id)).resolves.toMatchObject({
      myRole: 'VIEWER',
    });
    await expect(
      members.updateRole(editor.id, room.id, viewer.id, 'EDITOR'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      members.updateRole(viewer.id, room.id, editor.id, 'EDITOR'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      members.updateRole(owner.id, room.id, owner.id, 'EDITOR'),
    ).rejects.toThrow(OWNER_ROLE_CANNOT_CHANGE_MESSAGE);
    await expect(
      members.updateRole(owner.id, room.id, randomUUID(), 'EDITOR'),
    ).rejects.toThrow(ROOM_MEMBER_NOT_FOUND_MESSAGE);
    await expect(
      members.updateRole(owner.id, room.id, editor.id, 'OWNER'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(database.rooms[0]?.ownerId).toBe(owner.id);
    expect(database.roomMembers.some((entry) => entry.userId === owner.id)).toBe(
      false,
    );
  });

  it('removes a member immediately and revokes that email invitations only', async () => {
    const owner = boot('Owner Ada', 'owner@example.com');
    const editor = seedUser(database, 'Editor Bo', 'editor@example.com');
    const other = seedUser(database, 'Other', 'other@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    const second = await rooms.create(other.id, { title: 'Other room' });
    seedMember(database, room.id, editor.id, 'EDITOR');
    seedMember(database, second.id, editor.id, 'VIEWER');
    const pending = seedInvitation(database, room.id, owner.id, editor.email, 'PENDING');
    const accepted = seedInvitation(
      database,
      room.id,
      owner.id,
      editor.email,
      'ACCEPTED',
      editor.id,
    );
    const kept = seedInvitation(database, room.id, owner.id, other.email, 'PENDING');

    await members.remove(owner.id, room.id, editor.id);

    expect(database.roomMembers.some((entry) => entry.roomId === room.id)).toBe(
      false,
    );
    expect(
      database.roomMembers.some(
        (entry) => entry.roomId === second.id && entry.userId === editor.id,
      ),
    ).toBe(true);
    expect(invitationStatus(database, pending)).toBe('REVOKED');
    expect(invitationStatus(database, accepted)).toBe('REVOKED');
    expect(invitationStatus(database, kept)).toBe('PENDING');
    await expect(rooms.getById(editor.id, room.id)).rejects.toThrow(
      ROOM_NOT_FOUND_MESSAGE,
    );
    await expect(rooms.list(editor.id, { scope: 'shared' })).resolves.toMatchObject({
      items: [{ id: second.id, myRole: 'VIEWER' }],
    });
    await expect(rooms.list(owner.id, { scope: 'owned' })).resolves.toMatchObject({
      items: [{ id: room.id, myRole: 'OWNER' }],
    });
    await expect(
      members.remove(owner.id, room.id, owner.id),
    ).rejects.toThrow(OWNER_CANNOT_BE_REMOVED_MESSAGE);
    await expect(
      members.remove(editor.id, second.id, editor.id),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(database.rooms.find((entry) => entry.id === room.id)?.ownerId).toBe(
      owner.id,
    );
  });

  it('lets an editor or viewer leave and refuses the owner', async () => {
    const owner = boot('Owner Ada', 'owner@example.com');
    const editor = seedUser(database, 'Editor Bo', 'editor@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    seedMember(database, room.id, editor.id, 'EDITOR');
    seedInvitation(database, room.id, owner.id, editor.email, 'ACCEPTED', editor.id);

    await expect(members.leave(owner.id, room.id)).rejects.toThrow(
      OWNER_CANNOT_LEAVE_MESSAGE,
    );
    await members.leave(editor.id, room.id);

    expect(database.roomMembers).toEqual([]);
    expect(database.roomInvitations[0]?.status).toBe('REVOKED');
    await expect(rooms.list(editor.id, { scope: 'shared' })).resolves.toMatchObject({
      items: [],
      pagination: { total: 0 },
    });
    await expect(rooms.list(editor.id, { scope: 'all' })).resolves.toMatchObject({
      items: [],
    });
    await expect(rooms.getById(editor.id, room.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(members.leave(editor.id, room.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rejects a disabled actor before changing membership', async () => {
    const owner = boot('Owner Ada', 'owner@example.com');
    const editor = seedUser(database, 'Editor Bo', 'editor@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    seedMember(database, room.id, editor.id, 'EDITOR');
    owner.disabledAt = new Date('2026-06-04T00:00:00.000Z');
    editor.disabledAt = new Date('2026-06-04T00:00:00.000Z');

    await expect(
      members.updateRole(owner.id, room.id, editor.id, 'VIEWER'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      members.remove(owner.id, room.id, editor.id),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(members.leave(editor.id, room.id)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(database.roomMembers).toHaveLength(1);
    expect(database.roomMembers[0]?.role).toBe('EDITOR');
  });

  function boot(displayName: string, email: string): StoredUser {
    database = new InMemoryAuthDatabase();
    const access = new RoomAccessService(
      database.client as unknown as PrismaService,
    );
    members = new RoomMembersService(
      database.client as unknown as PrismaService,
      access,
    );
    rooms = new RoomsService(database.client as unknown as PrismaService, access);
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    return seedUser(database, displayName, email);
  }
});

function seedUser(
  database: InMemoryAuthDatabase,
  displayName: string,
  email: string,
  overrides: Partial<StoredUser> = {},
): StoredUser {
  const user: StoredUser = {
    id: randomUUID(),
    email,
    displayName,
    passwordHash: 'hash',
    globalRole: GlobalRole.USER,
    emailVerifiedAt: new Date('2026-06-01T00:00:00.000Z'),
    disabledAt: null,
    ...overrides,
  };
  database.users.push(user);
  return user;
}

function seedMember(
  database: InMemoryAuthDatabase,
  roomId: string,
  userId: string,
  role: 'EDITOR' | 'VIEWER',
  createdAt = '2026-06-02T00:00:00.000Z',
): void {
  database.roomMembers.push({
    id: randomUUID(),
    roomId,
    userId,
    role,
    createdAt: new Date(createdAt),
  });
}

function seedInvitation(
  database: InMemoryAuthDatabase,
  roomId: string,
  invitedById: string,
  email: string,
  status: StoredRoomInvitation['status'],
  acceptedById: string | null = null,
): string {
  const id = randomUUID();
  database.roomInvitations.push({
    id,
    roomId,
    email,
    invitedById,
    grantedRole: 'EDITOR',
    status,
    tokenHash: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
    expiresAt: new Date('2026-12-01T00:00:00.000Z'),
    acceptedAt: status === 'ACCEPTED' ? new Date('2026-06-02T00:00:00.000Z') : null,
    acceptedById: status === 'ACCEPTED' ? acceptedById : null,
    revokedAt: null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
  });
  return id;
}

function invitationStatus(
  database: InMemoryAuthDatabase,
  invitationId: string,
): string | undefined {
  return database.roomInvitations.find((entry) => entry.id === invitationId)?.status;
}

async function rejection(promise: Promise<unknown>): Promise<NotFoundException> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(NotFoundException);
    return error as NotFoundException;
  }
  throw new Error('member request succeeded');
}
