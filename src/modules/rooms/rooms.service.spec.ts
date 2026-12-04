import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import { setBeforeUserLockHook } from '../../database/locks/user-lock.js';
import { GlobalRole } from '../../generated/prisma/client.js';
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from '../../../test/support/in-memory-auth-db.js';
import { RoomsService } from './rooms.service.js';
import { RoomAccessService } from './services/room-access.service.js';
import type { RoomResponse } from './types/room.types.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const LATER = new Date('2026-06-02T12:00:00.000Z');

describe('RoomsService', () => {
  let database: InMemoryAuthDatabase;
  let service: RoomsService;
  let errorLog: ReturnType<typeof vi.spyOn>;

  afterEach(() => {
    setBeforeUserLockHook(undefined);
    vi.useRealTimers();
    errorLog?.mockRestore();
  });

  it('creates a room for the signed-in user and does not add the owner as a member', async () => {
    const actor = boot();

    const room = await service.create(actor.id, {
      title: '  Personal training  ',
      description: undefined,
    });

    expect(room).toMatchObject({
      title: 'Personal training',
      description: '',
      ownerId: actor.id,
      myRole: 'OWNER',
    });
    expect(roomKeys(room)).toEqual(responseKeys());
    expect(database.rooms).toEqual([
      expect.objectContaining({
        id: room.id,
        ownerId: actor.id,
        title: 'Personal training',
        description: '',
      }),
    ]);
    expect(database.roomMembers).toEqual([]);
    expect(database.lockKeys).toEqual([`user:${actor.id}`]);
    expect(database.lockKeys).not.toContain('global-admin');
  });

  it('lists only accessible rooms and reports the local role', async () => {
    const actor = boot();
    const other = seedUser(database);
    const owned = await service.create(actor.id, {
      title: 'Owned room',
      description: 'Mine',
    });
    const shared = await service.create(other.id, {
      title: 'Shared room',
      description: '',
    });
    const hidden = await service.create(other.id, {
      title: 'Hidden room',
      description: '',
    });
    setUpdatedAt(database, owned.id, new Date('2026-06-01T00:00:00.000Z'));
    setUpdatedAt(database, shared.id, new Date('2026-06-03T00:00:00.000Z'));
    setUpdatedAt(database, hidden.id, new Date('2026-06-04T00:00:00.000Z'));
    seedMember(database, shared.id, actor.id, 'EDITOR');
    const admin = seedUser(database, { globalRole: GlobalRole.SUPER_ADMIN });

    const all = await service.list(actor.id, {});
    const ownedOnly = await service.list(actor.id, { scope: 'owned' });
    const sharedOnly = await service.list(actor.id, { scope: 'shared' });
    const asAdmin = await service.list(admin.id, { scope: 'all' });

    expect(all.items.map((item) => [item.id, item.myRole])).toEqual([
      [shared.id, 'EDITOR'],
      [owned.id, 'OWNER'],
    ]);
    expect(all.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 2,
      totalPages: 1,
    });
    expect(ownedOnly.items.map((item) => item.id)).toEqual([owned.id]);
    expect(sharedOnly.items.map((item) => item.id)).toEqual([shared.id]);
    expect(asAdmin.items).toEqual([]);
    expect(asAdmin.pagination.totalPages).toBe(0);
    expect(all.items.some((item) => item.id === hidden.id)).toBe(false);
    expect(JSON.stringify(all)).not.toContain('members');
    expect(JSON.stringify(all)).not.toContain('passwordHash');
    expect(roomKeys(all.items[0])).toEqual(responseKeys());
  });

  it('searches by a literal case-insensitive title and paginates a stable order', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const actor = boot();
    const percent = await service.create(actor.id, { title: '100% ready' });
    const plain = await service.create(actor.id, { title: '100 ready' });
    const underscored = await service.create(actor.id, { title: 'a_b notes' });
    const wildcard = await service.create(actor.id, { title: 'axb notes' });
    setUpdatedAt(database, percent.id, NOW);
    setUpdatedAt(database, plain.id, NOW);
    setUpdatedAt(database, underscored.id, LATER);
    setUpdatedAt(database, wildcard.id, LATER);

    const found = await service.list(actor.id, { search: '  %  ' });
    const literalUnderscore = await service.list(actor.id, { search: 'a_b' });
    const mixedCase = await service.list(actor.id, { search: 'READY' });
    const page = await service.list(actor.id, { page: 2, limit: 2 });

    expect(found.items.map((item) => item.id)).toEqual([percent.id]);
    expect(literalUnderscore.items.map((item) => item.id)).toEqual([
      underscored.id,
    ]);
    expect(mixedCase.items.map((item) => item.id).sort()).toEqual(
      [percent.id, plain.id].sort(),
    );
    expect(page.pagination).toEqual({
      page: 2,
      limit: 2,
      total: 4,
      totalPages: 2,
    });
    expect(page.items).toHaveLength(2);
    const ordered = [...database.rooms].sort((left, right) => {
      const updated = right.updatedAt.getTime() - left.updatedAt.getTime();
      if (updated !== 0) {
        return updated;
      }
      return left.id < right.id ? 1 : -1;
    });
    const listed = await service.list(actor.id, { limit: 4 });
    expect(listed.items.map((item) => item.id)).toEqual(
      ordered.map((room) => room.id),
    );
  });

  it('rejects invalid pagination, search, and scope before reading rooms', async () => {
    const actor = boot();

    await expect(service.list(actor.id, { page: 0 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.list(actor.id, { limit: 101 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      service.list(actor.id, { search: 'a'.repeat(101) }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.list(actor.id, { scope: 'public' as 'all' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns one accessible room and hides missing or foreign rooms the same way', async () => {
    const actor = boot();
    const other = seedUser(database);
    const room = await service.create(actor.id, {
      title: 'Owned room',
      description: 'Notes',
    });
    const foreign = await service.create(other.id, { title: 'Foreign room' });
    seedMember(database, room.id, other.id, 'VIEWER');

    await expect(service.getById(other.id, room.id)).resolves.toMatchObject({
      id: room.id,
      myRole: 'VIEWER',
    });
    const missing = await rejection(service.getById(actor.id, randomUUID()));
    const hidden = await rejection(service.getById(actor.id, foreign.id));
    expect(missing.getResponse()).toEqual(hidden.getResponse());
    await expect(service.getById(actor.id, 'not-a-uuid')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('lets the owner change title or description and skips an unchanged write', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const actor = boot();
    const created = await service.create(actor.id, {
      title: 'Original',
      description: 'Notes',
    });
    vi.setSystemTime(LATER);

    const renamed = await service.update(actor.id, created.id, {
      title: 'Updated room title',
    });
    const described = await service.update(actor.id, created.id, {
      description: '',
    });
    const writesBefore = database.roomWriteCount;
    const unchanged = await service.update(actor.id, created.id, {
      title: 'Updated room title',
      description: '',
    });

    expect(renamed.title).toBe('Updated room title');
    expect(renamed.description).toBe('Notes');
    expect(renamed.updatedAt).toBe(LATER.toISOString());
    expect(described.description).toBe('');
    expect(unchanged.updatedAt).toBe(described.updatedAt);
    expect(database.roomWriteCount).toBe(writesBefore);
    expect(database.lockKeys.filter((key) => key.startsWith('room:'))).toEqual([
      `room:${created.id}`,
      `room:${created.id}`,
      `room:${created.id}`,
    ]);
  });

  it('refuses edits from an editor, a viewer, a stranger, and a super admin', async () => {
    const actor = boot();
    const editor = seedUser(database);
    const viewer = seedUser(database);
    const stranger = seedUser(database);
    const admin = seedUser(database, { globalRole: GlobalRole.SUPER_ADMIN });
    const room = await service.create(actor.id, { title: 'Owned room' });
    seedMember(database, room.id, editor.id, 'EDITOR');
    seedMember(database, room.id, viewer.id, 'VIEWER');

    await expect(
      service.update(editor.id, room.id, { title: 'Changed' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.update(viewer.id, room.id, { title: 'Changed' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.update(stranger.id, room.id, { title: 'Changed' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.update(admin.id, room.id, { title: 'Changed' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(database.rooms.find((entry) => entry.id === room.id)?.title).toBe(
      'Owned room',
    );
  });

  it('lets only the owner delete and turns a concurrent delete into not found', async () => {
    const actor = boot();
    const editor = seedUser(database);
    const stranger = seedUser(database);
    const room = await service.create(actor.id, { title: 'Owned room' });
    const other = await service.create(actor.id, { title: 'Other room' });
    seedMember(database, room.id, editor.id, 'EDITOR');

    await expect(service.remove(editor.id, room.id)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.remove(stranger.id, room.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await service.remove(actor.id, room.id);
    await expect(service.getById(actor.id, room.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(database.rooms.map((entry) => entry.id)).toEqual([other.id]);
    expect(database.roomMembers).toEqual([]);

    setBeforeUserLockHook(async () => {
      const index = database.rooms.findIndex((entry) => entry.id === other.id);
      if (index >= 0) {
        database.rooms.splice(index, 1);
      }
    });
    await expect(service.remove(actor.id, other.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('does not return 500 when an update loses the row or the write fails closed', async () => {
    const actor = boot();
    const room = await service.create(actor.id, {
      title: 'Owned room',
      description: 'Notes',
    });
    database.missNextRoomWrite = true;

    await expect(
      service.update(actor.id, room.id, { title: 'Lost update' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(database.rooms.find((entry) => entry.id === room.id)?.title).toBe(
      'Owned room',
    );

    database.failNextRoomWrite = true;
    await expect(
      service.update(actor.id, room.id, { title: 'Broken update' }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(database.rooms.find((entry) => entry.id === room.id)?.title).toBe(
      'Owned room',
    );
    expect(errorLog).toHaveBeenCalled();
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('Broken update');
  });

  it('serializes two deletes and an update racing a delete without a server error', async () => {
    const actor = boot();
    const first = await service.create(actor.id, { title: 'First room' });
    const second = await service.create(actor.id, { title: 'Second room' });

    const deleted = await Promise.allSettled([
      service.remove(actor.id, first.id),
      service.remove(actor.id, first.id),
    ]);
    expect(database.rooms.some((entry) => entry.id === first.id)).toBe(false);
    expect(rejectedReasons(deleted).every((error) => error instanceof NotFoundException)).toBe(
      true,
    );
    expect(rejectedReasons(deleted).some((error) => error instanceof InternalServerErrorException)).toBe(
      false,
    );

    const raced = await Promise.allSettled([
      service.update(actor.id, second.id, { title: 'Race' }),
      service.remove(actor.id, second.id),
    ]);
    expect(database.rooms.some((entry) => entry.id === second.id)).toBe(false);
    expect(
      rejectedReasons(raced).every((error) => error instanceof NotFoundException),
    ).toBe(true);
  });

  it('refuses a write after the owner is disabled and keeps the room', async () => {
    const actor = boot();
    const existing = await service.create(actor.id, { title: 'Kept room' });
    setBeforeUserLockHook(async () => {
      actor.disabledAt = new Date();
    });

    await expect(
      service.create(actor.id, { title: 'Should not exist' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      service.update(actor.id, existing.id, { title: 'Should not change' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(database.rooms.map((entry) => entry.title)).toEqual(['Kept room']);
    expect(errorLog).not.toHaveBeenCalled();
  });

  function boot(): StoredUser {
    database = new InMemoryAuthDatabase();
    service = new RoomsService(
      database.client as unknown as PrismaService,
      new RoomAccessService(database.client as unknown as PrismaService),
    );
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    return seedUser(database);
  }
});

function seedUser(
  database: InMemoryAuthDatabase,
  overrides: Partial<StoredUser> = {},
): StoredUser {
  const id = overrides.id ?? randomUUID();
  const user: StoredUser = {
    id,
    email: overrides.email ?? `${id}@example.com`,
    displayName: 'Room Actor',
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
): void {
  database.roomMembers.push({
    id: randomUUID(),
    roomId,
    userId,
    role,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
  });
}

function setUpdatedAt(
  database: InMemoryAuthDatabase,
  roomId: string,
  updatedAt: Date,
): void {
  const room = database.rooms.find((entry) => entry.id === roomId);
  if (!room) {
    throw new Error('room missing');
  }
  room.updatedAt = updatedAt;
}

function responseKeys(): string[] {
  return [
    'createdAt',
    'description',
    'id',
    'myRole',
    'ownerId',
    'title',
    'updatedAt',
  ];
}

function roomKeys(room: RoomResponse | undefined): string[] {
  return Object.keys(room ?? {}).sort();
}

async function rejection(promise: Promise<unknown>): Promise<NotFoundException> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(NotFoundException);
    return error as NotFoundException;
  }
  throw new Error('room request succeeded');
}

function rejectedReasons(
  results: PromiseSettledResult<unknown>[],
): unknown[] {
  return results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
}
