import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../../database/prisma.service.js';
import { setBeforeUserLockHook } from '../../../database/locks/user-lock.js';
import { GlobalRole } from '../../../generated/prisma/client.js';
import { EmailService } from '../../email/email.service.js';
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from '../../../../test/support/in-memory-auth-db.js';
import {
  INVITATION_EMAIL_FAILED_MESSAGE,
  INVITATION_EXISTS_MESSAGE,
  INVITATION_INVALID_MESSAGE,
  INVITATION_MEMBER_MESSAGE,
  INVITATION_OWNER_MESSAGE,
  INVITATION_RATE_LIMIT_MESSAGE,
} from '../policies/room-membership.policy.js';
import { ROOM_FORBIDDEN_MESSAGE } from '../policies/room-access.policy.js';
import { RoomsService } from '../rooms.service.js';
import { InvitationRateLimitService } from './invitation-rate-limit.service.js';
import {
  INVITATION_CREATE_MAX_ATTEMPTS,
} from './invitation-rate-limit.service.js';
import { InvitationTokenService } from './invitation-token.service.js';
import { RoomAccessService } from './room-access.service.js';
import { RoomInvitationsService } from './room-invitations.service.js';

describe('RoomInvitationsService', () => {
  let database: InMemoryAuthDatabase;
  let service: RoomInvitationsService;
  let rooms: RoomsService;
  let send: ReturnType<typeof vi.fn>;
  let errorLog: ReturnType<typeof vi.spyOn>;

  afterEach(() => {
    setBeforeUserLockHook(undefined);
    errorLog?.mockRestore();
  });

  it('creates one invitation for a normalized email and stores only the hash', async () => {
    const owner = boot('Ada Owner');
    const room = await rooms.create(owner.id, { title: 'Training' });

    const created = await invite(owner.id, room.id, '  Guest@Example.COM ', 'EDITOR');
    const listed = await service.list(owner.id, room.id);

    expect(created.response).toMatchObject({
      email: 'guest@example.com',
      grantedRole: 'EDITOR',
      status: 'PENDING',
    });
    expect(created.response).not.toHaveProperty('token');
    expect(created.response).not.toHaveProperty('tokenHash');
    expect(listed.items).toEqual([created.response]);
    expect(database.roomInvitations).toHaveLength(1);
    expect(database.roomInvitations[0]).toMatchObject({
      email: 'guest@example.com',
      grantedRole: 'EDITOR',
      status: 'PENDING',
      invitedById: owner.id,
    });
    expect(database.roomInvitations[0]?.tokenHash).toBe(
      createHash('sha256').update(created.rawToken).digest('hex'),
    );
    expect(database.roomInvitations[0]?.tokenHash).not.toBe(created.rawToken);
    expect(JSON.stringify(listed)).not.toContain(created.rawToken);
    expect(JSON.stringify(listed)).not.toContain(
      database.roomInvitations[0]?.tokenHash,
    );
    expect(loggedText()).not.toContain(created.rawToken);
    const start = database.lockKeys.length;
    await invite(owner.id, room.id, 'second@example.com', 'VIEWER');
    expect(database.lockKeys.slice(start)).toEqual([
      `user:${owner.id}`,
      `room:${room.id}`,
      `invitation:${room.id}:second@example.com`,
    ]);
    expect(database.lockKeys).not.toContain('global-admin');
  });

  it('rejects owner, member, duplicate, and invalid role invitations', async () => {
    const owner = boot('Ada Owner');
    const member = seedUser(database, 'Bo Member', 'member@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    database.roomMembers.push({
      id: randomUUID(),
      roomId: room.id,
      userId: member.id,
      role: 'VIEWER',
      createdAt: new Date('2026-06-02T00:00:00.000Z'),
    });

    await expect(
      service.create(owner.id, room.id, { email: owner.email, role: 'EDITOR' }),
    ).rejects.toThrow(INVITATION_OWNER_MESSAGE);
    await expect(
      service.create(owner.id, room.id, {
        email: '  Member@Example.com ',
        role: 'EDITOR',
      }),
    ).rejects.toThrow(INVITATION_MEMBER_MESSAGE);
    const first = await invite(owner.id, room.id, 'guest@example.com', 'VIEWER');
    await expect(
      service.create(owner.id, room.id, {
        email: 'GUEST@example.com',
        role: 'EDITOR',
      }),
    ).rejects.toThrow(INVITATION_EXISTS_MESSAGE);
    await expect(
      service.create(owner.id, room.id, {
        email: 'new@example.com',
        role: 'OWNER',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(database.roomInvitations).toHaveLength(1);
    expect(database.roomInvitations[0]?.id).toBe(first.response.id);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('replaces an expired pending invitation and rejects an expired token', async () => {
    const owner = boot('Ada Owner');
    const guest = seedUser(database, 'Guest', 'guest@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    const expired = await invite(owner.id, room.id, guest.email, 'EDITOR');
    const stored = database.roomInvitations[0];
    if (!stored) {
      throw new Error('invitation missing');
    }
    stored.expiresAt = new Date('2026-01-01T00:00:00.000Z');

    await expect(service.accept(guest.id, expired.rawToken)).rejects.toThrow(
      INVITATION_INVALID_MESSAGE,
    );
    expect(database.roomMembers).toEqual([]);
    expect(database.roomInvitations[0]?.status).toBe('EXPIRED');

    const replacement = await invite(owner.id, room.id, guest.email, 'VIEWER');
    expect(database.roomInvitations.map((entry) => entry.status).sort()).toEqual([
      'EXPIRED',
      'PENDING',
    ]);
    await expect(service.accept(guest.id, expired.rawToken)).rejects.toThrow(
      INVITATION_INVALID_MESSAGE,
    );
    const accepted = await service.accept(guest.id, replacement.rawToken);
    expect(accepted.myRole).toBe('VIEWER');
  });

  it('lets the owner revoke a pending invitation and then rejects the token', async () => {
    const owner = boot('Ada Owner');
    const guest = seedUser(database, 'Guest', 'guest@example.com');
    const editor = seedUser(database, 'Editor', 'editor@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    database.roomMembers.push({
      id: randomUUID(),
      roomId: room.id,
      userId: editor.id,
      role: 'EDITOR',
      createdAt: new Date('2026-06-02T00:00:00.000Z'),
    });
    const created = await invite(owner.id, room.id, guest.email, 'EDITOR');

    await expect(
      service.revoke(editor.id, room.id, created.response.id),
    ).rejects.toThrow(ROOM_FORBIDDEN_MESSAGE);
    await service.revoke(owner.id, room.id, created.response.id);
    await expect(
      service.revoke(owner.id, room.id, created.response.id),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.accept(guest.id, created.rawToken)).rejects.toThrow(
      INVITATION_INVALID_MESSAGE,
    );
    expect(database.roomMembers).toHaveLength(1);
    expect(database.roomInvitations[0]?.status).toBe('REVOKED');
    expect(database.roomInvitations[0]?.revokedAt).toBeInstanceOf(Date);
  });

  it('accepts once for the verified invited email and refuses the other cases', async () => {
    const owner = boot('Ada Owner');
    const guest = seedUser(database, 'Guest', 'guest@example.com');
    const other = seedUser(database, 'Other', 'other@example.com');
    const unverified = seedUser(database, 'Unverified', 'new@example.com', {
      emailVerifiedAt: null,
    });
    const room = await rooms.create(owner.id, { title: 'Training' });
    const hidden = await rooms.create(owner.id, { title: 'Hidden' });
    const created = await invite(owner.id, room.id, guest.email, 'EDITOR');
    const wrong = await invite(owner.id, room.id, other.email, 'VIEWER');
    const pendingUnverified = await invite(
      owner.id,
      room.id,
      unverified.email,
      'VIEWER',
    );

    await expect(service.accept(other.id, created.rawToken)).rejects.toThrow(
      INVITATION_INVALID_MESSAGE,
    );
    await expect(
      service.accept(unverified.id, pendingUnverified.rawToken),
    ).rejects.toThrow(INVITATION_INVALID_MESSAGE);
    expect(database.roomMembers).toEqual([]);
    expect(
      database.roomInvitations.find((entry) => entry.email === unverified.email)
        ?.status,
    ).toBe('PENDING');

    const accepted = await service.accept(guest.id, created.rawToken);
    await expect(service.accept(guest.id, created.rawToken)).rejects.toThrow(
      INVITATION_INVALID_MESSAGE,
    );

    expect(accepted).toMatchObject({
      id: room.id,
      myRole: 'EDITOR',
      ownerId: owner.id,
    });
    expect(database.roomMembers).toEqual([
      expect.objectContaining({
        roomId: room.id,
        userId: guest.id,
        role: 'EDITOR',
      }),
    ]);
    expect(
      database.roomInvitations.find((entry) => entry.id === created.response.id),
    ).toMatchObject({
      status: 'ACCEPTED',
      acceptedById: guest.id,
    });
    const shared = await rooms.list(guest.id, { scope: 'shared' });
    const owned = await rooms.list(guest.id, { scope: 'owned' });
    const all = await rooms.list(guest.id, { scope: 'all' });
    expect(shared.items.map((item) => item.id)).toEqual([room.id]);
    expect(owned.items).toEqual([]);
    expect(all.items.map((item) => [item.id, item.myRole])).toEqual([
      [room.id, 'EDITOR'],
    ]);
    await expect(rooms.getById(guest.id, room.id)).resolves.toMatchObject({
      myRole: 'EDITOR',
    });
    await expect(rooms.getById(guest.id, hidden.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(rooms.update(guest.id, room.id, { title: 'Hijack' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(database.roomInvitations.find((entry) => entry.email === other.email)?.status).toBe(
      'PENDING',
    );
    expect(wrong.response.email).toBe(other.email);
  });

  it('does not give a super admin or a stranger the invitation list or the room', async () => {
    const owner = boot('Ada Owner');
    const admin = seedUser(database, 'Admin', 'admin@example.com', {
      globalRole: GlobalRole.SUPER_ADMIN,
    });
    const stranger = seedUser(database, 'Stranger', 'stranger@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    const created = await invite(owner.id, room.id, 'guest@example.com', 'VIEWER');

    const missing = await rejection(service.list(stranger.id, room.id));
    const asAdmin = await rejection(service.list(admin.id, room.id));
    expect(missing.getResponse()).toEqual(asAdmin.getResponse());
    await expect(
      service.create(admin.id, room.id, { email: 'x@example.com', role: 'EDITOR' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.accept(admin.id, created.rawToken)).rejects.toThrow(
      INVITATION_INVALID_MESSAGE,
    );
    expect(await rooms.list(admin.id, { scope: 'all' })).toMatchObject({
      items: [],
    });
    await expect(
      service.list(owner.id, room.id),
    ).resolves.toMatchObject({ items: [{ id: created.response.id }] });
  });

  it('stops when the invitation email is not sent and does not report success', async () => {
    const owner = boot('Ada Owner');
    const room = await rooms.create(owner.id, { title: 'Training' });
    send.mockRejectedValueOnce(new Error('token-should-not-leak'));

    await expect(
      service.create(owner.id, room.id, {
        email: 'guest@example.com',
        role: 'EDITOR',
      }),
    ).rejects.toThrow(INVITATION_EMAIL_FAILED_MESSAGE);
    expect(database.roomInvitations).toHaveLength(1);
    expect(database.roomInvitations[0]?.status).toBe('REVOKED');
    expect(loggedText()).not.toContain('token-should-not-leak');
    expect(loggedText()).not.toContain('guest@example.com');
    expect(loggedText()).toContain('Invitation email was not sent');
  });

  it('does not send mail when the invitation row is not stored', async () => {
    const owner = boot('Ada Owner');
    const room = await rooms.create(owner.id, { title: 'Training' });
    database.failNextInvitationWrite = true;

    await expect(
      service.create(owner.id, room.id, {
        email: 'guest@example.com',
        role: 'VIEWER',
      }),
    ).rejects.toThrow('Room invitation could not be completed');
    expect(send).not.toHaveBeenCalled();
    expect(database.roomInvitations).toEqual([]);
  });

  it('rate limits invitation creation for one owner', async () => {
    const owner = boot('Ada Owner');
    const room = await rooms.create(owner.id, { title: 'Training' });
    for (let index = 0; index < INVITATION_CREATE_MAX_ATTEMPTS; index += 1) {
      await invite(owner.id, room.id, `guest-${index}@example.com`, 'VIEWER');
    }

    let limited: HttpException | undefined;
    try {
      await service.create(owner.id, room.id, {
        email: 'overflow@example.com',
        role: 'VIEWER',
      });
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(HttpException);
      limited = error as HttpException;
    }
    expect(limited?.getStatus()).toBe(429);
    expect(limited?.message).toBe(INVITATION_RATE_LIMIT_MESSAGE);
    expect(
      database.roomInvitations.some((entry) => entry.email === 'overflow@example.com'),
    ).toBe(false);
  });

  it('serializes two accepts of one invitation into a single membership', async () => {
    const owner = boot('Ada Owner');
    const guest = seedUser(database, 'Guest', 'guest@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    const created = await invite(owner.id, room.id, guest.email, 'EDITOR');
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async () => {
      await barrier.wait();
    });

    const results = await Promise.allSettled([
      service.accept(guest.id, created.rawToken),
      service.accept(guest.id, created.rawToken),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(database.roomMembers).toHaveLength(1);
    expect(database.roomInvitations[0]?.status).toBe('ACCEPTED');
    expect(
      results.some(
        (result) =>
          result.status === 'rejected' &&
          result.reason instanceof BadRequestException,
      ),
    ).toBe(true);
  });

  it('keeps accept and revoke from both granting and cancelling the same invite', async () => {
    const owner = boot('Ada Owner');
    const guest = seedUser(database, 'Guest', 'guest@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    const created = await invite(owner.id, room.id, guest.email, 'EDITOR');
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async () => {
      await barrier.wait();
    });

    const results = await Promise.allSettled([
      service.accept(guest.id, created.rawToken),
      service.revoke(owner.id, room.id, created.response.id),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(
      1,
    );
    const invitation = database.roomInvitations[0];
    expect(invitation?.status === 'ACCEPTED' || invitation?.status === 'REVOKED').toBe(
      true,
    );
    if (invitation?.status === 'ACCEPTED') {
      expect(database.roomMembers).toHaveLength(1);
    } else {
      expect(database.roomMembers).toEqual([]);
    }
  });

  it('rejects a disabled owner and a disabled guest', async () => {
    const owner = boot('Ada Owner');
    const guest = seedUser(database, 'Guest', 'guest@example.com');
    const room = await rooms.create(owner.id, { title: 'Training' });
    const created = await invite(owner.id, room.id, guest.email, 'EDITOR');
    guest.disabledAt = new Date('2026-06-04T00:00:00.000Z');

    await expect(service.accept(guest.id, created.rawToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(database.roomInvitations[0]?.status).toBe('PENDING');
    expect(database.roomMembers).toEqual([]);
    owner.disabledAt = new Date('2026-06-04T00:00:00.000Z');
    await expect(
      service.create(owner.id, room.id, { email: 'next@example.com', role: 'VIEWER' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(database.roomInvitations).toHaveLength(1);
  });

  function boot(displayName: string): StoredUser {
    database = new InMemoryAuthDatabase();
    send = vi.fn(async () => undefined);
    const access = new RoomAccessService(
      database.client as unknown as PrismaService,
    );
    service = new RoomInvitationsService(
      database.client as unknown as PrismaService,
      access,
      new InvitationTokenService(),
      new InvitationRateLimitService(),
      { sendRoomInvitation: send } as unknown as EmailService,
    );
    rooms = new RoomsService(database.client as unknown as PrismaService, access);
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    return seedUser(database, displayName, 'owner@example.com');
  }

  async function invite(
    actorId: string,
    roomId: string,
    email: string,
    role: string,
  ): Promise<{ response: { id: string; email: string }; rawToken: string }> {
    const before = send.mock.calls.length;
    const response = await service.create(actorId, roomId, { email, role });
    const input = send.mock.calls[before]?.[0] as { rawToken?: string } | undefined;
    if (!input?.rawToken) {
      throw new Error('invitation email was not captured');
    }
    return { response, rawToken: input.rawToken };
  }

  function loggedText(): string {
    return errorLog.mock.calls
      .map((call) => call.map((part) => String(part)).join(' '))
      .join('\n');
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

async function rejection(promise: Promise<unknown>): Promise<NotFoundException> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(NotFoundException);
    return error as NotFoundException;
  }
  throw new Error('invitation request succeeded');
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
