import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import { setBeforeGlobalAdminLockHook } from '../../database/locks/global-role-lock.js';
import { setBeforeUserLockHook } from '../../database/locks/user-lock.js';
import { GlobalRole } from '../../generated/prisma/client.js';
import { RefreshSessionService } from '../auth/services/refresh-session.service.js';
import {
  InMemoryAuthDatabase,
  type StoredToken,
  type StoredUser,
} from '../../../test/support/in-memory-auth-db.js';
import { AdminUsersService } from './admin-users.service.js';
import {
  LAST_ACTIVE_SUPER_ADMIN_CODE,
  LAST_ACTIVE_SUPER_ADMIN_MESSAGE,
  SUPER_ADMIN_TARGET_NOT_ELIGIBLE_CODE,
} from './policies/admin-user.policy.js';

const CREATED = new Date('2026-06-01T00:00:00.000Z');
const UPDATED = new Date('2026-06-02T00:00:00.000Z');
const VERIFIED = new Date('2026-05-01T00:00:00.000Z');

describe('AdminUsersService', () => {
  let logs: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logs = vi
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    setBeforeGlobalAdminLockHook(undefined);
    setBeforeUserLockHook(undefined);
    vi.restoreAllMocks();
  });

  function setup(): {
    database: InMemoryAuthDatabase;
    service: AdminUsersService;
  } {
    const database = new InMemoryAuthDatabase();
    return {
      database,
      service: new AdminUsersService(
        database.client as unknown as PrismaService,
      ),
    };
  }

  it('lists, searches, and paginates without password material', async () => {
    const { database, service } = setup();
    const older = seed(database, {
      id: '00000000-0000-4000-8000-000000000001',
      email: 'older@example.com',
      displayName: 'Older User',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const lowId = seed(database, {
      id: '00000000-0000-4000-8000-000000000002',
      email: 'john@example.com',
      displayName: 'John Smith',
      createdAt: new Date('2026-03-01T00:00:00.000Z'),
    });
    const highId = seed(database, {
      id: '00000000-0000-4000-8000-000000000003',
      email: 'jane@example.com',
      displayName: 'Jane Smith',
      createdAt: new Date('2026-03-01T00:00:00.000Z'),
    });

    const page = await service.list({ page: 1, limit: 2 });

    expect(page.items.map((item) => item.id)).toEqual([highId.id, lowId.id]);
    expect(page.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
    });
    expect(JSON.stringify(page)).not.toContain(older.passwordHash);
    expect(JSON.stringify(page)).not.toContain('passwordHash');
    expect(Object.keys(page.items[0] ?? {}).sort()).toEqual([
      'createdAt',
      'disabledAt',
      'displayName',
      'email',
      'emailVerified',
      'globalRole',
      'id',
      'updatedAt',
    ]);

    const second = await service.list({ page: 2, limit: 2 });
    expect(second.items.map((item) => item.id)).toEqual([older.id]);

    const found = await service.list({ search: 'SMITH' });
    expect(found.items.map((item) => item.email).sort()).toEqual([
      'jane@example.com',
      'john@example.com',
    ]);

    const byEmail = await service.list({ search: 'JOHN@' });
    expect(byEmail.items.map((item) => item.id)).toEqual([lowId.id]);
  });

  it('combines filters with AND and returns an empty page', async () => {
    const { database, service } = setup();
    seed(database, {
      email: 'active-user@example.com',
      displayName: 'Active User',
      globalRole: 'USER',
    });
    const match = seed(database, {
      email: 'blocked-mod@example.com',
      displayName: 'Blocked Mod',
      globalRole: 'MODERATOR',
      disabledAt: new Date('2026-07-01T00:00:00.000Z'),
      emailVerifiedAt: null,
    });
    seed(database, {
      email: 'verified-mod@example.com',
      displayName: 'Verified Mod',
      globalRole: 'MODERATOR',
      disabledAt: new Date('2026-07-01T00:00:00.000Z'),
    });

    const filtered = await service.list({
      search: 'blocked',
      role: GlobalRole.MODERATOR,
      status: 'disabled',
      emailVerified: false,
    });

    expect(filtered.items.map((item) => item.id)).toEqual([match.id]);
    expect(filtered.items[0]?.emailVerified).toBe(false);
    expect(filtered.items[0]?.disabledAt).toBe('2026-07-01T00:00:00.000Z');

    const empty = await service.list({ search: 'missing-person' });
    expect(empty.items).toEqual([]);
    expect(empty.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 0,
    });
  });

  it('returns one user and a 404 for an unknown id', async () => {
    const { database, service } = setup();
    const user = seed(database);

    const response = await service.getById(user.id);

    expect(response).toEqual({
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      globalRole: 'USER',
      emailVerified: true,
      disabledAt: null,
      createdAt: CREATED.toISOString(),
      updatedAt: UPDATED.toISOString(),
    });
    await expect(service.getById(randomUUID())).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.getById('not-a-uuid')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('promotes USER to MODERATOR and MODERATOR to SUPER_ADMIN', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const target = seed(database, { email: 'member@example.com' });

    const moderator = await service.updateRole(
      actor.id,
      target.id,
      GlobalRole.MODERATOR,
    );
    expect(moderator.globalRole).toBe('MODERATOR');
    expect(stored(database, target.id).globalRole).toBe('MODERATOR');

    const promoted = await service.updateRole(
      actor.id,
      target.id,
      GlobalRole.SUPER_ADMIN,
    );
    expect(promoted.globalRole).toBe('SUPER_ADMIN');
    expect(loggedEvents(logs)).toEqual([
      expect.stringContaining('admin.user.role_changed'),
      expect.stringContaining('admin.user.role_changed'),
    ]);
    expect(loggedEvents(logs).join('\n')).not.toContain(target.passwordHash);
  });

  it('demotes a super administrator when another active one remains', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const target = seed(database, {
      email: 'second@example.com',
      globalRole: 'SUPER_ADMIN',
    });

    const demoted = await service.updateRole(
      actor.id,
      target.id,
      GlobalRole.USER,
    );

    expect(demoted.globalRole).toBe('USER');
    expect(stored(database, actor.id).globalRole).toBe('SUPER_ADMIN');
    const ids = [actor.id, target.id].sort();
    expect(database.lockKeys.slice(0, 3)).toEqual([
      'global-admin',
      `user:${ids[0]}`,
      `user:${ids[1]}`,
    ]);
  });

  it('does not write or log when the role is already set', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const target = seed(database, { globalRole: 'MODERATOR' });
    const updatedAt = stored(database, target.id).updatedAt?.getTime();

    const response = await service.updateRole(
      actor.id,
      target.id,
      GlobalRole.MODERATOR,
    );

    expect(response.globalRole).toBe('MODERATOR');
    expect(response.updatedAt).toBe(UPDATED.toISOString());
    expect(stored(database, target.id).updatedAt?.getTime()).toBe(updatedAt);
    expect(loggedEvents(logs)).toEqual([]);
  });

  it('refuses to promote a disabled or unverified user to SUPER_ADMIN', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const disabled = seed(database, {
      email: 'disabled@example.com',
      disabledAt: new Date('2026-07-01T00:00:00.000Z'),
    });
    const unverified = seed(database, {
      email: 'new@example.com',
      emailVerifiedAt: null,
    });

    await expectConflict(
      service.updateRole(actor.id, disabled.id, GlobalRole.SUPER_ADMIN),
      SUPER_ADMIN_TARGET_NOT_ELIGIBLE_CODE,
    );
    await expectConflict(
      service.updateRole(actor.id, unverified.id, GlobalRole.SUPER_ADMIN),
      SUPER_ADMIN_TARGET_NOT_ELIGIBLE_CODE,
    );
    expect(stored(database, disabled.id).globalRole).toBe('USER');
    expect(stored(database, unverified.id).globalRole).toBe('USER');
    expect(
      loggedEvents(logs).every((entry) => entry.includes('change_rejected')),
    ).toBe(true);
  });

  it('protects the last active super administrator and ignores blocked or unverified ones', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const blocked = seed(database, {
      email: 'blocked-admin@example.com',
      globalRole: 'SUPER_ADMIN',
      disabledAt: new Date('2026-07-01T00:00:00.000Z'),
    });
    const unverified = seed(database, {
      email: 'unverified-admin@example.com',
      globalRole: 'SUPER_ADMIN',
      emailVerifiedAt: null,
    });

    await expectConflict(
      service.updateRole(actor.id, actor.id, GlobalRole.USER),
      LAST_ACTIVE_SUPER_ADMIN_CODE,
    );
    expect(stored(database, actor.id).globalRole).toBe('SUPER_ADMIN');
    expect(stored(database, blocked.id).globalRole).toBe('SUPER_ADMIN');
    expect(stored(database, unverified.id).globalRole).toBe('SUPER_ADMIN');
    expect(loggedEvents(logs).join('\n')).toContain(
      LAST_ACTIVE_SUPER_ADMIN_CODE,
    );
    expect(loggedEvents(logs).join('\n')).not.toContain(
      'admin.user.role_changed',
    );
  });

  it('reads the actor again inside the transaction', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const target = seed(database);
    setBeforeGlobalAdminLockHook(async () => {
      actor.globalRole = 'USER';
    });

    await expect(
      service.updateRole(actor.id, target.id, GlobalRole.MODERATOR),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(stored(database, target.id).globalRole).toBe('USER');
    expect(loggedEvents(logs)).toEqual([]);

    actor.globalRole = 'SUPER_ADMIN';
    actor.disabledAt = new Date('2026-07-01T00:00:00.000Z');
    setBeforeGlobalAdminLockHook(undefined);
    await expect(
      service.updateRole(actor.id, target.id, GlobalRole.MODERATOR),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      service.updateRole(randomUUID(), target.id, GlobalRole.MODERATOR),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('disables a user, revokes refresh tokens, and leaves other token types alone', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const target = seed(database, {
      email: 'member@example.com',
      globalRole: 'MODERATOR',
    });
    const first = seedToken(database, target.id, 'REFRESH');
    const second = seedToken(database, target.id, 'REFRESH');
    const alreadyRevoked = seedToken(database, target.id, 'REFRESH', {
      revokedAt: new Date('2026-06-15T00:00:00.000Z'),
    });
    const verification = seedToken(database, target.id, 'EMAIL_VERIFICATION');
    const reset = seedToken(database, target.id, 'PASSWORD_RESET');

    const response = await service.updateStatus(actor.id, target.id, true);

    expect(response.globalRole).toBe('MODERATOR');
    expect(response.disabledAt).not.toBeNull();
    expect(stored(database, target.id).globalRole).toBe('MODERATOR');
    expect(stored(database, target.id).disabledAt).not.toBeNull();
    expect(token(database, first.id).revokedAt).not.toBeNull();
    expect(token(database, second.id).revokedAt).not.toBeNull();
    expect(token(database, alreadyRevoked.id).revokedAt?.toISOString()).toBe(
      '2026-06-15T00:00:00.000Z',
    );
    expect(token(database, verification.id).revokedAt).toBeNull();
    expect(token(database, verification.id).usedAt).toBeNull();
    expect(token(database, reset.id).revokedAt).toBeNull();
    expect(token(database, reset.id).usedAt).toBeNull();
    expect(loggedEvents(logs).join('\n')).toContain('"revokedRefreshCount":2');
  });

  it('keeps the original disabledAt and does not log a repeated disable', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const disabledAt = new Date('2026-07-01T00:00:00.000Z');
    const target = seed(database, {
      email: 'member@example.com',
      disabledAt,
    });
    const leftover = seedToken(database, target.id, 'REFRESH');
    const updatedAt = stored(database, target.id).updatedAt?.getTime();

    const response = await service.updateStatus(actor.id, target.id, true);

    expect(response.disabledAt).toBe(disabledAt.toISOString());
    expect(stored(database, target.id).disabledAt?.toISOString()).toBe(
      disabledAt.toISOString(),
    );
    expect(stored(database, target.id).updatedAt?.getTime()).toBe(updatedAt);
    expect(token(database, leftover.id).revokedAt).not.toBeNull();
    expect(loggedEvents(logs)).toEqual([]);
  });

  it('enables a user without restoring refresh tokens or the previous role change', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const target = seed(database, {
      email: 'member@example.com',
      globalRole: 'MODERATOR',
      disabledAt: new Date('2026-07-01T00:00:00.000Z'),
    });
    const revoked = seedToken(database, target.id, 'REFRESH', {
      revokedAt: new Date('2026-07-01T00:00:00.000Z'),
    });

    const response = await service.updateStatus(actor.id, target.id, false);

    expect(response.disabledAt).toBeNull();
    expect(response.globalRole).toBe('MODERATOR');
    expect(stored(database, target.id).disabledAt).toBeNull();
    expect(token(database, revoked.id).revokedAt).not.toBeNull();
    expect(database.tokens).toHaveLength(1);
    expect(loggedEvents(logs).join('\n')).toContain('admin.user.enabled');

    logs.mockClear();
    const updatedAt = stored(database, target.id).updatedAt?.getTime();
    await service.updateStatus(actor.id, target.id, false);
    expect(stored(database, target.id).updatedAt?.getTime()).toBe(updatedAt);
    expect(loggedEvents(logs)).toEqual([]);
  });

  it('does not disable or revoke the last active super administrator', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const refresh = seedToken(database, actor.id, 'REFRESH');

    await expectConflict(
      service.updateStatus(actor.id, actor.id, true),
      LAST_ACTIVE_SUPER_ADMIN_CODE,
    );
    expect(stored(database, actor.id).disabledAt).toBeNull();
    expect(token(database, refresh.id).revokedAt).toBeNull();
    expect(loggedEvents(logs).join('\n')).not.toContain('admin.user.disabled');
  });

  it('does not log a successful change when the transaction rolls back', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const target = seed(database, { email: 'member@example.com' });
    database.failNextUserUpdate = true;

    await expect(
      service.updateRole(actor.id, target.id, GlobalRole.MODERATOR),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(stored(database, target.id).globalRole).toBe('USER');
    expect(loggedEvents(logs)).toEqual([]);

    const refresh = seedToken(database, target.id, 'REFRESH');
    database.failNextTokenUpdateMany = true;
    await expect(
      service.updateStatus(actor.id, target.id, true),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(stored(database, target.id).disabledAt).toBeNull();
    expect(token(database, refresh.id).revokedAt).toBeNull();
    expect(loggedEvents(logs)).toEqual([]);
  });

  it('keeps one active super administrator when two demotions contend for the lock', async () => {
    const { database, service } = setup();
    const first = seed(database, {
      email: 'first@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const second = seed(database, {
      email: 'second@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const barrier = createBarrier(2);
    setBeforeGlobalAdminLockHook(() => barrier.wait());

    const results = await Promise.allSettled([
      service.updateRole(first.id, second.id, GlobalRole.USER),
      service.updateRole(second.id, first.id, GlobalRole.USER),
    ]);

    expect(
      results.filter((entry) => entry.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(results.filter((entry) => entry.status === 'rejected')).toHaveLength(
      1,
    );
    const active = database.users.filter(
      (user) =>
        user.globalRole === 'SUPER_ADMIN' &&
        user.disabledAt === null &&
        user.emailVerifiedAt !== null,
    );
    expect(active).toHaveLength(1);
  });

  it('does not leave an open refresh when disable races session creation', async () => {
    const { database, service } = setup();
    const actor = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const target = seed(database, { email: 'member@example.com' });
    const sessions = new RefreshSessionService(
      database.client as unknown as PrismaService,
    );
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async (userId) => {
      if (userId === target.id) {
        await barrier.wait();
      }
    });

    await Promise.all([
      service.updateStatus(actor.id, target.id, true),
      sessions.create(target.id, new Date('2026-08-01T00:00:00.000Z')),
    ]);

    expect(stored(database, target.id).disabledAt).not.toBeNull();
    expect(openRefresh(database, target.id)).toHaveLength(0);
  });
});

function seed(
  database: InMemoryAuthDatabase,
  overrides: Partial<StoredUser> = {},
): StoredUser {
  const user: StoredUser = {
    id: randomUUID(),
    email: 'john@example.com',
    displayName: 'John Smith',
    passwordHash: 'stored-password-hash',
    globalRole: 'USER',
    emailVerifiedAt: VERIFIED,
    disabledAt: null,
    createdAt: CREATED,
    updatedAt: UPDATED,
    ...overrides,
  };
  database.users.push(user);
  return user;
}

function seedToken(
  database: InMemoryAuthDatabase,
  userId: string,
  tokenType: string,
  overrides: Partial<StoredToken> = {},
): StoredToken {
  const token: StoredToken = {
    id: randomUUID(),
    userId,
    tokenHash: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
    tokenType,
    familyId: tokenType === 'REFRESH' ? randomUUID() : null,
    expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    usedAt: null,
    revokedAt: null,
    createdAt: CREATED,
    ...overrides,
  };
  database.tokens.push(token);
  return token;
}

function token(database: InMemoryAuthDatabase, id: string): StoredToken {
  const found = database.tokens.find((entry) => entry.id === id);
  if (!found) {
    throw new Error('Token missing from the test database');
  }
  return found;
}

function stored(database: InMemoryAuthDatabase, id: string): StoredUser {
  const user = database.users.find((entry) => entry.id === id);
  if (!user) {
    throw new Error('User missing from the test database');
  }
  return user;
}

function openRefresh(
  database: InMemoryAuthDatabase,
  userId: string,
): StoredToken[] {
  return database.tokens.filter(
    (token) =>
      token.userId === userId &&
      token.tokenType === 'REFRESH' &&
      token.usedAt === null &&
      token.revokedAt === null,
  );
}

function loggedEvents(logs: ReturnType<typeof vi.spyOn>): string[] {
  return logs.mock.calls.map((call) => String(call[0]));
}

async function expectConflict(
  pending: Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await pending;
    throw new Error('expected a conflict');
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      statusCode: 409,
      message:
        code === LAST_ACTIVE_SUPER_ADMIN_CODE
          ? LAST_ACTIVE_SUPER_ADMIN_MESSAGE
          : expect.any(String),
      code,
    });
  }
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
