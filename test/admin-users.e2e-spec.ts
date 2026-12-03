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
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from './support/in-memory-auth-db.js';

const ORIGIN = 'http://localhost:3001';
const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';
const CREATED = new Date('2026-06-01T00:00:00.000Z');
const UPDATED = new Date('2026-06-02T00:00:00.000Z');

describe('admin users (e2e)', () => {
  let app: INestApplication<App>;
  let database: InMemoryAuthDatabase;

  beforeEach(async () => {
    database = new InMemoryAuthDatabase();
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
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
    vi.restoreAllMocks();
    await app.close();
  });

  it('allows only an active super administrator to use the admin routes', async () => {
    const admin = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const member = seed(database, { email: 'member@example.com' });
    const userToken = await login('member@example.com');
    const moderator = seed(database, {
      email: 'mod@example.com',
      globalRole: 'MODERATOR',
    });
    const moderatorToken = await login(moderator.email);
    const adminToken = await login(admin.email);

    for (const call of adminCalls(app.getHttpServer(), member.id)) {
      await call(undefined).expect(401);
      await call(userToken).expect(403);
      await call(moderatorToken).expect(403);
    }

    const list = await request(app.getHttpServer())
      .get('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.body.pagination.total).toBe(3);
    expect(JSON.stringify(list.body)).not.toContain('passwordHash');
    expect(JSON.stringify(list.body)).not.toContain(PASSWORD_HASH);

    admin.disabledAt = new Date();
    await request(app.getHttpServer())
      .get('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(401);
  });

  it('applies a role change to the existing access token', async () => {
    const admin = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const member = seed(database, { email: 'member@example.com' });
    const memberToken = await login(member.email);
    const adminToken = await login(admin.email);

    await request(app.getHttpServer())
      .get('/api/admin/users')
      .set('Authorization', `Bearer ${memberToken}`)
      .expect(403);

    const promoted = await request(app.getHttpServer())
      .patch(`/api/admin/users/${member.id}/role`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ globalRole: 'SUPER_ADMIN' })
      .expect(200);
    expect(promoted.headers['cache-control']).toBe('no-store');
    expect(promoted.body.globalRole).toBe('SUPER_ADMIN');
    expect(Object.keys(promoted.body).sort()).toEqual([
      'createdAt',
      'disabledAt',
      'displayName',
      'email',
      'emailVerified',
      'globalRole',
      'id',
      'updatedAt',
    ]);

    const asAdmin = await request(app.getHttpServer())
      .get('/api/admin/users')
      .set('Authorization', `Bearer ${memberToken}`)
      .expect(200);
    expect(asAdmin.body.pagination.total).toBeGreaterThan(0);

    const profile = await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${memberToken}`)
      .expect(200);
    expect(profile.body.globalRole).toBe('SUPER_ADMIN');

    await request(app.getHttpServer())
      .patch(`/api/admin/users/${member.id}/role`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ globalRole: 'USER' })
      .expect(200);

    await request(app.getHttpServer())
      .get('/api/admin/users')
      .set('Authorization', `Bearer ${memberToken}`)
      .expect(403);
    const restored = await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${memberToken}`)
      .expect(200);
    expect(restored.body.globalRole).toBe('USER');
    expect(restored.body.email).toBe(member.email);
  });

  it('revokes every device and does not restore those sessions after enable', async () => {
    const admin = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const member = seed(database, {
      email: 'member@example.com',
      displayName: 'Member Name',
      globalRole: 'MODERATOR',
    });
    const first = await loginWithRefresh(member.email);
    const second = await loginWithRefresh(member.email);
    const adminToken = await login(admin.email);
    expect(
      new Set(
        database.tokens
          .filter((token) => token.userId === member.id)
          .map((token) => token.familyId),
      ).size,
    ).toBe(2);

    const disabled = await request(app.getHttpServer())
      .patch(`/api/admin/users/${member.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ disabled: true })
      .expect(200);
    expect(disabled.body.globalRole).toBe('MODERATOR');
    expect(disabled.body.displayName).toBe('Member Name');
    expect(disabled.body.disabledAt).not.toBeNull();

    await expectRejectedSession(first);
    await expectRejectedSession(second);
    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: member.email, password: PASSWORD })
      .expect(401);

    const enabled = await request(app.getHttpServer())
      .patch(`/api/admin/users/${member.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ disabled: false })
      .expect(200);
    expect(enabled.body.disabledAt).toBeNull();
    expect(enabled.body.globalRole).toBe('MODERATOR');
    expect(enabled.body.email).toBe(member.email);

    await expectRejectedSession(first);
    await expectRejectedSession(second);
    const fresh = await loginWithRefresh(member.email);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${fresh.accessToken}`)
      .expect(200);
  });

  it('protects the last active super administrator', async () => {
    const only = seed(database, {
      email: 'only@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const token = await login(only.email);

    const demote = await request(app.getHttpServer())
      .patch(`/api/admin/users/${only.id}/role`)
      .set('Authorization', `Bearer ${token}`)
      .send({ globalRole: 'USER' })
      .expect(409);
    const disable = await request(app.getHttpServer())
      .patch(`/api/admin/users/${only.id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ disabled: true })
      .expect(409);
    expect(demote.body).toMatchObject({
      statusCode: 409,
      code: 'LAST_ACTIVE_SUPER_ADMIN',
    });
    expect(disable.body.code).toBe('LAST_ACTIVE_SUPER_ADMIN');
    expect(only.globalRole).toBe('SUPER_ADMIN');
    expect(only.disabledAt).toBeNull();

    const second = seed(database, {
      email: 'second@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    await request(app.getHttpServer())
      .patch(`/api/admin/users/${second.id}/role`)
      .set('Authorization', `Bearer ${token}`)
      .send({ globalRole: 'USER' })
      .expect(200);
    const storedSecond = database.users.find((user) => user.id === second.id);
    expect(storedSecond?.globalRole).toBe('USER');
    if (!storedSecond) {
      throw new Error('second administrator missing');
    }
    storedSecond.globalRole = 'SUPER_ADMIN';
    storedSecond.disabledAt = new Date();
    await request(app.getHttpServer())
      .patch(`/api/admin/users/${only.id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ disabled: true })
      .expect(409);

    storedSecond.disabledAt = null;
    storedSecond.emailVerifiedAt = null;
    await request(app.getHttpServer())
      .patch(`/api/admin/users/${only.id}/role`)
      .set('Authorization', `Bearer ${token}`)
      .send({ globalRole: 'MODERATOR' })
      .expect(409);
    expect(only.globalRole).toBe('SUPER_ADMIN');
    expect(only.disabledAt).toBeNull();
  });

  it('rejects role escalation through public routes and extra JSON fields', async () => {
    const admin = seed(database, {
      email: 'admin@example.com',
      globalRole: 'SUPER_ADMIN',
    });
    const member = seed(database, { email: 'member@example.com' });
    const adminToken = await login(admin.email);
    const memberToken = await login(member.email);

    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        email: 'new@example.com',
        password: PASSWORD,
        displayName: 'New User',
        globalRole: 'SUPER_ADMIN',
      })
      .expect(400);
    expect(
      database.users.some((user) => user.email === 'new@example.com'),
    ).toBe(false);

    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        email: member.email,
        password: PASSWORD,
        globalRole: 'SUPER_ADMIN',
      })
      .expect(400);

    await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${memberToken}`)
      .send({
        displayName: 'Member Name',
        globalRole: 'SUPER_ADMIN',
        actorId: admin.id,
      })
      .expect(400);
    await request(app.getHttpServer())
      .patch('/api/users/me?role=SUPER_ADMIN&globalRole=SUPER_ADMIN')
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ displayName: 'Member Name' })
      .expect(200);
    expect(
      database.users.find((user) => user.id === member.id)?.globalRole,
    ).toBe('USER');

    await request(app.getHttpServer())
      .patch(`/api/admin/users/${member.id}/role?role=SUPER_ADMIN`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ globalRole: 'OWNER', actorId: member.id })
      .expect(400);
    await request(app.getHttpServer())
      .patch(`/api/admin/users/${member.id}/role`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ globalRole: 'MODERATOR', actorId: admin.id })
      .expect(400);
    expect(
      database.users.find((user) => user.id === member.id)?.globalRole,
    ).toBe('USER');

    await request(app.getHttpServer())
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${memberToken}`)
      .send({
        currentPassword: PASSWORD,
        newPassword: 'DifferentPassword123!',
        globalRole: 'SUPER_ADMIN',
      })
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/admin/users/not-a-uuid')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
    const missing = await request(app.getHttpServer())
      .get(`/api/admin/users/${randomUUID()}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(404);
    expect(missing.body.message).toBe('User was not found');
    expect(JSON.stringify(missing.body)).not.toContain('passwordHash');

    const pending = seed(database, {
      email: 'pending@example.com',
      emailVerifiedAt: null,
    });
    const promoted = await request(app.getHttpServer())
      .patch(`/api/admin/users/${member.id}/role`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ globalRole: 'MODERATOR' })
      .expect(200);
    const unverified = await request(app.getHttpServer())
      .patch(`/api/admin/users/${pending.id}/role`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ globalRole: 'SUPER_ADMIN' })
      .expect(409);
    expect(promoted.body.globalRole).toBe('MODERATOR');
    expect(unverified.body.code).toBe('SUPER_ADMIN_TARGET_NOT_ELIGIBLE');
    expect(
      database.users.find((user) => user.id === pending.id)?.globalRole,
    ).toBe('USER');
  });

  async function login(email: string): Promise<string> {
    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return response.body.accessToken as string;
  }

  async function loginWithRefresh(
    email: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return {
      accessToken: response.body.accessToken as string,
      refreshToken: expectRefreshCookie(response),
    };
  }

  async function expectRejectedSession(session: {
    accessToken: string;
    refreshToken: string;
  }): Promise<void> {
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `refresh_token=${session.refreshToken}`)
      .expect(401);
  }
});

