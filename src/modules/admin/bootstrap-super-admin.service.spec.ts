import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import { GlobalRole } from '../../generated/prisma/client.js';
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from '../../../test/support/in-memory-auth-db.js';
import { BootstrapSuperAdminService } from './bootstrap-super-admin.service.js';

describe('BootstrapSuperAdminService', () => {
  let logs: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logs = vi
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setup(): {
    database: InMemoryAuthDatabase;
    service: BootstrapSuperAdminService;
  } {
    const database = new InMemoryAuthDatabase();
    return {
      database,
      service: new BootstrapSuperAdminService(
        database.client as unknown as PrismaService,
      ),
    };
  }

  it('promotes the first eligible user and logs one event', async () => {
    const { database, service } = setup();
    const user = seed(database);

    const result = await service.promote(user.id);

    expect(result).toEqual({ status: 'promoted', userId: user.id });
    expect(stored(database, user.id).globalRole).toBe(GlobalRole.SUPER_ADMIN);
    expect(database.lockKeys[0]).toBe('global-admin');
    expect(logs.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'admin.bootstrap.completed',
    );
    expect(
      logs.mock.calls.map((call) => String(call[0])).join('\n'),
    ).not.toContain(user.passwordHash);
  });

  it('does nothing when the same active super administrator is submitted again', async () => {
    const { database, service } = setup();
    const user = seed(database, { globalRole: 'SUPER_ADMIN' });
    const updatedAt = stored(database, user.id).updatedAt?.getTime();

    const result = await service.promote(user.id);

    expect(result).toEqual({ status: 'unchanged', userId: user.id });
    expect(stored(database, user.id).updatedAt?.getTime()).toBe(updatedAt);
    expect(logs).not.toHaveBeenCalled();
  });

  it('refuses a second super administrator, including a disabled one', async () => {
    const { database, service } = setup();
    seed(database, {
      email: 'existing@example.com',
      globalRole: 'SUPER_ADMIN',
      disabledAt: new Date('2026-07-01T00:00:00.000Z'),
    });
    const candidate = seed(database, { email: 'next@example.com' });

    await expect(service.promote(candidate.id)).rejects.toThrow(
      'A super administrator already exists',
    );
    expect(stored(database, candidate.id).globalRole).toBe('USER');
    expect(logs).not.toHaveBeenCalled();
  });

  it('rejects an unknown, invalid, disabled, or unverified user', async () => {
    const { database, service } = setup();
    const disabled = seed(database, {
      email: 'disabled@example.com',
      disabledAt: new Date('2026-07-01T00:00:00.000Z'),
    });
    const unverified = seed(database, {
      email: 'new@example.com',
      emailVerifiedAt: null,
    });

    await expect(service.promote('not-a-uuid')).rejects.toThrow(
      'user-id must be a UUID',
    );
    await expect(service.promote(randomUUID())).rejects.toThrow(
      'User was not found',
    );
    await expect(service.promote(disabled.id)).rejects.toThrow(
      'User is disabled',
    );
    await expect(service.promote(unverified.id)).rejects.toThrow(
      'User email is not verified',
    );
    expect(stored(database, disabled.id).globalRole).toBe('USER');
    expect(stored(database, unverified.id).globalRole).toBe('USER');
  });

  it('rolls back and does not log when the update fails', async () => {
    const { database, service } = setup();
    const user = seed(database);
    database.failNextUserUpdate = true;

    await expect(service.promote(user.id)).rejects.toThrow(
      'Bootstrap could not be completed',
    );
    expect(stored(database, user.id).globalRole).toBe('USER');
    expect(logs).not.toHaveBeenCalled();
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
    emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
    disabledAt: null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-02T00:00:00.000Z'),
    ...overrides,
  };
  database.users.push(user);
  return user;
}

function stored(database: InMemoryAuthDatabase, id: string): StoredUser {
  const user = database.users.find((entry) => entry.id === id);
  if (!user) {
    throw new Error('User missing from the test database');
  }
  return user;
}
