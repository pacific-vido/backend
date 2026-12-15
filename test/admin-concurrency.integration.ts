import { randomUUID } from 'node:crypto';
import { InternalServerErrorException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/database/prisma.service.js';
import { setBeforeGlobalAdminLockHook } from '../src/database/locks/global-role-lock.js';
import { setBeforeUserLockHook } from '../src/database/locks/user-lock.js';
import {
  AuthTokenType,
  GlobalRole,
  PrismaClient,
} from '../src/generated/prisma/client.js';
import { AdminUsersService } from '../src/modules/admin/admin-users.service.js';
import { BootstrapSuperAdminService } from '../src/modules/admin/bootstrap-super-admin.service.js';
import { RefreshSessionService } from '../src/modules/auth/services/refresh-session.service.js';
import {
  applyIntegrationSchema,
  resolveIntegrationDatabase,
} from './support/integration-database.js';

const resolved = resolveIntegrationDatabase();
const ready = resolved.status === 'ready' ? resolved : undefined;

describe.skipIf(ready === undefined)('PostgreSQL admin concurrency', () => {
  const url = ready?.url ?? '';
  let prisma: PrismaClient;
  let parkedSuperAdmins: string[] = [];

  beforeAll(async () => {
    applyIntegrationSchema(url);
    const adapter = new PrismaPg({
      connectionString: url,
      connectionTimeoutMillis: 5_000,
    });
    prisma = new PrismaClient({ adapter });
    await prisma.$connect();
  });

  beforeEach(async () => {
    const rows = await prisma.user.findMany({
      where: { globalRole: GlobalRole.SUPER_ADMIN },
      select: { id: true },
    });
    parkedSuperAdmins = rows.map((row) => row.id);
    if (parkedSuperAdmins.length === 0) {
      return;
    }
    await prisma.user.updateMany({
      where: { id: { in: parkedSuperAdmins } },
      data: { globalRole: GlobalRole.USER },
    });
  });

  afterEach(async () => {
    setBeforeGlobalAdminLockHook(undefined);
    setBeforeUserLockHook(undefined);
    await prisma.$executeRawUnsafe(
      'DROP TRIGGER IF EXISTS integration_fail_refresh_revoke ON auth_tokens',
    );
    await prisma.$executeRawUnsafe(
      'DROP FUNCTION IF EXISTS integration_fail_refresh_revoke()',
    );
    await prisma.user.deleteMany({
      where: { email: { endsWith: '@integration.pacificvido.test' } },
    });
    if (parkedSuperAdmins.length > 0) {
      await prisma.user.updateMany({
        where: { id: { in: parkedSuperAdmins } },
        data: { globalRole: GlobalRole.SUPER_ADMIN },
      });
      parkedSuperAdmins = [];
    }
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('lets only one of two super administrators demote the other', async () => {
    const users = service();
    const first = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const second = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const barrier = createBarrier(2);
    setBeforeGlobalAdminLockHook(() => barrier.wait());

    const results = await Promise.allSettled([
      users.updateRole(first, second, GlobalRole.USER),
      users.updateRole(second, first, GlobalRole.USER),
    ]);

    expect(
      results.filter((entry) => entry.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(results.filter((entry) => entry.status === 'rejected')).toHaveLength(
      1,
    );
    expect(await activeCount(prisma, [first, second])).toBe(1);
  });

  it('lets only one of two super administrators disable the other', async () => {
    const users = service();
    const sessions = new RefreshSessionService(
      prisma as unknown as PrismaService,
    );
    const first = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const second = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    await sessions.create(first, new Date());
    await sessions.create(second, new Date());
    const barrier = createBarrier(2);
    setBeforeGlobalAdminLockHook(() => barrier.wait());

    const results = await Promise.allSettled([
      users.updateStatus(first, second, true),
      users.updateStatus(second, first, true),
    ]);

    expect(
      results.filter((entry) => entry.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(await activeCount(prisma, [first, second])).toBe(1);
    const rows = await prisma.user.findMany({
      where: { id: { in: [first, second] } },
      select: { id: true, disabledAt: true, globalRole: true },
    });
    const disabled = rows.find((row) => row.disabledAt !== null);
    const enabled = rows.find((row) => row.disabledAt === null);
    expect(disabled?.globalRole).toBe(GlobalRole.SUPER_ADMIN);
    expect(enabled?.globalRole).toBe(GlobalRole.SUPER_ADMIN);
    expect(await openRefreshCount(prisma, disabled?.id ?? first)).toBe(0);
  });

  it('keeps an active administrator when disable races a role change', async () => {
    const users = service();
    const sessions = new RefreshSessionService(
      prisma as unknown as PrismaService,
    );
    const actor = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const other = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const member = await createUser(prisma, GlobalRole.USER);
    await sessions.create(other, new Date());
    const barrier = createBarrier(2);
    setBeforeGlobalAdminLockHook(() => barrier.wait());

    await Promise.allSettled([
      users.updateStatus(actor, other, true),
      users.updateRole(other, member, GlobalRole.MODERATOR),
    ]);

    const actorRow = await prisma.user.findUniqueOrThrow({
      where: { id: actor },
    });
    const otherRow = await prisma.user.findUniqueOrThrow({
      where: { id: other },
    });
    const memberRow = await prisma.user.findUniqueOrThrow({
      where: { id: member },
    });
    expect(actorRow.globalRole).toBe(GlobalRole.SUPER_ADMIN);
    expect(actorRow.disabledAt).toBeNull();
    expect(otherRow.disabledAt).not.toBeNull();
    expect(otherRow.globalRole).toBe(GlobalRole.SUPER_ADMIN);
    expect([GlobalRole.USER, GlobalRole.MODERATOR]).toContain(
      memberRow.globalRole,
    );
    expect(memberRow.disabledAt).toBeNull();
    expect(await openRefreshCount(prisma, other)).toBe(0);
    expect(await activeCount(prisma, [actor, other])).toBeGreaterThanOrEqual(1);
  });

  it('does not leave an open refresh when disable races session creation', async () => {
    const users = service();
    const sessions = new RefreshSessionService(
      prisma as unknown as PrismaService,
    );
    const actor = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const member = await createUser(prisma, GlobalRole.USER);
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: member },
    });
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async (userId) => {
      if (userId === member) {
        await barrier.wait();
      }
    });

    await Promise.all([
      users.updateStatus(actor, member, true),
      sessions.create(member, new Date()),
    ]);

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: member },
    });
    expect(after.disabledAt).not.toBeNull();
    expect(after.globalRole).toBe(before.globalRole);
    expect(after.email).toBe(before.email);
    expect(after.emailVerifiedAt).toEqual(before.emailVerifiedAt);
    expect(await openRefreshCount(prisma, member)).toBe(0);
  });

  it('does not leave a refresh that survives disable racing rotation', async () => {
    const users = service();
    const sessions = new RefreshSessionService(
      prisma as unknown as PrismaService,
    );
    const actor = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const member = await createUser(prisma, GlobalRole.USER);
    const issued = await sessions.create(member, new Date());
    expect(issued).toBeDefined();
    const barrier = createBarrier(2);
    setBeforeUserLockHook(async (userId) => {
      if (userId === member) {
        await barrier.wait();
      }
    });

    await Promise.all([
      users.updateStatus(actor, member, true),
      sessions.rotate(issued?.rawToken, new Date()),
    ]);
    setBeforeUserLockHook(undefined);

    expect(await openRefreshCount(prisma, member)).toBe(0);
    await users.updateStatus(actor, member, false);
    await expect(
      sessions.rotate(issued?.rawToken, new Date()),
    ).resolves.toEqual({ status: 'rejected' });
    expect(await openRefreshCount(prisma, member)).toBe(0);
    const replacement = await sessions.create(member, new Date());
    expect(replacement).toBeDefined();
    expect(await openRefreshCount(prisma, member)).toBe(1);
    expect(replacement?.rawToken).not.toBe(issued?.rawToken);
  });

  it('promotes only one user when bootstrap runs twice in parallel', async () => {
    const bootstrap = new BootstrapSuperAdminService(
      prisma as unknown as PrismaService,
    );
    const first = await createUser(prisma, GlobalRole.USER);
    const second = await createUser(prisma, GlobalRole.USER);
    const barrier = createBarrier(2);
    setBeforeGlobalAdminLockHook(() => barrier.wait());

    const results = await Promise.allSettled([
      bootstrap.promote(first),
      bootstrap.promote(second),
    ]);

    expect(
      results.filter((entry) => entry.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(results.filter((entry) => entry.status === 'rejected')).toHaveLength(
      1,
    );
    expect(await activeCount(prisma, [first, second])).toBe(1);
    const rows = await prisma.user.findMany({
      where: { id: { in: [first, second] } },
      select: { globalRole: true },
    });
    expect(
      rows.filter((row) => row.globalRole === GlobalRole.SUPER_ADMIN),
    ).toHaveLength(1);
    expect(
      rows.filter((row) => row.globalRole === GlobalRole.USER),
    ).toHaveLength(1);
  });

  it('rolls back a disable when refresh revocation fails', async () => {
    const users = service();
    const actor = await createUser(prisma, GlobalRole.SUPER_ADMIN);
    const member = await createUser(prisma, GlobalRole.USER);
    await prisma.authToken.create({
      data: {
        userId: member,
        tokenHash: randomUUID().replace(/-/g, '').repeat(2),
        tokenType: AuthTokenType.REFRESH,
        familyId: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await installRevokeFailure(prisma);

    await expect(
      users.updateStatus(actor, member, true),
    ).rejects.toBeInstanceOf(InternalServerErrorException);

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: member },
    });
    expect(after.disabledAt).toBeNull();
    expect(after.globalRole).toBe(GlobalRole.USER);
    expect(await openRefreshCount(prisma, member)).toBe(1);
  });

  function service(): AdminUsersService {
    return new AdminUsersService(prisma as unknown as PrismaService);
  }
});

async function createUser(
  prisma: PrismaClient,
  globalRole: GlobalRole,
): Promise<string> {
  const created = await prisma.user.create({
    data: {
      email: `${randomUUID()}@integration.pacificvido.test`,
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

async function activeCount(
  prisma: PrismaClient,
  ids: string[],
): Promise<number> {
  return prisma.user.count({
    where: {
      id: { in: ids },
      globalRole: GlobalRole.SUPER_ADMIN,
      disabledAt: null,
      emailVerifiedAt: { not: null },
    },
  });
}

async function openRefreshCount(
  prisma: PrismaClient,
  userId: string,
): Promise<number> {
  return prisma.authToken.count({
    where: {
      userId,
      tokenType: AuthTokenType.REFRESH,
      revokedAt: null,
      usedAt: null,
    },
  });
}

async function installRevokeFailure(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION integration_fail_refresh_revoke()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $body$
    BEGIN
      IF OLD.revoked_at IS NULL
        AND NEW.revoked_at IS NOT NULL
        AND NEW.token_type = 'REFRESH' THEN
        RAISE EXCEPTION 'integration_revoke_failure';
      END IF;
      RETURN NEW;
    END;
    $body$
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER integration_fail_refresh_revoke
    BEFORE UPDATE ON auth_tokens
    FOR EACH ROW
    EXECUTE PROCEDURE integration_fail_refresh_revoke()
  `);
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
