import { INestApplication, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_GLOBAL_PREFIX } from '../src/common/constants.js';
import { configureHttp } from '../src/configure-http.js';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { AUTH_RATE_LIMIT_MESSAGE } from '../src/modules/auth/session.constants.js';
import {
  CURRENT_PASSWORD_REJECTED_MESSAGE,
  PASSWORD_CHANGED_MESSAGE,
  PASSWORD_CHANGE_FAILED_MESSAGE,
  PASSWORD_UNCHANGED_MESSAGE,
} from '../src/modules/auth/change-password.service.js';
import { INVALID_CREDENTIALS_MESSAGE } from '../src/modules/auth/auth-session.service.js';
import { CHANGE_PASSWORD_MAX_ATTEMPTS } from '../src/modules/auth/services/auth-rate-limit.service.js';
import { JwtAccessService } from '../src/modules/auth/services/jwt-access.service.js';
import {
  ARGON2ID_MEMORY_COST_KIB,
  ARGON2ID_PARALLELISM,
  ARGON2ID_TIME_COST,
} from '../src/modules/auth/services/password.service.js';
import {
  InMemoryAuthDatabase,
  type StoredToken,
  type StoredUser,
} from './support/in-memory-auth-db.js';

const ORIGIN = 'http://localhost:3001';
const PASSWORD = 'StrongPassword123!';
const NEW_PASSWORD = 'NewPassword123!';
const OTHER_PASSWORD = 'OtherPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';

