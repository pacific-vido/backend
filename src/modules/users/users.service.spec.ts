import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from '../../../test/support/in-memory-auth-db.js';
import { UsersService } from './users.service.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$saltsaltsalt$hashexample';

describe('UsersService', () => {
  let database: InMemoryAuthDatabase;
  let service: UsersService;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    database = new InMemoryAuthDatabase();
    service = new UsersService(database.client as unknown as PrismaService);
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    errorLog.mockRestore();
  });

  it('updates only the caller display name and records updatedAt', async () => {
    const user = seedUser();
    const other = seedUser({
      email: 'other@example.com',
      displayName: 'Other Person',
    });
    const verifiedAt = user.emailVerifiedAt;

    const profile = await service.updateDisplayName(user.id, '  Ada Lovelace  ');

    expect(profile).toEqual({
      id: user.id,
      email: user.email,
      displayName: 'Ada Lovelace',
      globalRole: 'USER',
      emailVerified: true,
      avatar: null,
    });
    expect(Object.keys(profile).sort()).toEqual([
      'avatar',
      'displayName',
      'email',
      'emailVerified',
      'globalRole',
      'id',
    ]);
    expect(JSON.stringify(profile)).not.toContain(PASSWORD_HASH);
    expect(JSON.stringify(profile)).not.toContain('passwordHash');
    expect(JSON.stringify(profile)).not.toContain('disabledAt');
    const stored = userById(user.id);
    expect(stored.displayName).toBe('Ada Lovelace');
    expect(stored.passwordHash).toBe(PASSWORD_HASH);
    expect(stored.globalRole).toBe('USER');
    expect(stored.email).toBe(user.email);
    expect(stored.emailVerifiedAt).toEqual(verifiedAt);
    expect(stored.disabledAt).toBeNull();
    expect(stored.updatedAt?.toISOString()).toBe(NOW.toISOString());
    expect(userById(other.id).displayName).toBe('Other Person');
    expect(userById(other.id).updatedAt).toBeUndefined();
    expect(database.lockKeys).toEqual([`user:${user.id}`]);
  });

  it('rejects an empty or oversized name before writing', async () => {
    const user = seedUser();

    await expect(service.updateDisplayName(user.id, '   ')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      service.updateDisplayName(user.id, 'A'.repeat(61)),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(userById(user.id).displayName).toBe('John Smith');
    expect(userById(user.id).updatedAt).toBeUndefined();
    expect(database.lockKeys).toEqual([]);
  });

  it('rejects a missing or disabled account without renaming anyone', async () => {
    const blocked = seedUser({ disabledAt: NOW });
    const other = seedUser({ email: 'other@example.com' });

    await expect(
      service.updateDisplayName(randomUUID(), 'Ada Lovelace'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      service.updateDisplayName(blocked.id, 'Ada Lovelace'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(userById(blocked.id).displayName).toBe('John Smith');
    expect(userById(other.id).displayName).toBe('John Smith');
  });

  it('rolls the name change back when the write fails', async () => {
    const user = seedUser();
    database.failNextUserUpdate = true;

    await expect(
      service.updateDisplayName(user.id, 'Ada Lovelace'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);

    expect(userById(user.id).displayName).toBe('John Smith');
    expect(userById(user.id).updatedAt).toBeUndefined();
    expect(loggedText()).not.toContain('Ada Lovelace');
    expect(loggedText()).toContain('Error');
  });

  function seedUser(overrides: Partial<StoredUser> = {}): StoredUser {
    const user: StoredUser = {
      id: randomUUID(),
      email: 'john@example.com',
      displayName: 'John Smith',
      passwordHash: PASSWORD_HASH,
      globalRole: 'USER',
      emailVerifiedAt: NOW,
      disabledAt: null,
      ...overrides,
    };
    database.users.push(user);
    return user;
  }

  function userById(id: string): StoredUser {
    const user = database.users.find((entry) => entry.id === id);
    if (!user) {
      throw new Error('User was not stored');
    }
    return user;
  }

  function loggedText(): string {
    return errorLog.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
  }
});
