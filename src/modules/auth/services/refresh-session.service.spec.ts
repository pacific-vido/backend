import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PrismaService } from '../../../database/prisma.service.js';
import { InMemoryAuthDatabase } from '../../../../test/support/in-memory-auth-db.js';
import type { StoredUser } from '../../../../test/support/in-memory-auth-db.js';
import { EmailVerificationTokenService } from './email-verification-token.service.js';
import {
  hashRefreshToken,
  RefreshSessionService,
} from './refresh-session.service.js';
import { REFRESH_TTL_MS } from '../session.constants.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');

function seedUser(
  database: InMemoryAuthDatabase,
  overrides: Partial<StoredUser> = {},
): StoredUser {
  const user: StoredUser = {
    id: randomUUID(),
    email: 'john@example.com',
    displayName: 'John Smith',
    passwordHash: 'stored-password-hash',
    globalRole: 'USER',
    emailVerifiedAt: new Date('2026-06-01T00:00:00.000Z'),
    disabledAt: null,
    ...overrides,
  };
  database.users.push(user);
  return user;
}

describe('RefreshSessionService', () => {
  function setup(): {
    database: InMemoryAuthDatabase;
    service: RefreshSessionService;
  } {
    const database = new InMemoryAuthDatabase();
    return {
      database,
      service: new RefreshSessionService(
        database.client as unknown as PrismaService,
      ),
    };
  }

  it('stores only the SHA-256 of a new family and keeps the raw secret out of the row', async () => {
    const { database, service } = setup();
    const user = seedUser(database);

    const issued = await service.create(user.id, NOW);
    const row = database.tokens[0];

    expect(issued).toBeDefined();
    expect(row?.tokenType).toBe('REFRESH');
    expect(row?.familyId).toEqual(issued?.familyId);
    expect(row?.tokenHash).toBe(hashRefreshToken(issued?.rawToken ?? ''));
    expect(row?.tokenHash).not.toBe(issued?.rawToken);
    expect(row?.usedAt).toBeNull();
    expect(row?.revokedAt).toBeNull();
    expect(row?.expiresAt.getTime()).toBe(NOW.getTime() + REFRESH_TTL_MS);
    expect(JSON.stringify(row)).not.toContain(issued?.rawToken);
  });

  it('rotates inside the same family and marks the presented token used', async () => {
    const { database, service } = setup();
    const user = seedUser(database);
    const issued = await service.create(user.id, NOW);

    const rotated = await service.rotate(issued?.rawToken, NOW);

    expect(rotated.status).toBe('rotated');
    if (rotated.status !== 'rotated') {
      return;
    }
    const rows = database.tokens.filter(
      (token) => token.familyId === issued?.familyId,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.usedAt).toEqual(NOW);
    expect(rows[0]?.revokedAt).toBeNull();
    expect(rows[1]?.usedAt).toBeNull();
    expect(rows[1]?.familyId).toBe(issued?.familyId);
    expect(rows[1]?.tokenHash).toBe(hashRefreshToken(rotated.rawToken));
    expect(database.lockKeys).toEqual([
      `user:${user.id}`,
      `user:${user.id}`,
      `token:${hashRefreshToken(issued?.rawToken ?? '')}`,
    ]);
  });

  it('commits family revocation when a used token is presented again', async () => {
    const { database, service } = setup();
    const user = seedUser(database);
    const issued = await service.create(user.id, NOW);
    await service.rotate(issued?.rawToken, NOW);

    const reused = await service.rotate(
      issued?.rawToken,
      new Date(NOW.getTime() + 1000),
    );

    expect(reused).toEqual({ status: 'rejected' });
    const family = database.tokens.filter(
      (token) => token.familyId === issued?.familyId,
    );
    expect(family.length).toBeGreaterThanOrEqual(2);
    expect(family.every((token) => token.revokedAt !== null)).toBe(true);
  });

  it('lets one concurrent refresh rotate and the other revoke the family', async () => {
    const { database, service } = setup();
    const user = seedUser(database);
    const issued = await service.create(user.id, NOW);

    const [first, second] = await Promise.all([
      service.rotate(issued?.rawToken, NOW),
      service.rotate(issued?.rawToken, NOW),
    ]);
    const statuses = [first.status, second.status].sort();

    expect(statuses).toEqual(['rejected', 'rotated']);
    const family = database.tokens.filter(
      (token) => token.familyId === issued?.familyId,
    );
    expect(family.every((token) => token.revokedAt !== null)).toBe(true);
    const active = await service.findAuthenticatedUser(
      user.id,
      issued?.familyId ?? '',
      NOW,
    );
    expect(active).toBeUndefined();
  });

  it('rejects an expired or already revoked refresh without inserting another', async () => {
    const { database, service } = setup();
    const user = seedUser(database);
    const expired = await service.create(user.id, NOW);
    database.tokens[0]!.expiresAt = new Date(NOW.getTime() - 1000);

    await expect(service.rotate(expired?.rawToken, NOW)).resolves.toEqual({
      status: 'rejected',
    });
    expect(database.tokens).toHaveLength(1);
    expect(database.tokens[0]?.usedAt).toBeNull();
    expect(database.tokens[0]?.revokedAt).toBeNull();

    const revoked = await service.create(user.id, NOW);
    const revokedRow = database.tokens.find(
      (token) => token.tokenHash === hashRefreshToken(revoked?.rawToken ?? ''),
    );
    if (revokedRow) {
      revokedRow.revokedAt = NOW;
    }
    await expect(service.rotate(revoked?.rawToken, NOW)).resolves.toEqual({
      status: 'rejected',
    });
    expect(database.tokens).toHaveLength(2);
  });

  it('revokes every open refresh when the user is disabled, then rejects', async () => {
    const { database, service } = setup();
    const user = seedUser(database);
    const first = await service.create(user.id, NOW);
    const second = await service.create(user.id, NOW);
    user.disabledAt = NOW;

    await expect(service.rotate(first?.rawToken, NOW)).resolves.toEqual({
      status: 'rejected',
    });

    const refreshRows = database.tokens.filter(
      (token) => token.tokenType === 'REFRESH',
    );
    expect(refreshRows).toHaveLength(2);
    expect(refreshRows.every((token) => token.revokedAt !== null)).toBe(true);
    expect(second?.familyId).not.toBe(first?.familyId);
  });

  it('does not consume an email verification token presented as a refresh cookie', async () => {
    const { database, service } = setup();
    const user = seedUser(database);
    const verification = new EmailVerificationTokenService().issue(NOW);
    database.tokens.push({
      id: randomUUID(),
      userId: user.id,
      tokenHash: verification.tokenHash,
      tokenType: 'EMAIL_VERIFICATION',
      familyId: null,
      expiresAt: verification.expiresAt,
      usedAt: null,
      revokedAt: null,
      createdAt: NOW,
    });

    await expect(service.rotate(verification.rawToken, NOW)).resolves.toEqual({
      status: 'rejected',
    });
    expect(database.tokens[0]?.usedAt).toBeNull();
    expect(database.tokens[0]?.revokedAt).toBeNull();
  });

  it('revokes only the presented family on logout and ignores an unknown cookie', async () => {
    const { database, service } = setup();
    const user = seedUser(database);
    const current = await service.create(user.id, NOW);
    const other = await service.create(user.id, NOW);

    await service.revokePresented(current?.rawToken, NOW);
    await service.revokePresented(current?.rawToken, NOW);
    await service.revokePresented(undefined, NOW);

    const currentRows = database.tokens.filter(
      (token) => token.familyId === current?.familyId,
    );
    const otherRows = database.tokens.filter(
      (token) => token.familyId === other?.familyId,
    );
    expect(currentRows.every((token) => token.revokedAt !== null)).toBe(true);
    expect(otherRows.every((token) => token.revokedAt === null)).toBe(true);
    expect(database.tokens).toHaveLength(2);
  });
});
