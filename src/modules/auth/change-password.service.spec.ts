import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import {
  InMemoryAuthDatabase,
  type StoredToken,
  type StoredUser,
} from '../../../test/support/in-memory-auth-db.js';
import { AuthSessionService } from './auth-session.service.js';
import {
  CURRENT_PASSWORD_REJECTED_MESSAGE,
  PASSWORD_CHANGE_CONFLICT_MESSAGE,
  PASSWORD_CHANGE_FAILED_MESSAGE,
  PASSWORD_CHANGED_MESSAGE,
  PASSWORD_UNCHANGED_MESSAGE,
  ChangePasswordService,
} from './change-password.service.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { AuthRateLimitService } from './services/auth-rate-limit.service.js';
import { CHANGE_PASSWORD_MAX_ATTEMPTS } from './services/auth-rate-limit.service.js';
import { JwtAccessService } from './services/jwt-access.service.js';
import {
  ARGON2ID_MEMORY_COST_KIB,
  ARGON2ID_PARALLELISM,
  ARGON2ID_TIME_COST,
  PasswordService,
} from './services/password.service.js';
import { RefreshSessionService } from './services/refresh-session.service.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const FAKE_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2g';
const OLD_PASSWORD = 'StrongPassword123!';
const NEW_PASSWORD = 'NewStrongPassword123!';
const TEST_JWT_SECRET = 'test-jwt-signing-key-9f3c2a7b1e8d4c6f';