describe('change password (e2e)', () => {
  let app: INestApplication<App>;
  let database: InMemoryAuthDatabase;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    database = new InMemoryAuthDatabase();
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(database.client)
      .compile();

    app = moduleFixture.createNestApplication();
    configureHttp(app);
    app.setGlobalPrefix(API_GLOBAL_PREFIX);
    await app.init();
  });

  afterEach(async () => {
    errorLog.mockRestore();
    if (app !== undefined) {
      await app.close();
    }
  });

  it('replaces the password, revokes every session, and requires a new login', async () => {
    const user = seedUser(database, { globalRole: 'MODERATOR' });
    const other = seedUser(database, { email: 'other@example.com' });
    const unusedReset = seedToken(database, user.id, 'PASSWORD_RESET');
    const usedReset = seedToken(database, user.id, 'PASSWORD_RESET', {
      usedAt: new Date('2026-05-01T00:00:00.000Z'),
    });
    const verification = seedToken(database, user.id, 'EMAIL_VERIFICATION');
    const first = await login(app, user.email, PASSWORD);
    const second = await login(app, user.email, PASSWORD);
    const otherSession = await login(app, other.email, PASSWORD);

    const changed = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${first.accessToken}`)
      .set('Cookie', `refresh_token=${first.refreshToken}`)
      .set('X-Forwarded-For', '198.51.100.20')
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(200);

    const stored = database.users.find((entry) => entry.id === user.id);
    expect(changed.headers['cache-control']).toBe('no-store');
    expect(changed.body).toEqual({ message: PASSWORD_CHANGED_MESSAGE });
    expect(Object.keys(changed.body)).toEqual(['message']);
    expect(changed.body.accessToken).toBeUndefined();
    expect(secretFree(changed.body)).toBe(true);
    const cleared = clearedCookie(changed);
    expect(cleared.toLowerCase()).toContain('samesite=lax');
    expect(cleared).not.toContain(first.refreshToken);
    expect(stored?.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(stored?.passwordHash).toContain(
      `m=${ARGON2ID_MEMORY_COST_KIB},t=${ARGON2ID_TIME_COST},p=${ARGON2ID_PARALLELISM}`,
    );
    expect(stored?.passwordHash).not.toContain(NEW_PASSWORD);
    expect(stored?.passwordHash).not.toContain(PASSWORD);
    expect(stored?.passwordHash).not.toBe(PASSWORD_HASH);
    expect(stored?.displayName).toBe('John Smith');
    expect(stored?.email).toBe('john@example.com');
    expect(stored?.globalRole).toBe('MODERATOR');
    expect(stored?.emailVerifiedAt).toEqual(user.emailVerifiedAt);
    expect(database.users.find((entry) => entry.id === other.id)?.passwordHash).toBe(
      PASSWORD_HASH,
    );

    const userRefresh = database.tokens.filter(
      (token) => token.userId === user.id && token.tokenType === 'REFRESH',
    );
    expect(userRefresh.length).toBeGreaterThanOrEqual(2);
    expect(userRefresh.every((token) => token.revokedAt !== null)).toBe(true);
    expect(
      database.tokens.find((token) => token.id === unusedReset.id)?.usedAt,
    ).toBeInstanceOf(Date);
    expect(
      database.tokens.find((token) => token.id === unusedReset.id)?.revokedAt,
    ).toBeNull();
    expect(database.tokens.find((token) => token.id === usedReset.id)?.usedAt).toEqual(
      usedReset.usedAt,
    );
    expect(
      database.tokens.find((token) => token.id === verification.id)?.usedAt,
    ).toBeNull();
    expect(
      database.tokens.find(
        (token) => token.userId === other.id && token.tokenType === 'REFRESH',
      )?.revokedAt,
    ).toBeNull();

    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${first.accessToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${second.accessToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${first.refreshToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${second.refreshToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${otherSession.accessToken}`)
      .expect(200);

    const oldLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(401);
    expect(oldLogin.body.message).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(JSON.stringify(oldLogin.body)).not.toContain(PASSWORD);

    const signedIn = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: NEW_PASSWORD })
      .expect(200);
    expect(signedIn.body.user).toMatchObject({
      id: user.id,
      displayName: 'John Smith',
      globalRole: 'MODERATOR',
      emailVerified: true,
    });
    expect(JSON.stringify(signedIn.body)).not.toContain(stored?.passwordHash ?? '');
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${signedIn.body.accessToken as string}`)
      .expect(200);
  });

  it('rejects a wrong current password and keeps the session', async () => {
    const user = seedUser(database);
    const session = await login(app, user.email, PASSWORD);
    const wrong = 'WrongPassword123!';

    const response = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .set('Cookie', `refresh_token=${session.refreshToken}`)
      .send({ currentPassword: wrong, newPassword: NEW_PASSWORD })
      .expect(400);

    expect(response.body.message).toBe(CURRENT_PASSWORD_REJECTED_MESSAGE);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toContain(wrong);
    expect(JSON.stringify(response.body)).not.toContain(PASSWORD_HASH);
    expect(database.users.find((entry) => entry.id === user.id)?.passwordHash).toBe(
      PASSWORD_HASH,
    );
    expect(database.tokens.every((token) => token.revokedAt === null)).toBe(true);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .expect(200);
  });

  it('rejects a weak, email-matching, or unchanged password', async () => {
    const user = seedUser(database);
    const session = await login(app, user.email, PASSWORD);
    const shortPassword = 'short-pass';

    const weak = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ currentPassword: PASSWORD, newPassword: shortPassword })
      .expect(400);
    const emailPassword = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ currentPassword: PASSWORD, newPassword: user.email })
      .expect(400);
    const same = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ currentPassword: PASSWORD, newPassword: PASSWORD })
      .expect(400);

    expect(emailPassword.body.message).toBe('password is invalid');
    expect(same.body.message).toBe(PASSWORD_UNCHANGED_MESSAGE);
    expect(JSON.stringify(weak.body)).not.toContain(shortPassword);
    expect(JSON.stringify(emailPassword.body)).not.toContain(PASSWORD);
    expect(JSON.stringify(same.body)).not.toContain(PASSWORD);
    expect(weak.headers['set-cookie']).toBeUndefined();
    expect(database.users.find((entry) => entry.id === user.id)?.passwordHash).toBe(
      PASSWORD_HASH,
    );
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .expect(200);
  });

  it('rolls back when the token update fails and keeps the old password usable', async () => {
    const user = seedUser(database);
    const reset = seedToken(database, user.id, 'PASSWORD_RESET');
    const session = await login(app, user.email, PASSWORD);
    database.failNextTokenUpdateMany = true;

    const response = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(500);

    expect(response.body.message).toBe(PASSWORD_CHANGE_FAILED_MESSAGE);
    expect(secretFree(response.body)).toBe(true);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(database.users.find((entry) => entry.id === user.id)?.passwordHash).toBe(
      PASSWORD_HASH,
    );
    expect(database.tokens.find((token) => token.id === reset.id)?.usedAt).toBeNull();
    expect(
      database.tokens
        .filter((token) => token.tokenType === 'REFRESH')
        .every((token) => token.revokedAt === null),
    ).toBe(true);
    expect(errorLog.mock.calls.map((call: any) => call.map(String).join(' ')).join('\n')).not.toContain(
      NEW_PASSWORD,
    );
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(200);
  });

  it('keeps a single hash when two changes run together', async () => {
    const user = seedUser(database);
    const session = await login(app, user.email, PASSWORD);

    const [first, second] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/auth/change-password')
        .set('Authorization', `Bearer ${session.accessToken}`)
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      request(app.getHttpServer())
        .post('/api/auth/change-password')
        .set('Authorization', `Bearer ${session.accessToken}`)
        .send({ currentPassword: PASSWORD, newPassword: OTHER_PASSWORD }),
    ]);
    const responses = [first, second];
    const succeeded = responses.filter((response) => response.status === 200);
    const losers = responses.filter((response) => response.status !== 200);

    expect(succeeded).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect([400, 401, 409]).toContain(losers[0]?.status);
    expect(secretFree(succeeded[0]?.body)).toBe(true);
    expect(secretFree(losers[0]?.body)).toBe(true);
    expect(succeeded[0]?.body.accessToken).toBeUndefined();
    expect(
      database.tokens
        .filter((token) => token.userId === user.id && token.tokenType === 'REFRESH')
        .every((token) => token.revokedAt !== null),
    ).toBe(true);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .expect(401);

    const stored = database.users.find((entry) => entry.id === user.id);
    const newLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: NEW_PASSWORD });
    const otherLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: OTHER_PASSWORD });
    const oldLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(401);

    const winners = [newLogin.status, otherLogin.status].filter(
      (status) => status === 200,
    );
    expect(winners).toHaveLength(1);
    expect(oldLogin.body.message).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(stored?.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(stored?.passwordHash).not.toContain(NEW_PASSWORD);
    expect(stored?.passwordHash).not.toContain(OTHER_PASSWORD);
  });

  it('limits attempts for the signed-in user without trusting X-Forwarded-For', async () => {
    const user = seedUser(database);
    const other = seedUser(database, { email: 'other@example.com' });
    const session = await login(app, user.email, PASSWORD);
    const otherSession = await login(app, other.email, PASSWORD);

    for (let attempt = 0; attempt < CHANGE_PASSWORD_MAX_ATTEMPTS; attempt += 1) {
      const wrong = await request(app.getHttpServer())
        .post('/api/auth/change-password')
        .set('Authorization', `Bearer ${session.accessToken}`)
        .set('X-Forwarded-For', `198.51.100.${attempt}`)
        .send({ currentPassword: 'WrongPassword123!', newPassword: NEW_PASSWORD })
        .expect(400);
      expect(wrong.body.message).toBe(CURRENT_PASSWORD_REJECTED_MESSAGE);
    }

    const limited = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(429);
    const otherAttempt = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${otherSession.accessToken}`)
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ currentPassword: 'WrongPassword123!', newPassword: NEW_PASSWORD })
      .expect(400);

    expect(limited.body.message).toBe(AUTH_RATE_LIMIT_MESSAGE);
    expect(JSON.stringify(limited.body)).not.toContain(PASSWORD);
    expect(JSON.stringify(limited.body)).not.toContain(NEW_PASSWORD);
    expect(otherAttempt.body.message).toBe(CURRENT_PASSWORD_REJECTED_MESSAGE);
    expect(database.users.find((entry) => entry.id === user.id)?.passwordHash).toBe(
      PASSWORD_HASH,
    );
    expect(database.users.find((entry) => entry.id === other.id)?.passwordHash).toBe(
      PASSWORD_HASH,
    );
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .expect(200);
  });

  it('rejects a missing, expired, or revoked access token and unknown fields', async () => {
    const user = seedUser(database);
    const session = await login(app, user.email, PASSWORD);
    const expired = await app.get(JwtAccessService).sign(
      user.id,
      database.tokens[0]?.familyId ?? randomUUID(),
      new Date(Date.now() - 16 * 60 * 1000),
    );
    const injected = 'injected-hash';

    await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${expired}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(401);

    database.tokens[0]!.revokedAt = new Date();
    await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(401);

    database.tokens[0]!.revokedAt = null;
    user.disabledAt = new Date();
    await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(401);
    user.disabledAt = null;

    const extra = await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
        userId: user.id,
        passwordHash: injected,
        globalRole: 'SUPER_ADMIN',
      })
      .expect(400);

    expect(JSON.stringify(extra.body)).not.toContain(injected);
    expect(JSON.stringify(extra.body)).not.toContain(PASSWORD);
    expect(JSON.stringify(extra.body)).not.toContain(NEW_PASSWORD);
    expect(JSON.stringify(extra.body)).not.toContain('SUPER_ADMIN');
    expect(database.users.find((entry) => entry.id === user.id)?.passwordHash).toBe(
      PASSWORD_HASH,
    );
    expect(database.users.find((entry) => entry.id === user.id)?.globalRole).toBe(
      'USER',
    );
  });
});

