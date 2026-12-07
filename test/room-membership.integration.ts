import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/database/prisma.service.js';
import { setBeforeUserLockHook } from '../src/database/locks/user-lock.js';
import {
  GlobalRole,
  InvitationStatus,
  PrismaClient,
  RoomMemberRole,
} from '../src/generated/prisma/client.js';
import { EmailService } from '../src/modules/email/email.service.js';
import { RoomAccessService } from '../src/modules/rooms/services/room-access.service.js';
import { InvitationRateLimitService } from '../src/modules/rooms/services/invitation-rate-limit.service.js';
import { InvitationTokenService } from '../src/modules/rooms/services/invitation-token.service.js';
import { RoomInvitationsService } from '../src/modules/rooms/services/room-invitations.service.js';
import { RoomMembersService } from '../src/modules/rooms/services/room-members.service.js';
import { RoomsService } from '../src/modules/rooms/rooms.service.js';
import {
  applyIntegrationSchema,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;
const EMAIL_SUFFIX = '@membership.pacificvido.test';

describe.skipIf(ready === undefined)('PostgreSQL room membership', () => {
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
    setBeforeUserLockHook(undefined);
    await cleanup(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('accepts one invitation into shared rooms and rejects a second pending row', async () => {
    const owner = await createUser(prisma);
    const guest = await createUser(prisma);
    const harness = servicesOf(prisma);
    const room = await harness.rooms.create(owner.id, { title: 'Shared room' });
    const created = await harness.invitations.create(owner.id, room.id, {
      email: guest.email,
      role: 'EDITOR',
    });
    await expect(
      prisma.roomInvitation.create({
        data: {
          roomId: room.id,
          email: guest.email,
          invitedById: owner.id,
          grantedRole: RoomMemberRole.VIEWER,
          tokenHash: 'cd'.repeat(32),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      }),
    ).rejects.toThrow();
    const accepted = await harness.invitations.accept(
      guest.id,
      harness.sent[0]?.rawToken ?? '',
    );

    expect(accepted).toMatchObject({ id: room.id, myRole: 'EDITOR' });
    expect(created.email).toBe(guest.email);
    await expect(
      harness.invitations.accept(guest.id, harness.sent[0]?.rawToken ?? ''),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      harness.rooms.list(guest.id, { scope: 'shared' }),
    ).resolves.toMatchObject({
      items: [{ id: room.id, myRole: 'EDITOR' }],
    });
    expect(await prisma.roomMember.count({ where: { roomId: room.id } })).toBe(1);
  });

  it('rejects a non-owner inviter and an unverified guest', async () => {
    const owner = await createUser(prisma);
    const stranger = await createUser(prisma);
    const unverified = await createUser(prisma, { emailVerifiedAt: null });
    const roomId = (
      await prisma.room.create({
        data: { ownerId: owner.id, title: 'Private', description: '' },
        select: { id: true },
      })
    ).id;

    await expect(
      prisma.roomInvitation.create({
        data: {
          roomId,
          email: `plain${randomUUID()}${EMAIL_SUFFIX}`,
          invitedById: stranger.id,
          tokenHash: 'ef'.repeat(32),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      }),
    ).rejects.toThrow(/only the room owner can invite/);

    const harness = servicesOf(prisma);
    await harness.invitations.create(owner.id, roomId, {
      email: unverified.email,
      role: 'VIEWER',
    });
    await expect(
      harness.invitations.accept(unverified.id, harness.sent[0]?.rawToken ?? ''),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await prisma.roomMember.count({ where: { roomId } })).toBe(0);
    expect(
      (
        await prisma.roomInvitation.findFirstOrThrow({
          where: { roomId, email: unverified.email },
        })
      ).status,
    ).toBe(InvitationStatus.PENDING);
  });

  it('serializes concurrent accept against itself and against revoke', async () => {
    const owner = await createUser(prisma);
    const guest = await createUser(prisma);
    const harness = servicesOf(prisma);
    const room = await harness.rooms.create(owner.id, { title: 'Race' });
    const created = await harness.invitations.create(owner.id, room.id, {
      email: guest.email,
      role: 'EDITOR',
    });
    const token = harness.sent[0]?.rawToken ?? '';
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async () => {
      await barrier.wait();
    });

    const accepted = await Promise.allSettled([
      harness.invitations.accept(guest.id, token),
      harness.invitations.accept(guest.id, token),
    ]);
    expect(accepted.filter((result) => result.status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(await prisma.roomMember.count({ where: { roomId: room.id } })).toBe(1);

    setBeforeUserLockHook(undefined);
    await harness.members.remove(owner.id, room.id, guest.id);
    expect(await prisma.roomMember.count({ where: { roomId: room.id } })).toBe(0);
    const revoked = await prisma.roomInvitation.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(revoked.status).toBe(InvitationStatus.REVOKED);
    expect(revoked.acceptedAt).not.toBeNull();

    const second = await harness.invitations.create(owner.id, room.id, {
      email: guest.email,
      role: 'VIEWER',
    });
    const secondToken = harness.sent.at(-1)?.rawToken ?? '';
    const again = createBarrier(2);
    setBeforeUserLockHook(async () => {
      await again.wait();
    });
    const raced = await Promise.allSettled([
      harness.invitations.accept(guest.id, secondToken),
      harness.invitations.revoke(owner.id, room.id, second.id),
    ]);
    expect(raced.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const stored = await prisma.roomInvitation.findUniqueOrThrow({
      where: { id: second.id },
    });
    const members = await prisma.roomMember.count({
      where: { roomId: room.id, userId: guest.id },
    });
    expect(stored.status === InvitationStatus.PENDING).toBe(false);
    expect(members).toBe(stored.status === InvitationStatus.ACCEPTED ? 1 : 0);
  });

  it('returns conflict when a pending invitation already exists', async () => {
    const owner = await createUser(prisma);
    const harness = servicesOf(prisma);
    const room = await harness.rooms.create(owner.id, { title: 'Duplicates' });
    const email = `guest${randomUUID()}${EMAIL_SUFFIX}`;
    await harness.invitations.create(owner.id, room.id, {
      email,
      role: 'VIEWER',
    });
    await expect(
      harness.invitations.create(owner.id, room.id, {
        email,
        role: 'EDITOR',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(
      await prisma.roomInvitation.count({
        where: { roomId: room.id, status: InvitationStatus.PENDING },
      }),
    ).toBe(1);
  });
});

function servicesOf(prisma: PrismaClient): {
  rooms: RoomsService;
  members: RoomMembersService;
  invitations: RoomInvitationsService;
  sent: Array<{ to: string; rawToken: string }>;
} {
  const database = prisma as unknown as PrismaService;
  const access = new RoomAccessService(database);
  const sent: Array<{ to: string; rawToken: string }> = [];
  const email = {
    async sendRoomInvitation(input: { to: string; rawToken: string }) {
      sent.push({ to: input.to, rawToken: input.rawToken });
    },
  } as unknown as EmailService;
  return {
    rooms: new RoomsService(database, access),
    members: new RoomMembersService(database, access),
    invitations: new RoomInvitationsService(
      database,
      access,
      new InvitationTokenService(),
      new InvitationRateLimitService(),
      email,
    ),
    sent,
  };
}

async function createUser(
  prisma: PrismaClient,
  overrides: { emailVerifiedAt?: Date | null } = {},
): Promise<{ id: string; email: string }> {
  const email = `${randomUUID()}${EMAIL_SUFFIX}`;
  const created = await prisma.user.create({
    data: {
      email,
      displayName: 'Integration User',
      passwordHash: 'integration-password-hash',
      globalRole: GlobalRole.USER,
      emailVerifiedAt:
        overrides.emailVerifiedAt === undefined
          ? new Date('2026-05-01T00:00:00.000Z')
          : overrides.emailVerifiedAt,
      disabledAt: null,
    },
    select: { id: true, email: true },
  });
  return created;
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