describe('ChangePasswordService', () => {
  let database: InMemoryAuthDatabase;
  let passwords: {
    hash: ReturnType<typeof vi.fn>;
    verify: ReturnType<typeof vi.fn>;
  };
  let service: ChangePasswordService;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    database = new InMemoryAuthDatabase();
    passwords = {
      hash: vi.fn(async (password: string) => `hashed:${password}`),
      verify: vi.fn(async (password: string, hash: string) => {
        if (hash === FAKE_HASH) {
          return password === OLD_PASSWORD;
        }
        return hash === `hashed:${password}`;
      }),
    };
    service = new ChangePasswordService(
      database.client as unknown as PrismaService,
      passwords as unknown as PasswordService,
      new AuthRateLimitService(),
    );
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    errorLog.mockRestore();
  });

  it('replaces the hash, revokes every refresh family, and consumes unused reset tokens', async () => {
    const user = seedUser({ globalRole: 'MODERATOR' });
    const active = seedToken(user.id, 'REFRESH');
    const rotated = seedToken(user.id, 'REFRESH', { usedAt: NOW });
    const alreadyRevoked = seedToken(user.id, 'REFRESH', {
      revokedAt: new Date(NOW.getTime() - 60_000),
    });
    const unusedReset = seedToken(user.id, 'PASSWORD_RESET');
    const usedReset = seedToken(user.id, 'PASSWORD_RESET', {
      usedAt: new Date(NOW.getTime() - 120_000),
    });
    const verification = seedToken(user.id, 'EMAIL_VERIFICATION');
    const other = seedUser({ email: 'other@example.com' });
    const otherRefresh = seedToken(other.id, 'REFRESH');

    const result = await service.changePassword(
      user.id,
      OLD_PASSWORD,
      NEW_PASSWORD,
    );

    const stored = userById(user.id);
    expect(result).toEqual({ message: PASSWORD_CHANGED_MESSAGE });
    expect(Object.keys(result)).toEqual(['message']);
    expect(JSON.stringify(result)).not.toContain(NEW_PASSWORD);
    expect(JSON.stringify(result)).not.toContain(OLD_PASSWORD);
    expect(JSON.stringify(result)).not.toContain('accessToken');
    expect(JSON.stringify(result)).not.toContain(FAKE_HASH);
    expect(stored.passwordHash).toBe(`hashed:${NEW_PASSWORD}`);
    expect(stored.displayName).toBe('John Smith');
    expect(stored.email).toBe(user.email);
    expect(stored.globalRole).toBe('MODERATOR');
    expect(stored.emailVerifiedAt?.toISOString()).toBe(NOW.toISOString());
    expect(stored.updatedAt?.toISOString()).toBe(NOW.toISOString());
    expect(tokenById(active.id).revokedAt?.toISOString()).toBe(NOW.toISOString());
    expect(tokenById(active.id).usedAt).toBeNull();
    expect(tokenById(rotated.id).revokedAt?.toISOString()).toBe(NOW.toISOString());
    expect(tokenById(alreadyRevoked.id).revokedAt?.toISOString()).toBe(
      new Date(NOW.getTime() - 60_000).toISOString(),
    );
    expect(tokenById(unusedReset.id).usedAt?.toISOString()).toBe(NOW.toISOString());
    expect(tokenById(unusedReset.id).revokedAt).toBeNull();
    expect(tokenById(usedReset.id).usedAt?.toISOString()).toBe(
      new Date(NOW.getTime() - 120_000).toISOString(),
    );
    expect(tokenById(verification.id).usedAt).toBeNull();
    expect(tokenById(verification.id).revokedAt).toBeNull();
    expect(tokenById(otherRefresh.id).revokedAt).toBeNull();
    expect(userById(other.id).passwordHash).toBe(FAKE_HASH);
    expect(database.lockKeys).toEqual([`user:${user.id}`]);

    const sessions = new RefreshSessionService(
      database.client as unknown as PrismaService,
    );
    await expect(
      sessions.findAuthenticatedUser(user.id, active.familyId ?? '', NOW),
    ).resolves.toBeUndefined();
    await expect(
      sessions.findAuthenticatedUser(user.id, rotated.familyId ?? '', NOW),
    ).resolves.toBeUndefined();
  });

  it('rejects a wrong current password without writing or hashing', async () => {
    const user = seedUser();
    const refresh = seedToken(user.id, 'REFRESH');
    const wrong = 'WrongPassword123!';

    const error = await rejected(user.id, wrong, NEW_PASSWORD);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).toContain(
      CURRENT_PASSWORD_REJECTED_MESSAGE,
    );
    expect(JSON.stringify(error.getResponse())).not.toContain(wrong);
    expect(JSON.stringify(error.getResponse())).not.toContain(FAKE_HASH);
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);
    expect(tokenById(refresh.id).revokedAt).toBeNull();
    expect(passwords.hash).not.toHaveBeenCalled();
    expect(database.lockKeys).toEqual([]);
  });

  it('rejects a new password outside the policy and one equal to the current password', async () => {
    const user = seedUser();
    const refresh = seedToken(user.id, 'REFRESH');

    for (const password of ['short', ' '.repeat(12), 'A'.repeat(129), user.email]) {
      const error = await rejected(user.id, OLD_PASSWORD, password);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify(error.getResponse())).toContain('password is invalid');
      expect(JSON.stringify(error.getResponse())).not.toContain(password);
    }

    const same = await rejected(user.id, OLD_PASSWORD, OLD_PASSWORD);
    expect(same).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(same.getResponse())).toContain(PASSWORD_UNCHANGED_MESSAGE);
    expect(JSON.stringify(same.getResponse())).not.toContain(OLD_PASSWORD);
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);
    expect(tokenById(refresh.id).revokedAt).toBeNull();
    expect(passwords.hash).not.toHaveBeenCalled();
    expect(database.lockKeys).toEqual([]);
  });

  it('stores an Argon2id hash and makes the old access token and password fail', async () => {
    const realPasswords = new PasswordService();
    const real = new ChangePasswordService(
      database.client as unknown as PrismaService,
      realPasswords,
      new AuthRateLimitService(),
    );
    const user = seedUser({
      passwordHash: await realPasswords.hash(OLD_PASSWORD),
      globalRole: 'MODERATOR',
    });
    const refresh = seedToken(user.id, 'REFRESH');
    const prisma = database.client as unknown as PrismaService;
    const sessions = new RefreshSessionService(prisma);
    const jwt = new JwtAccessService({
      getOrThrow: () => TEST_JWT_SECRET,
    } as ConfigService);
    const guard = new JwtAuthGuard(jwt, sessions);
    const access = await jwt.sign(user.id, refresh.familyId ?? '', NOW);
    const request = { headers: { authorization: `Bearer ${access}` } };
    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);

    await real.changePassword(user.id, OLD_PASSWORD, NEW_PASSWORD);

    const stored = userById(user.id);
    expect(stored.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(stored.passwordHash).toContain(
      `m=${ARGON2ID_MEMORY_COST_KIB},t=${ARGON2ID_TIME_COST},p=${ARGON2ID_PARALLELISM}`,
    );
    expect(stored.passwordHash).not.toContain(NEW_PASSWORD);
    expect(stored.passwordHash).not.toContain(OLD_PASSWORD);
    await expect(realPasswords.verify(NEW_PASSWORD, stored.passwordHash)).resolves.toBe(
      true,
    );
    await expect(realPasswords.verify(OLD_PASSWORD, stored.passwordHash)).resolves.toBe(
      false,
    );
    await expect(guard.canActivate(contextFor(request))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    const login = new AuthSessionService(
      prisma,
      realPasswords,
      sessions,
      jwt,
      new AuthRateLimitService(),
    );
    await expect(
      login.login(
        { email: user.email, password: OLD_PASSWORD },
        '203.0.113.90',
        NOW,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    const signedIn = await login.login(
      { email: user.email, password: NEW_PASSWORD },
      '203.0.113.91',
      NOW,
    );
    expect(signedIn.response.user.id).toBe(user.id);
    expect(signedIn.response.user.globalRole).toBe('MODERATOR');
    expect(signedIn.response.accessToken).toEqual(expect.any(String));
    expect(signedIn.response.accessToken).not.toBe(access);
    expect(JSON.stringify(signedIn.response)).not.toContain(stored.passwordHash);
  });

  it('rolls every write back when a later token update fails and then accepts a retry', async () => {
    const user = seedUser();
    const refresh = seedToken(user.id, 'REFRESH');
    const reset = seedToken(user.id, 'PASSWORD_RESET');
    database.failNextTokenUpdateMany = true;

    const error = await rejected(user.id, OLD_PASSWORD, NEW_PASSWORD);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(error.message).toContain(PASSWORD_CHANGE_FAILED_MESSAGE);
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);
    expect(tokenById(refresh.id).revokedAt).toBeNull();
    expect(tokenById(reset.id).usedAt).toBeNull();
    expect(loggedText()).not.toContain(NEW_PASSWORD);
    expect(loggedText()).not.toContain(OLD_PASSWORD);
    expect(loggedText()).not.toContain(FAKE_HASH);
    expect(loggedText()).toContain('Error');

    await expect(
      service.changePassword(user.id, OLD_PASSWORD, NEW_PASSWORD),
    ).resolves.toEqual({ message: PASSWORD_CHANGED_MESSAGE });
    expect(userById(user.id).passwordHash).toBe(`hashed:${NEW_PASSWORD}`);
    expect(tokenById(refresh.id).revokedAt).not.toBeNull();
    expect(tokenById(reset.id).usedAt).not.toBeNull();
  });

  it('lets one concurrent change win and refuses the other without overwriting', async () => {
    const user = seedUser();
    const refresh = seedToken(user.id, 'REFRESH');
    const otherPassword = 'OtherStrongPassword123!';
    let arrived = 0;
    let release: () => void = () => undefined;
    const bothHashed = new Promise<void>((resolve) => {
      release = () => {
        arrived += 1;
        if (arrived === 2) {
          resolve();
        }
      };
    });
    passwords.hash.mockImplementation(async (password: string) => {
      release();
      await bothHashed;
      return `hashed:${password}`;
    });

    const [left, right] = await Promise.allSettled([
      service.changePassword(user.id, OLD_PASSWORD, NEW_PASSWORD),
      service.changePassword(user.id, OLD_PASSWORD, otherPassword),
    ]);
    const fulfilled = [left, right].filter((result) => result.status === 'fulfilled');
    const rejectedResults = [left, right].filter(
      (result) => result.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejectedResults).toHaveLength(1);
    const failure = rejectedResults[0];
    expect(failure?.status).toBe('rejected');
    if (failure?.status === 'rejected') {
      expect(failure.reason).toBeInstanceOf(ConflictException);
      expect(JSON.stringify(failure.reason.getResponse())).toContain(
        PASSWORD_CHANGE_CONFLICT_MESSAGE,
      );
      expect(JSON.stringify(failure.reason.getResponse())).not.toContain(
        otherPassword,
      );
    }
    const stored = userById(user.id).passwordHash;
    const winner = left.status === 'fulfilled' ? NEW_PASSWORD : otherPassword;
    const loser = winner === NEW_PASSWORD ? otherPassword : NEW_PASSWORD;
    expect(stored).toBe(`hashed:${winner}`);
    expect(stored).not.toBe(`hashed:${loser}`);
    expect(stored).not.toBe(FAKE_HASH);
    expect(tokenById(refresh.id).revokedAt?.toISOString()).toBe(NOW.toISOString());
    expect(
      database.lockKeys.filter((key) => key === `user:${user.id}`),
    ).toHaveLength(2);
  });

  it('limits further attempts for that user and still allows another user', async () => {
    const user = seedUser();
    const other = seedUser({ email: 'other@example.com' });

    for (let attempt = 0; attempt < CHANGE_PASSWORD_MAX_ATTEMPTS; attempt += 1) {
      const error = await rejected(user.id, 'WrongPassword123!', NEW_PASSWORD);
      expect(error.getStatus()).toBe(400);
    }

    const limited = await rejected(user.id, OLD_PASSWORD, NEW_PASSWORD);
    expect(limited).toBeInstanceOf(HttpException);
    expect(limited.getStatus()).toBe(429);
    expect(JSON.stringify(limited.getResponse())).not.toContain(OLD_PASSWORD);
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);

    await expect(
      service.changePassword(other.id, OLD_PASSWORD, NEW_PASSWORD),
    ).resolves.toEqual({ message: PASSWORD_CHANGED_MESSAGE });
    expect(userById(other.id).passwordHash).toBe(`hashed:${NEW_PASSWORD}`);
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);
  });

  it('refuses a disabled account inside the locked read without writing', async () => {
    const user = seedUser();
    passwords.hash.mockImplementation(async (password: string) => {
      user.disabledAt = NOW;
      return `hashed:${password}`;
    });

    const error = await rejected(user.id, OLD_PASSWORD, NEW_PASSWORD);

    expect(error).toBeInstanceOf(UnauthorizedException);
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);
    expect(userById(user.id).disabledAt?.toISOString()).toBe(NOW.toISOString());
  });

  function seedUser(overrides: Partial<StoredUser> = {}): StoredUser {
    const user: StoredUser = {
      id: randomUUID(),
      email: 'john@example.com',
      displayName: 'John Smith',
      passwordHash: FAKE_HASH,
      globalRole: 'USER',
      emailVerifiedAt: NOW,
      disabledAt: null,
      ...overrides,
    };
    database.users.push(user);
    return user;
  }

  function seedToken(
    userId: string,
    tokenType: string,
    overrides: Partial<StoredToken> = {},
  ): StoredToken {
    const token: StoredToken = {
      id: randomUUID(),
      userId,
      tokenHash: randomUUID(),
      tokenType,
      familyId: tokenType === 'REFRESH' ? randomUUID() : null,
      expiresAt: new Date(NOW.getTime() + 60 * 60 * 1000),
      usedAt: null,
      revokedAt: null,
      createdAt: NOW,
      ...overrides,
    };
    database.tokens.push(token);
    return token;
  }

  function tokenById(id: string): StoredToken {
    const token = database.tokens.find((entry) => entry.id === id);
    if (!token) {
      throw new Error('Token was not stored');
    }
    return token;
  }

  function userById(id: string): StoredUser {
    const user = database.users.find((entry) => entry.id === id);
    if (!user) {
      throw new Error('User was not stored');
    }
    return user;
  }

  async function rejected(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<HttpException> {
    try {
      await service.changePassword(userId, currentPassword, newPassword);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(HttpException);
      return error as HttpException;
    }
    throw new Error('Expected password change to fail');
  }

  function loggedText(): string {
    return errorLog.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
  }
});

function contextFor(request: object): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as ExecutionContext;
}
