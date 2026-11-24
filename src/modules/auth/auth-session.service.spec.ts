import { randomUUID } from 'node:crypto';
import {
  ForbiddenException,
  HttpException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import { InMemoryAuthDatabase } from '../../../test/support/in-memory-auth-db.js';
import type { StoredUser } from '../../../test/support/in-memory-auth-db.js';
import {
  AUTH_RATE_LIMIT_MESSAGE,
  AuthSessionService,
  EMAIL_NOT_VERIFIED_MESSAGE,
  INVALID_CREDENTIALS_MESSAGE,
} from './auth-session.service.js';
import { PasswordService } from './services/password.service.js';
import { DUMMY_PASSWORD_HASH } from './services/password-timing.js';
import { JwtAccessService } from './services/jwt-access.service.js';
import { AuthRateLimitService, LOGIN_MAX_ATTEMPTS } from './services/auth-rate-limit.service.js';
import {
  hashRefreshToken,
  RefreshSessionService,
} from './services/refresh-session.service.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const PASSWORD = 'StrongPassword123!';
const TEST_JWT_SECRET = 'test-jwt-signing-key-9f3c2a7b1e8d4c6f';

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

function jwtService(): JwtAccessService {
  return new JwtAccessService({
    getOrThrow: (key: string) => {
      if (key !== 'JWT_SECRET') {
        throw new Error(`Missing ${key}`);
      }
      return TEST_JWT_SECRET;
    },
  } as ConfigService);
}

describe('AuthSessionService', () => {
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorLog.mockRestore();
  });

  function setup(user?: StoredUser): {
    database: InMemoryAuthDatabase;
    service: AuthSessionService;
    passwords: { verify: ReturnType<typeof vi.fn> };
    user: StoredUser;
  } {
    const database = new InMemoryAuthDatabase();
    const seeded = user ?? seedUser(database);
    if (user && !database.users.includes(user)) {
      database.users.push(user);
    }
    const passwords = {
      verify: vi.fn(async (password: string, hash: string) => {
        if (hash === DUMMY_PASSWORD_HASH) {
          return false;
        }
        return hash === seeded.passwordHash && password === PASSWORD;
      }),
    };
    const sessions = new RefreshSessionService(
      database.client as unknown as PrismaService,
    );
    return {
      database,
      passwords,
      user: seeded,
      service: new AuthSessionService(
        database.client as unknown as PrismaService,
        passwords as unknown as PasswordService,
        sessions,
        jwtService(),
        new AuthRateLimitService(),
      ),
    };
  }

  it('verifies the fixed dummy hash as Argon2id and rejects the sample password', async () => {
    const passwords = new PasswordService();
    await expect(
      passwords.verify(PASSWORD, DUMMY_PASSWORD_HASH),
    ).resolves.toBe(false);
  });

  it('logs in a verified user without putting the refresh secret in the response', async () => {
    const { database, service, user } = setup();

    const result = await service.login(
      { email: '  John@Example.COM ', password: PASSWORD },
      '203.0.113.5',
      NOW,
    );
    const payload = JSON.parse(
      Buffer.from(result.response.accessToken.split('.')[1] ?? '', 'base64url').toString(
        'utf8',
      ),
    ) as { sub: string; fam: string; exp: number; iat: number };

    expect(result.response).toEqual({
      accessToken: result.response.accessToken,
      tokenType: 'Bearer',
      expiresIn: 900,
      user: {
        id: user.id,
        email: 'john@example.com',
        displayName: 'John Smith',
        globalRole: 'USER',
        emailVerified: true,
      },
    });
    expect(result.response).not.toHaveProperty('refreshToken');
    expect(JSON.stringify(result.response)).not.toContain(result.refreshToken);
    expect(JSON.stringify(result.response)).not.toContain(PASSWORD);
    expect(JSON.stringify(result.response)).not.toContain(user.passwordHash);
    expect(payload.sub).toBe(user.id);
    expect(payload.fam).toBe(database.tokens[0]?.familyId);
    expect(payload.exp - payload.iat).toBe(900);
    expect(database.tokens[0]?.tokenHash).toBe(
      hashRefreshToken(result.refreshToken),
    );
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('uses one neutral error for a wrong password, an unknown email, and a disabled user', async () => {
    const { service, passwords, database, user } = setup();
    const wrong = await rejection(
      service.login(
        { email: user.email, password: 'WrongPassword123!' },
        '203.0.113.6',
        NOW,
      ),
    );
    const unknown = await rejection(
      service.login(
        { email: 'missing@example.com', password: PASSWORD },
        '203.0.113.7',
        NOW,
      ),
    );
    user.disabledAt = NOW;
    const disabled = await rejection(
      service.login(
        { email: user.email, password: PASSWORD },
        '203.0.113.8',
        NOW,
      ),
    );

    expect(wrong).toBeInstanceOf(UnauthorizedException);
    expect(wrong.getResponse()).toEqual(unknown.getResponse());
    expect(wrong.getResponse()).toEqual(disabled.getResponse());
    expect(wrong.message).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(passwords.verify).toHaveBeenCalledWith(PASSWORD, DUMMY_PASSWORD_HASH);
    expect(database.tokens).toHaveLength(0);
    expect(JSON.stringify(wrong.getResponse())).not.toContain(user.email);
    expect(JSON.stringify(unknown.getResponse())).not.toContain(
      'missing@example.com',
    );
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('returns a distinct error for an enabled unverified account and stays neutral if it is also disabled', async () => {
    const { service, database, user } = setup();
    user.emailVerifiedAt = null;

    const unverified = await rejection(
      service.login({ email: user.email, password: PASSWORD }, '203.0.113.9', NOW),
    );
    expect(unverified).toBeInstanceOf(ForbiddenException);
    expect(unverified.message).toBe(EMAIL_NOT_VERIFIED_MESSAGE);
    expect(database.tokens).toHaveLength(0);

    user.disabledAt = NOW;
    const blocked = await rejection(
      service.login(
        { email: user.email, password: PASSWORD },
        '203.0.113.10',
        NOW,
      ),
    );
    expect(blocked).toBeInstanceOf(UnauthorizedException);
    expect(blocked.message).toBe(INVALID_CREDENTIALS_MESSAGE);
  });

  it('stops the eleventh login before another password verification', async () => {
    const { service, passwords } = setup();
    const input = { email: 'missing@example.com', password: PASSWORD };

    for (let attempt = 0; attempt < LOGIN_MAX_ATTEMPTS; attempt += 1) {
      await rejection(service.login(input, '203.0.113.40', NOW));
    }
    const limited = await rejection(service.login(input, '203.0.113.40', NOW));

    expect(limited.getStatus()).toBe(429);
    expect(limited.message).toBe(AUTH_RATE_LIMIT_MESSAGE);
    expect(passwords.verify).toHaveBeenCalledTimes(LOGIN_MAX_ATTEMPTS);
  });

  it('keeps the family revocation after the reused refresh is rejected', async () => {
    const { database, service } = setup();
    const loggedIn = await service.login(
      { email: 'john@example.com', password: PASSWORD },
      '203.0.113.11',
      NOW,
    );
    await service.refresh(loggedIn.refreshToken, '203.0.113.11', NOW);

    const reused = await rejection(
      service.refresh(
        loggedIn.refreshToken,
        '203.0.113.11',
        new Date(NOW.getTime() + 1000),
      ),
    );

    expect(reused).toBeInstanceOf(UnauthorizedException);
    const familyId = database.tokens[0]?.familyId;
    const family = database.tokens.filter((token) => token.familyId === familyId);
    expect(family.every((token) => token.revokedAt !== null)).toBe(true);
  });

  it('logs out only the presented family and accepts a repeated or unknown cookie', async () => {
    const { database, service } = setup();
    const first = await service.login(
      { email: 'john@example.com', password: PASSWORD },
      '203.0.113.12',
      NOW,
    );
    const second = await service.login(
      { email: 'john@example.com', password: PASSWORD },
      '203.0.113.12',
      NOW,
    );

    await service.logout(first.refreshToken, NOW);
    await service.logout(first.refreshToken, NOW);
    await service.logout(undefined, NOW);

    const firstHash = hashRefreshToken(first.refreshToken);
    const secondHash = hashRefreshToken(second.refreshToken);
    expect(
      database.tokens.find((token) => token.tokenHash === firstHash)?.revokedAt,
    ).toEqual(NOW);
    expect(
      database.tokens.find((token) => token.tokenHash === secondHash)?.revokedAt,
    ).toBeNull();
    expect(database.tokens).toHaveLength(2);
  });

  it('logs only the error name when password verification throws', async () => {
    const { service, passwords } = setup();
    passwords.verify.mockRejectedValue(
      new Error(`verifier failed for ${PASSWORD} and ${DUMMY_PASSWORD_HASH}`),
    );

    const rejected = await rejection(
      service.login(
        { email: 'missing@example.com', password: PASSWORD },
        '203.0.113.13',
        NOW,
      ),
    );
    const logged = errorLog.mock.calls.map((call) => call.map(String).join(' ')).join('\n');

    expect(rejected.message).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(logged).toContain('Error');
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(DUMMY_PASSWORD_HASH);
  });
});

async function rejection(promise: Promise<unknown>): Promise<HttpException> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof HttpException) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a rejection');
}