function adminCalls(
  server: App,
  userId: string,
): Array<(accessToken: string | undefined) => request.Test> {
  return [
    (accessToken) =>
      authorized(request(server).get('/api/admin/users'), accessToken),
    (accessToken) =>
      authorized(
        request(server).get(`/api/admin/users/${userId}`),
        accessToken,
      ),
    (accessToken) =>
      authorized(
        request(server)
          .patch(`/api/admin/users/${userId}/role`)
          .send({ globalRole: 'MODERATOR' }),
        accessToken,
      ),
    (accessToken) =>
      authorized(
        request(server)
          .patch(`/api/admin/users/${userId}/status`)
          .send({ disabled: false }),
        accessToken,
      ),
  ];

  function authorized(
    req: request.Test,
    accessToken: string | undefined,
  ): request.Test {
    if (accessToken === undefined) {
      return req;
    }
    return req.set('Authorization', `Bearer ${accessToken}`);
  }
}

function seed(
  database: InMemoryAuthDatabase,
  overrides: Partial<StoredUser> = {},
): StoredUser {
  const user: StoredUser = {
    id: randomUUID(),
    email: 'john@example.com',
    displayName: 'John Smith',
    passwordHash: PASSWORD_HASH,
    globalRole: 'USER',
    emailVerifiedAt: new Date('2026-05-01T00:00:00.000Z'),
    disabledAt: null,
    createdAt: CREATED,
    updatedAt: UPDATED,
    ...overrides,
  };
  database.users.push(user);
  return user;
}

function expectRefreshCookie(response: Response): string {
  const headerValue = response.headers['set-cookie'];
  const headers = Array.isArray(headerValue)
    ? headerValue
    : headerValue === undefined
      ? []
      : [headerValue];
  const header = headers.find((entry) => entry.startsWith('refresh_token='));
  expect(header).toBeDefined();
  return (header ?? '').split(';')[0]?.slice('refresh_token='.length) ?? '';
}
