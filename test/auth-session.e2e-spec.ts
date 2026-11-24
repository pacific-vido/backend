import { INestApplication, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_GLOBAL_PREFIX } from '../src/common/constants.js';
import { configureHttp } from '../src/configure-http.js';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import {
  AUTH_RATE_LIMIT_MESSAGE,
  EMAIL_NOT_VERIFIED_MESSAGE,
  INVALID_CREDENTIALS_MESSAGE,
  LOGGED_OUT_MESSAGE,
} from '../src/modules/auth/auth-session.service.js';
import { ORIGIN_REJECTED_MESSAGE } from '../src/modules/auth/session.constants.js';
import { LOGIN_MAX_ATTEMPTS } from '../src/modules/auth/services/auth-rate-limit.service.js';
import { hashRefreshToken } from '../src/modules/auth/services/refresh-session.service.js';
import { JwtAccessService } from '../src/modules/auth/services/jwt-access.service.js';
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from './support/in-memory-auth-db.js';

const ORIGIN = 'http://localhost:3001';
const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';

describe('auth sessions (e2e)', () => {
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
    await app.close();
  });

  it('logs in a verified user with an access token and an httpOnly refresh cookie', async () => {
    const user = seedUser(database);

    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: '  John@Example.com ', password: PASSWORD })
      .expect(200);

    const refreshToken = expectRefreshCookie(response);
    const payload = jwtPayload(response.body.accessToken as string);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      accessToken: response.body.accessToken,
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
    expect(Object.keys(response.body.user).sort()).toEqual([
      'displayName',
      'email',
      'emailVerified',
      'globalRole',
      'id',
    ]);
    expect(JSON.stringify(response.body)).not.toContain(refreshToken);
    expect(JSON.stringify(response.body)).not.toContain(PASSWORD);
    expect(JSON.stringify(response.body)).not.toContain(PASSWORD_HASH);
    expect(payload.sub).toBe(user.id);
    expect(payload.fam).toBe(database.tokens[0]?.familyId);
    expect(payload.exp - payload.iat).toBe(900);
    expect(payload.email).toBeUndefined();
    expect(payload.globalRole).toBeUndefined();
    expect(database.tokens[0]?.tokenHash).toBe(hashRefreshToken(refreshToken));
    expect(database.tokens[0]?.tokenType).toBe('REFRESH');
    expect(errorLog).not.toHaveBeenCalled();

    const profile = await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${response.body.accessToken as string}`)
      .expect(200);
    expect(profile.body).toEqual({
      id: user.id,
      email: 'john@example.com',
      displayName: 'John Smith',
      globalRole: 'USER',
      emailVerified: true,
      avatar: null,
    });
    expect(JSON.stringify(profile.body)).not.toContain('passwordHash');
  });

  it('returns the same neutral error for a wrong password, an unknown email, and a disabled user', async () => {
    const user = seedUser(database);

    const wrong = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: 'WrongPassword123!' })
      .expect(401);
    const unknown = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'missing@example.com', password: PASSWORD })
      .expect(401);
    user.disabledAt = new Date();
    const disabled = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(401);

    expect(wrong.body).toEqual(unknown.body);
    expect(wrong.body).toEqual(disabled.body);
    expect(wrong.body.message).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(unknown.body)).not.toContain('missing@example.com');
    expect(JSON.stringify(wrong.body)).not.toContain('WrongPassword123!');
    expect(database.tokens).toHaveLength(0);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('rejects an unverified account without a session and keeps a disabled unverified account neutral', async () => {
    const user = seedUser(database, { emailVerifiedAt: null });

    const unverified = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(403);

    expect(unverified.body.message).toBe(EMAIL_NOT_VERIFIED_MESSAGE);
    expect(unverified.headers['set-cookie']).toBeUndefined();
    expect(database.tokens).toHaveLength(0);

    user.disabledAt = new Date();
    const blocked = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(401);
    expect(blocked.body.message).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(database.tokens).toHaveLength(0);
  });

  it('rejects an unknown field and a short password before creating a session', async () => {
    seedUser(database);
    const shortPassword = 'short-pw';

    const extra = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        email: 'john@example.com',
        password: PASSWORD,
        globalRole: 'SUPER_ADMIN',
      })
      .expect(400);
    const short = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password: shortPassword })
      .expect(400);

    expect(JSON.stringify(extra.body)).not.toContain('SUPER_ADMIN');
    expect(JSON.stringify(short.body)).not.toContain(shortPassword);
    expect(database.tokens).toHaveLength(0);
  });

  it('rotates the refresh cookie inside the same family and marks the old row used', async () => {
    seedUser(database);
    const loggedIn = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    const original = expectRefreshCookie(loggedIn);
    const familyId = database.tokens[0]?.familyId;

    const refreshed = await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${original}`)
      .expect(200);
    const replacement = expectRefreshCookie(refreshed);

    expect(replacement).not.toBe(original);
    expect(JSON.stringify(refreshed.body)).not.toContain(replacement);
    expect(database.tokens).toHaveLength(2);
    expect(
      database.tokens.find((token) => token.tokenHash === hashRefreshToken(original))
        ?.usedAt,
    ).toBeInstanceOf(Date);
    const created = database.tokens.find(
      (token) => token.tokenHash === hashRefreshToken(replacement),
    );
    expect(created?.familyId).toBe(familyId);
    expect(created?.usedAt).toBeNull();
    expect(created?.revokedAt).toBeNull();
    expect(jwtPayload(refreshed.body.accessToken as string).fam).toBe(familyId);
  });

  it('keeps the family revoked after a reused refresh returns 401', async () => {
    seedUser(database);
    const loggedIn = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    const original = expectRefreshCookie(loggedIn);
    const refreshed = await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${original}`)
      .expect(200);

    const reused = await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${original}`)
      .expect(401);

    expect(JSON.stringify(reused.body)).not.toContain(original);
    const familyId = database.tokens[0]?.familyId;
    const family = database.tokens.filter((token) => token.familyId === familyId);
    expect(family.every((token) => token.revokedAt !== null)).toBe(true);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${refreshed.body.accessToken as string}`)
      .expect(401);
  });

  it('rejects an expired or revoked refresh without creating a session', async () => {
    seedUser(database);
    const loggedIn = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    const refreshToken = expectRefreshCookie(loggedIn);
    database.tokens[0]!.expiresAt = new Date(Date.now() - 1000);

    await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${refreshToken}`)
      .expect(401);
    expect(database.tokens).toHaveLength(1);
    expect(database.tokens[0]?.usedAt).toBeNull();

    database.tokens[0]!.expiresAt = new Date(Date.now() + 60_000);
    database.tokens[0]!.revokedAt = new Date();
    await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${refreshToken}`)
      .expect(401);
    expect(database.tokens).toHaveLength(1);
  });

  it('revokes the family when two refreshes present the same cookie together', async () => {
    seedUser(database);
    const loggedIn = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    const refreshToken = expectRefreshCookie(loggedIn);

    const [first, second] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/auth/refresh')
        .set('Origin', ORIGIN)
        .set('Cookie', `refresh_token=${refreshToken}`),
      request(app.getHttpServer())
        .post('/api/auth/refresh')
        .set('Origin', ORIGIN)
        .set('Cookie', `refresh_token=${refreshToken}`),
    ]);
    const statuses = [first.status, second.status].sort((left, right) => left - right);
    const succeeded = first.status === 200 ? first : second;

    expect(statuses).toEqual([200, 401]);
    const family = database.tokens.filter(
      (token) => token.familyId === database.tokens[0]?.familyId,
    );
    expect(family.every((token) => token.revokedAt !== null)).toBe(true);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${succeeded.body.accessToken as string}`)
      .expect(401);
  });

  it('logs out the current family, clears the cookie, and leaves another device signed in', async () => {
    seedUser(database);
    const first = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    const second = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    const firstCookie = expectRefreshCookie(first);
    const secondCookie = expectRefreshCookie(second);

    const loggedOut = await request(app.getHttpServer())
      .post('/api/auth/logout')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${firstCookie}`)
      .expect(200);
    const repeated = await request(app.getHttpServer())
      .post('/api/auth/logout')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${firstCookie}`)
      .expect(200);

    expect(loggedOut.body).toEqual({ message: LOGGED_OUT_MESSAGE });
    expect(repeated.body).toEqual({ message: LOGGED_OUT_MESSAGE });
    expect(clearedCookie(loggedOut)).toMatch(/^refresh_token=;/);
    expect(database.tokens).toHaveLength(2);
    expect(
      database.tokens.find(
        (token) => token.tokenHash === hashRefreshToken(firstCookie),
      )?.revokedAt,
    ).toBeInstanceOf(Date);
    expect(
      database.tokens.find(
        (token) => token.tokenHash === hashRefreshToken(secondCookie),
      )?.revokedAt,
    ).toBeNull();
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${first.body.accessToken as string}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${second.body.accessToken as string}`)
      .expect(200);

    const unknown = await request(app.getHttpServer())
      .post('/api/auth/logout')
      .set('Origin', ORIGIN)
      .expect(200);
    expect(unknown.body).toEqual({ message: LOGGED_OUT_MESSAGE });
    expect(database.tokens).toHaveLength(2);
  });

  it('drops access immediately when the user is disabled or the role changes in the database', async () => {
    const user = seedUser(database);
    const loggedIn = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(200);
    const accessToken = loggedIn.body.accessToken as string;
    const refreshToken = expectRefreshCookie(loggedIn);

    user.globalRole = 'MODERATOR';
    const profile = await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(profile.body.globalRole).toBe('MODERATOR');
    expect(profile.body.avatar).toBeNull();

    user.disabledAt = new Date();
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${refreshToken}`)
      .expect(401);
    expect(database.tokens.every((token) => token.revokedAt !== null)).toBe(true);
  });

  it('rejects an expired access token, a tampered signature, and a subject that is not a UUID', async () => {
    const user = seedUser(database);
    const loggedIn = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(200);
    const accessToken = loggedIn.body.accessToken as string;
    // The last base64url character can hold only padding bits, so flip the first
    // character of the signature, which always changes the verified bytes.
    const signature = accessToken.split('.')[2] ?? '';
    const flipped = signature.startsWith('A') ? 'B' : 'A';
    const tampered = `${accessToken.slice(0, -signature.length)}${flipped}${signature.slice(1)}`;
    const expired = await app.get(JwtAccessService).sign(
      user.id,
      database.tokens[0]?.familyId ?? randomUUID(),
      new Date(Date.now() - 16 * 60 * 1000),
    );
    const key = new TextEncoder().encode(process.env.JWT_SECRET);
    const badSubject = await new SignJWT({
      fam: database.tokens[0]?.familyId,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('user-1')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(key);

    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${expired}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${tampered}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${badSubject}`)
      .expect(401);
    await request(app.getHttpServer()).get('/api/auth/me').expect(401);
  });

  it('requires the storefront origin for refresh and logout and does not reflect another origin', async () => {
    seedUser(database);
    const loggedIn = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    const refreshToken = expectRefreshCookie(loggedIn);

    const missing = await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Cookie', `refresh_token=${refreshToken}`)
      .expect(403);
    const foreign = await request(app.getHttpServer())
      .post('/api/auth/logout')
      .set('Origin', 'https://evil.example')
      .set('Cookie', `refresh_token=${refreshToken}`)
      .expect(403);

    expect(missing.body.message).toBe(ORIGIN_REJECTED_MESSAGE);
    expect(foreign.body.message).toBe(ORIGIN_REJECTED_MESSAGE);
    expect(database.tokens[0]?.usedAt).toBeNull();
    expect(database.tokens[0]?.revokedAt).toBeNull();

    const allowed = await request(app.getHttpServer())
      .post('/api/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    expect(allowed.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const blocked = await request(app.getHttpServer())
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(200);
    expect(blocked.headers['access-control-allow-origin']).not.toBe(
      'https://evil.example',
    );
    expect(blocked.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('returns one rate-limit response and ignores a forged forwarding header', async () => {
    seedUser(database);
    const body = { email: 'missing@example.com', password: PASSWORD };

    for (let attempt = 0; attempt < LOGIN_MAX_ATTEMPTS; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/auth/login')
        .set('X-Forwarded-For', `198.51.100.${attempt}`)
        .send(body)
        .expect(401);
    }

    const unknown = await request(app.getHttpServer())
      .post('/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.99')
      .send(body)
      .expect(429);
    const known = await request(app.getHttpServer())
      .post('/api/auth/login')
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ email: 'john@example.com', password: PASSWORD })
      .expect(429);

    expect(unknown.body).toEqual(known.body);
    expect(unknown.body.message).toBe(AUTH_RATE_LIMIT_MESSAGE);
    expect(JSON.stringify(unknown.body)).not.toContain('john@example.com');
    expect(database.tokens).toHaveLength(0);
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

function expectRefreshCookie(response: Response): string {
  const header = setCookieHeaders(response).find((entry) =>
    entry.startsWith('refresh_token='),
  );
  expect(header).toBeDefined();
  const attributes = (header ?? '')
    .split(';')
    .slice(1)
    .map((part) => part.trim().toLowerCase());
  expect(attributes).toContain('httponly');
  expect(attributes).toContain('samesite=lax');
  expect(attributes).toContain('path=/api/auth');
  expect(attributes.some((part) => part === 'secure')).toBe(false);
  expect(header).toMatch(/max-age=2592000/i);
  const token = (header ?? '').split(';')[0]?.slice('refresh_token='.length);
  expect(token && token.length > 40).toBe(true);
  return token ?? '';
}

function clearedCookie(response: Response): string {
  const header = setCookieHeaders(response).find((entry) =>
    entry.startsWith('refresh_token='),
  );
  expect(header).toBeDefined();
  expect(header?.toLowerCase()).toContain('path=/api/auth');
  expect(header?.toLowerCase()).toContain('httponly');
  return header ?? '';
}

function setCookieHeaders(response: Response): string[] {
  const header = response.headers['set-cookie'];
  if (header === undefined) {
    return [];
  }
  return Array.isArray(header) ? header : [header];
}

function jwtPayload(token: string): {
  sub: string;
  fam: string;
  iat: number;
  exp: number;
  email?: string;
  globalRole?: string;
} {
  const part = token.split('.')[1] ?? '';
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as {
    sub: string;
    fam: string;
    iat: number;
    exp: number;
    email?: string;
    globalRole?: string;
  };
}
