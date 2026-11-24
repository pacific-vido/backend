import { INestApplication, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_GLOBAL_PREFIX } from '../src/common/constants.js';
import { configureHttp } from '../src/configure-http.js';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { JwtAccessService } from '../src/modules/auth/services/jwt-access.service.js';
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from './support/in-memory-auth-db.js';

const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';

describe('user profile (e2e)', () => {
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

  it('renames the signed-in user, trims the name, and leaves the session usable', async () => {
    const user = seedUser(database);
    const other = seedUser(database, {
      email: 'other@example.com',
      displayName: 'Other Person',
    });
    const accessToken = await login(app, user.email);

    const updated = await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ displayName: '  Ada Lovelace  ' })
      .expect(200);

    expect(updated.headers['cache-control']).toBe('no-store');
    expect(updated.body).toEqual({
      id: user.id,
      email: 'john@example.com',
      displayName: 'Ada Lovelace',
      globalRole: 'USER',
      emailVerified: true,
      avatar: null,
    });
    expect(Object.keys(updated.body).sort()).toEqual([
      'avatar',
      'displayName',
      'email',
      'emailVerified',
      'globalRole',
      'id',
    ]);
    expect(JSON.stringify(updated.body)).not.toContain(PASSWORD_HASH);
    expect(JSON.stringify(updated.body)).not.toContain('passwordHash');
    expect(JSON.stringify(updated.body)).not.toContain('disabledAt');
    expect(JSON.stringify(updated.body)).not.toContain('avatarBucket');
    expect(database.users.find((entry) => entry.id === user.id)).toMatchObject({
      displayName: 'Ada Lovelace',
      passwordHash: PASSWORD_HASH,
      globalRole: 'USER',
      email: 'john@example.com',
    });
    expect(
      database.users.find((entry) => entry.id === user.id)?.updatedAt,
    ).toBeInstanceOf(Date);
    expect(database.users.find((entry) => entry.id === other.id)?.displayName).toBe(
      'Other Person',
    );
    expect(database.tokens.every((token) => token.revokedAt === null)).toBe(true);

    const profile = await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(profile.body.displayName).toBe('Ada Lovelace');
    expect(profile.body.avatar).toBeNull();
  });

  it('accepts 60 characters and rejects an empty, blank, or longer name', async () => {
    const user = seedUser(database);
    const accessToken = await login(app, user.email);
    const longest = 'A'.repeat(60);

    const accepted = await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ displayName: `  ${longest}  ` })
      .expect(200);
    expect(accepted.body.displayName).toBe(longest);

    const empty = await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ displayName: '' })
      .expect(400);
    const blank = await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ displayName: '   ' })
      .expect(400);
    const tooLong = 'B'.repeat(61);
    const oversized = await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ displayName: tooLong })
      .expect(400);

    expect(JSON.stringify(empty.body)).not.toContain(PASSWORD);
    expect(JSON.stringify(blank.body)).not.toContain(PASSWORD_HASH);
    expect(JSON.stringify(oversized.body)).not.toContain(tooLong);
    expect(database.users.find((entry) => entry.id === user.id)?.displayName).toBe(
      longest,
    );
  });

  it('rejects a missing, expired, revoked, or disabled session', async () => {
    const user = seedUser(database);
    const accessToken = await login(app, user.email);
    const expired = await app.get(JwtAccessService).sign(
      user.id,
      database.tokens[0]?.familyId ?? randomUUID(),
      new Date(Date.now() - 16 * 60 * 1000),
    );

    await request(app.getHttpServer())
      .patch('/api/users/me')
      .send({ displayName: 'Missing Token' })
      .expect(401);
    await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${expired}`)
      .send({ displayName: 'Expired Token' })
      .expect(401);

    database.tokens[0]!.revokedAt = new Date();
    await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ displayName: 'Revoked Session' })
      .expect(401);

    database.tokens[0]!.revokedAt = null;
    user.disabledAt = new Date();
    await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ displayName: 'Disabled User' })
      .expect(401);

    expect(user.displayName).toBe('John Smith');
    expect(user.passwordHash).toBe(PASSWORD_HASH);
  });

  it('rejects internal fields and a client-supplied user id', async () => {
    const user = seedUser(database);
    const other = seedUser(database, {
      email: 'other@example.com',
      displayName: 'Other Person',
    });
    const accessToken = await login(app, user.email);
    const injected = 'injected-hash';

    const extra = await request(app.getHttpServer())
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        displayName: 'Ada Lovelace',
        userId: other.id,
        globalRole: 'SUPER_ADMIN',
        disabledAt: null,
        emailVerifiedAt: '2026-01-01T00:00:00.000Z',
        passwordHash: injected,
        email: 'taken@example.com',
        avatarBucket: 'secret-bucket',
        avatarStorageKey: 'avatars/secret',
        avatarMimeType: 'image/png',
        avatarByteSize: 4,
      })
      .expect(400);

    await request(app.getHttpServer())
      .patch(`/api/users/${other.id}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ displayName: 'Stolen Name' })
      .expect(404);

    expect(JSON.stringify(extra.body)).not.toContain(injected);
    expect(JSON.stringify(extra.body)).not.toContain('SUPER_ADMIN');
    expect(JSON.stringify(extra.body)).not.toContain('secret-bucket');
    expect(JSON.stringify(extra.body)).not.toContain('avatars/secret');
    expect(user.displayName).toBe('John Smith');
    expect(user.globalRole).toBe('USER');
    expect(user.passwordHash).toBe(PASSWORD_HASH);
    expect(user.email).toBe('john@example.com');
    expect(other.displayName).toBe('Other Person');
    expect(other.globalRole).toBe('USER');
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

async function login(app: INestApplication<App>, email: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post('/api/auth/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  return response.body.accessToken as string;
}