function seedUser(
  database: InMemoryAuthDatabase,
  overrides: Partial<StoredUser> = {},
): StoredUser {
  const user: StoredUser = {
    id: randomUUID(),
    email: 'john@example.com',
    displayName: 'John Smith',
    passwordHash: PASSWORD_HASH,
    globalRole: 'USER',
    emailVerifiedAt: new Date('2026-06-01T00:00:00.000Z'),
    disabledAt: null,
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
    tokenHash: randomUUID().replaceAll('-', ''),
    tokenType,
    familyId: tokenType === 'REFRESH' ? randomUUID() : null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    usedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    ...overrides,
  };
  database.tokens.push(token);
  return token;
}

async function login(
  app: INestApplication<App>,
  email: string,
  password: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const response = await request(app.getHttpServer())
    .post('/api/auth/login')
    .send({ email, password })
    .expect(200);
  return {
    accessToken: response.body.accessToken as string,
    refreshToken: refreshCookie(response),
  };
}

function refreshCookie(response: Response): string {
  const header = cookieHeaders(response).find((entry) =>
    entry.startsWith('refresh_token='),
  );
  expect(header).toBeDefined();
  const token = (header ?? '').split(';')[0]?.slice('refresh_token='.length);
  expect(token && token.length > 40).toBe(true);
  return token ?? '';
}

function clearedCookie(response: Response): string {
  const header = cookieHeaders(response).find((entry) =>
    entry.startsWith('refresh_token='),
  );
  expect(header).toBeDefined();
  expect(header?.toLowerCase()).toContain('path=/api/auth');
  expect(header?.toLowerCase()).toContain('httponly');
  return header ?? '';
}

function cookieHeaders(response: Response): string[] {
  const header = response.headers['set-cookie'];
  if (header === undefined) {
    return [];
  }
  return Array.isArray(header) ? header : [header];
}

function secretFree(body: unknown): boolean {
  const serialized = JSON.stringify(body);
  return (
    !serialized.includes(PASSWORD) &&
    !serialized.includes(NEW_PASSWORD) &&
    !serialized.includes(OTHER_PASSWORD) &&
    !serialized.includes(PASSWORD_HASH) &&
    !serialized.includes('passwordHash') &&
    !serialized.includes('disabledAt')
  );
}
