import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_GLOBAL_PREFIX } from '../src/common/constants.js';
import { configureHttp } from '../src/configure-http.js';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { INVALID_CREDENTIALS_MESSAGE } from '../src/modules/auth/auth-session.service.js';
import {
  FORGOT_PASSWORD_MESSAGE,
  PASSWORD_RESET_RATE_LIMIT_MESSAGE,
  PASSWORD_RESET_REJECTED_MESSAGE,
  PASSWORD_RESET_SUCCESS_MESSAGE,
} from '../src/modules/auth/password-reset.service.js';
import { PASSWORD_RESET_IP_MAX_PER_HOUR } from '../src/modules/auth/services/password-reset-rate-limit.service.js';
import { EmailService } from '../src/modules/email/email.service.js';
import { composePasswordResetEmail } from '../src/modules/email/password-reset-email.js';
import {
  InMemoryAuthDatabase,
  type StoredToken,
  type StoredUser,
} from './support/in-memory-auth-db.js';

const ORIGIN = 'http://localhost:3001';
const PASSWORD = 'StrongPassword123!';
const NEW_PASSWORD = 'NewStrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';

describe('password reset HTTP', () => {
  let app: INestApplication<App>;
  let database: InMemoryAuthDatabase;
  const sent: Array<{ to: string; displayName: string; rawToken: string }> = [];
  const email = {
    sendPasswordReset: vi.fn(
      async (input: { to: string; displayName: string; rawToken: string }) => {
        const message = composePasswordResetEmail({
          from: 'noreply@example.com',
          frontendUrl: ORIGIN,
          to: input.to,
          displayName: input.displayName,
          rawToken: input.rawToken,
        });
        expect(message.subject).toBe('Reset your Pacificvido password');
        expect(message.text).toContain(
          `${ORIGIN}/reset-password?token=${input.rawToken}`,
        );
        expect(message.html).toContain(
          `${ORIGIN}/reset-password?token=${input.rawToken}`,
        );
        sent.push(input);
      },
    ),
  };

  beforeEach(async () => {
    database = new InMemoryAuthDatabase();
    sent.length = 0;
    email.sendPasswordReset.mockClear();
    email.sendPasswordReset.mockImplementation(
      async (input: { to: string; displayName: string; rawToken: string }) => {
        const message = composePasswordResetEmail({
          from: 'noreply@example.com',
          frontendUrl: ORIGIN,
          to: input.to,
          displayName: input.displayName,
          rawToken: input.rawToken,
        });
        expect(message.subject).toBe('Reset your Pacificvido password');
        expect(message.text).toContain(
          `${ORIGIN}/reset-password?token=${input.rawToken}`,
        );
        expect(message.html).toContain(
          `${ORIGIN}/reset-password?token=${input.rawToken}`,
        );
        sent.push(input);
      },
    );

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(database.client)
      .overrideProvider(EmailService)
      .useValue(email)
      .compile();

    app = moduleFixture.createNestApplication();
    configureHttp(app);
    app.setGlobalPrefix(API_GLOBAL_PREFIX);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('sends one link and uses the same body for unknown, unverified, and disabled accounts', async () => {
    const user = seedUser(database, { displayName: 'John <script>' });
    seedUser(database, {
      email: 'pending@example.com',
      emailVerifiedAt: null,
    });
    seedUser(database, {
      email: 'blocked@example.com',
      disabledAt: new Date(),
    });

    const sentReset = await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: '  John@Example.com ' })
      .expect(200);
    const unknown = await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'missing@example.com' })
      .expect(200);
    const unverified = await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'pending@example.com' })
      .expect(200);
    const disabled = await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'blocked@example.com' })
      .expect(200);

    expect(sentReset.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    expect(unknown.body).toEqual(sentReset.body);
    expect(unverified.body).toEqual(sentReset.body);
    expect(disabled.body).toEqual(sentReset.body);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('john@example.com');
    expect(sent[0]?.displayName).toBe('John <script>');
    expect(JSON.stringify(sentReset.body)).not.toContain(sent[0]?.rawToken);
    expect(
      database.tokens.filter(
        (token) => token.userId === user.id && token.tokenType === 'PASSWORD_RESET',
      ),
    ).toHaveLength(1);
    expect(database.tokens[0]?.tokenHash).toBe(
      createHash('sha256').update(sent[0]?.rawToken ?? '').digest('hex'),
    );
    expect(database.tokens[0]?.familyId).toBeNull();
    expect(database.tokens[0]?.revokedAt).toBeNull();
    expect(database.users.find((entry) => entry.id === user.id)?.emailVerifiedAt)
      .toEqual(user.emailVerifiedAt);
  });

  it('does not send a second link inside the cooldown', async () => {
    seedUser(database);
    await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'john@example.com' })
      .expect(200);
    const first = sent[0]?.rawToken ?? '';

    const second = await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'john@example.com' })
      .expect(200);

    expect(second.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    expect(sent).toHaveLength(1);
    expect(database.tokens.filter((token) => token.usedAt === null)).toHaveLength(
      1,
    );
    expect(JSON.stringify(second.body)).not.toContain(first);
  });

  it('returns the same 429 for every address and ignores X-Forwarded-For', async () => {
    seedUser(database);

    for (let attempt = 0; attempt < PASSWORD_RESET_IP_MAX_PER_HOUR; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/auth/forgot-password')
        .send({ email: `missing-${attempt}@example.com` })
        .expect(200);
    }

    const spoofed = await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ email: 'other@example.com' })
      .expect(429);
    const known = await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'john@example.com' })
      .expect(429);

    expect(spoofed.body).toEqual(known.body);
    expect(spoofed.body.message).toBe(PASSWORD_RESET_RATE_LIMIT_MESSAGE);
    expect(JSON.stringify(spoofed.body)).not.toContain('other@example.com');
    expect(JSON.stringify(known.body)).not.toContain('john@example.com');
    expect(sent).toHaveLength(0);
  });

  it('resets the password, revokes every session, and signs in only with the new password', async () => {
    const verifiedAt = new Date('2026-06-01T00:00:00.000Z');
    const user = seedUser(database, {
      globalRole: 'MODERATOR',
      emailVerifiedAt: verifiedAt,
    });
    const firstLogin = await login(PASSWORD);
    const secondLogin = await login(PASSWORD);
    const firstAccess = firstLogin.body.accessToken as string;
    const secondAccess = secondLogin.body.accessToken as string;
    const firstCookie = refreshCookie(firstLogin);
    const secondCookie = refreshCookie(secondLogin);

    await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: user.email })
      .expect(200);
    const rawToken = sent[0]?.rawToken ?? '';

    const reset = await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: NEW_PASSWORD })
      .expect(200);

    expect(reset.body).toEqual({ message: PASSWORD_RESET_SUCCESS_MESSAGE });
    expect(reset.body.accessToken).toBeUndefined();
    expect(refreshCookies(reset)).toEqual([]);
    expect(JSON.stringify(reset.body)).not.toContain(rawToken);
    expect(JSON.stringify(reset.body)).not.toContain(NEW_PASSWORD);
    const stored = database.users.find((entry) => entry.id === user.id);
    expect(stored?.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(stored?.passwordHash).not.toContain(NEW_PASSWORD);
    expect(stored?.passwordHash).not.toBe(PASSWORD_HASH);
    expect(stored?.emailVerifiedAt?.toISOString()).toBe(verifiedAt.toISOString());
    expect(stored?.globalRole).toBe('MODERATOR');
    expect(
      database.tokens
        .filter((token) => token.tokenType === 'REFRESH')
        .every((token) => token.revokedAt !== null),
    ).toBe(true);
    expect(
      database.tokens.find((token) => token.tokenType === 'PASSWORD_RESET')
        ?.revokedAt,
    ).toBeNull();

    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${firstAccess}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${secondAccess}`)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${firstCookie}`)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${secondCookie}`)
      .expect(401);

    const oldPassword = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(401);
    expect(oldPassword.body.message).toBe(INVALID_CREDENTIALS_MESSAGE);

    const signedIn = await login(NEW_PASSWORD);
    expect(signedIn.body.user).toEqual({
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      globalRole: 'MODERATOR',
      emailVerified: true,
    });
    expect(refreshCookie(signedIn).length).toBeGreaterThan(40);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${signedIn.body.accessToken as string}`)
      .expect(200);
  });

  it('uses one error body for a malformed, expired, used, and foreign token', async () => {
    const user = seedUser(database);
    await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: user.email })
      .expect(200);
    const rawToken = sent[0]?.rawToken ?? '';
    const verification = seedOpaqueToken(database, user.id, 'EMAIL_VERIFICATION');

    const malformed = await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: 'not-a-token', newPassword: NEW_PASSWORD })
      .expect(400);
    const foreign = await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: verification, newPassword: NEW_PASSWORD })
      .expect(400);
    const resetRow = database.tokens.find(
      (token) => token.tokenType === 'PASSWORD_RESET',
    );
    if (!resetRow) {
      throw new Error('Reset token was not stored');
    }
    resetRow.expiresAt = new Date(Date.now() - 1000);
    const expired = await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: NEW_PASSWORD })
      .expect(400);
    resetRow.expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: NEW_PASSWORD })
      .expect(200);
    const used = await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: 'AnotherStrongPassword123!' })
      .expect(400);

    expect(expired.body).toEqual(malformed.body);
    expect(used.body).toEqual(malformed.body);
    expect(foreign.body).toEqual(malformed.body);
    expect(malformed.body.message).toBe(PASSWORD_RESET_REJECTED_MESSAGE);
    expect(JSON.stringify(malformed.body)).not.toContain(rawToken);
    expect(
      database.tokens.find((token) => token.tokenType === 'EMAIL_VERIFICATION')
        ?.usedAt,
    ).toBeNull();
    expect(database.users[0]?.passwordHash).not.toBe(PASSWORD_HASH);
  });

  it('rejects a short password and does not open a session', async () => {
    seedUser(database);
    await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'john@example.com' })
      .expect(200);
    const rawToken = sent[0]?.rawToken ?? '';

    const response = await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: 'short' })
      .expect(400);

    expect(JSON.stringify(response.body)).not.toContain('short');
    expect(JSON.stringify(response.body)).not.toContain(rawToken);
    expect(refreshCookies(response)).toEqual([]);
    expect(database.tokens[0]?.usedAt).toBeNull();
    expect(database.users[0]?.passwordHash).toBe(PASSWORD_HASH);

    await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: NEW_PASSWORD })
      .expect(200);
  });

  it('keeps a usable token when delivery fails and omits secrets from the log', async () => {
    seedUser(database);
    const errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    email.sendPasswordReset.mockImplementation(
      async (input: { to: string; rawToken: string }) => {
        throw new Error(
          `SMTP token=${input.rawToken} to=${input.to} secret-mail-host`,
        );
      },
    );

    const response = await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'john@example.com' })
      .expect(200);

    const rawToken = email.sendPasswordReset.mock.calls.at(-1)?.[0].rawToken as
      string;
    const logged = errorLog.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
    errorLog.mockRestore();

    expect(response.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    expect(JSON.stringify(response.body)).not.toContain(rawToken);
    expect(JSON.stringify(response.body)).not.toContain('secret-mail-host');
    expect(logged).not.toContain(rawToken);
    expect(logged).not.toContain('secret-mail-host');
    expect(logged).not.toContain('john@example.com');
    expect(database.tokens[0]?.usedAt).toBeNull();

    email.sendPasswordReset.mockResolvedValue(undefined);
    await request(app.getHttpServer())
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: NEW_PASSWORD })
      .expect(200);
  });

  it('lets one of two concurrent resets consume the token', async () => {
    seedUser(database);
    await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .send({ email: 'john@example.com' })
      .expect(200);
    const rawToken = sent[0]?.rawToken ?? '';

    const responses = await Promise.all([
      request(app.getHttpServer())
        .post('/api/auth/reset-password')
        .send({ token: rawToken, newPassword: NEW_PASSWORD }),
      request(app.getHttpServer())
        .post('/api/auth/reset-password')
        .send({ token: rawToken, newPassword: 'OtherStrongPassword123!' }),
    ]);

    const statuses = responses
      .map((response) => response.status)
      .sort((left, right) => left - right);
    expect(statuses).toEqual([200, 400]);
    expect(responses.find((response) => response.status === 400)?.body.message).toBe(
      PASSWORD_RESET_REJECTED_MESSAGE,
    );
    expect(database.tokens.filter((token) => token.usedAt !== null)).toHaveLength(
      1,
    );
    expect(refreshCookies(responses[0] as Response)).toEqual([]);
    expect(refreshCookies(responses[1] as Response)).toEqual([]);
  });

  async function login(password: string): Promise<Response> {
    return request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password })
      .expect(200);
  }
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

function seedOpaqueToken(
  database: InMemoryAuthDatabase,
  userId: string,
  tokenType: string,
): string {
  const rawToken = randomBytes(32).toString('base64url');
  const token: StoredToken = {
    id: randomUUID(),
    userId,
    tokenHash: createHash('sha256').update(rawToken).digest('hex'),
    tokenType,
    familyId: tokenType === 'REFRESH' ? randomUUID() : null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    usedAt: null,
    revokedAt: null,
    createdAt: new Date(),
  };
  database.tokens.push(token);
  return rawToken;
}

function refreshCookie(response: Response): string {
  const header = refreshCookies(response)[0];
  expect(header).toBeDefined();
  const token = (header ?? '').split(';')[0]?.slice('refresh_token='.length);
  return token ?? '';
}

function refreshCookies(response: Response): string[] {
  const header = response.headers['set-cookie'];
  if (header === undefined) {
    return [];
  }
  const list = Array.isArray(header) ? header : [header];
  return list.filter((entry) => entry.startsWith('refresh_token='));
}
