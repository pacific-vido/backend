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
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from './support/in-memory-auth-db.js';

const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';
const FRONTEND_ORIGIN = 'http://localhost:3001';
const ROOM_KEYS = [
  'createdAt',
  'description',
  'id',
  'myRole',
  'ownerId',
  'title',
  'updatedAt',
];

interface RoomBody {
  id: string;
  title: string;
  description: string;
  ownerId: string;
  myRole: string;
  createdAt: string;
  updatedAt: string;
}

describe('rooms (e2e)', () => {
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

  it('rejects an anonymous caller on every room route', async () => {
    const id = randomUUID();
    await request(app.getHttpServer()).post('/api/rooms').send(roomBody()).expect(401);
    await request(app.getHttpServer()).get('/api/rooms').expect(401);
    await request(app.getHttpServer()).get(`/api/rooms/${id}`).expect(401);
    await request(app.getHttpServer())
      .patch(`/api/rooms/${id}`)
      .send({ title: 'Updated' })
      .expect(401);
    await request(app.getHttpServer()).delete(`/api/rooms/${id}`).expect(401);
    expect(database.rooms).toEqual([]);
  });

  it('lets every global role create a room it owns and rejects a client owner id', async () => {
    const user = seedUser(database, 'a@example.com');
    const moderator = seedUser(database, 'd@example.com', {
      globalRole: 'MODERATOR',
    });
    const admin = seedUser(database, 'e@example.com', {
      globalRole: 'SUPER_ADMIN',
    });
    const userToken = await login(app, user.email);
    const moderatorToken = await login(app, moderator.email);
    const adminToken = await login(app, admin.email);

    const created = await createRoom(app, userToken, {
      title: '  Personal training  ',
    });
    const moderatorRoom = await createRoom(app, moderatorToken, {
      title: 'Moderator room',
      description: 'Notes',
    });
    const adminRoom = await createRoom(app, adminToken, {
      title: 'Admin room',
    });

    expect(created.body).toMatchObject({
      title: 'Personal training',
      description: '',
      ownerId: user.id,
      myRole: 'OWNER',
    });
    expect(created.headers['cache-control']).toBe('no-store');
    expect(Object.keys(created.body).sort()).toEqual(ROOM_KEYS);
    expect(moderatorRoom.body).toMatchObject({
      ownerId: moderator.id,
      myRole: 'OWNER',
    });
    expect(adminRoom.body).toMatchObject({
      ownerId: admin.id,
      myRole: 'OWNER',
    });
    expect(database.roomMembers).toEqual([]);
    expect(JSON.stringify(created.body)).not.toContain(PASSWORD_HASH);
    expect(JSON.stringify(created.body)).not.toContain(user.email);

    const injectedOwner = randomUUID();
    await request(app.getHttpServer())
      .post('/api/rooms')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ title: 'Injected', ownerId: injectedOwner, role: 'OWNER' })
      .expect(400);
    expect(database.rooms.some((room) => room.ownerId === injectedOwner)).toBe(
      false,
    );
  });

  it('hides rooms from other users, moderators, and super administrators', async () => {
    const userA = seedUser(database, 'a@example.com');
    const userB = seedUser(database, 'b@example.com');
    const moderator = seedUser(database, 'd@example.com', {
      globalRole: 'MODERATOR',
    });
    const admin = seedUser(database, 'e@example.com', {
      globalRole: 'SUPER_ADMIN',
    });
    const tokenA = await login(app, userA.email);
    const tokenB = await login(app, userB.email);
    const tokenModerator = await login(app, moderator.email);
    const tokenAdmin = await login(app, admin.email);
    const roomA = (await createRoom(app, tokenA, { title: 'Room A' })).body;
    const roomB = (await createRoom(app, tokenB, { title: 'Room B' })).body;

    const listA = await request(app.getHttpServer())
      .get('/api/rooms')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const listB = await request(app.getHttpServer())
      .get('/api/rooms')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    const listAdmin = await request(app.getHttpServer())
      .get('/api/rooms')
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .expect(200);
    const listModerator = await request(app.getHttpServer())
      .get('/api/rooms?scope=all')
      .set('Authorization', `Bearer ${tokenModerator}`)
      .expect(200);

    expect(listA.body.items.map((item: RoomBody) => item.id)).toEqual([roomA.id]);
    expect(listB.body.items.map((item: RoomBody) => item.id)).toEqual([roomB.id]);
    expect(listAdmin.body.items).toEqual([]);
    expect(listModerator.body.items).toEqual([]);
    expect(listAdmin.body.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 0,
    });

    const missing = await request(app.getHttpServer())
      .get(`/api/rooms/${randomUUID()}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);
    const hidden = await request(app.getHttpServer())
      .get(`/api/rooms/${roomB.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);
    const hiddenFromAdmin = await request(app.getHttpServer())
      .get(`/api/rooms/${roomA.id}`)
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .expect(404);
    expect(missing.body).toEqual(hidden.body);
    expect(hidden.body).toEqual(hiddenFromAdmin.body);
    expect(hidden.body.message).toBe('Room not found.');
    expect(JSON.stringify(hidden.body)).not.toContain(roomB.title);

    await request(app.getHttpServer())
      .get('/api/rooms/not-a-uuid')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(400);
  });

  it('lets members read a room and lets only the owner change or delete it', async () => {
    const userA = seedUser(database, 'a@example.com');
    const userB = seedUser(database, 'b@example.com');
    const userC = seedUser(database, 'c@example.com');
    const tokenA = await login(app, userA.email);
    const tokenB = await login(app, userB.email);
    const tokenC = await login(app, userC.email);
    const room = (await createRoom(app, tokenA, { title: 'Room A' })).body;
    addMember(database, room.id, userB.id, 'EDITOR');
    addMember(database, room.id, userC.id, 'VIEWER');

    const asEditor = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    const asViewer = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenC}`)
      .expect(200);
    expect(asEditor.body.myRole).toBe('EDITOR');
    expect(asViewer.body.myRole).toBe('VIEWER');
    expect(asEditor.headers['cache-control']).toBe('no-store');

    await request(app.getHttpServer())
      .patch(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ title: 'Editor change' })
      .expect(403);
    await request(app.getHttpServer())
      .delete(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenC}`)
      .expect(403);
    expect(database.rooms.find((entry) => entry.id === room.id)?.title).toBe(
      'Room A',
    );

    const updated = await request(app.getHttpServer())
      .patch(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ title: 'Updated room title', description: 'Updated description' })
      .expect(200);
    expect(updated.body).toMatchObject({
      title: 'Updated room title',
      description: 'Updated description',
      myRole: 'OWNER',
    });

    await request(app.getHttpServer())
      .patch(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({})
      .expect(400);

    const removed = await request(app.getHttpServer())
      .delete(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(204);
    expect(removed.headers['cache-control']).toBe('no-store');
    expect(removed.text).toBe('');
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);
    await request(app.getHttpServer())
      .delete(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);
    expect(database.roomMembers.some((member) => member.roomId === room.id)).toBe(
      false,
    );
  });

  it('drops access on the same token after the membership row is removed', async () => {
    const userA = seedUser(database, 'a@example.com');
    const userB = seedUser(database, 'b@example.com');
    const tokenA = await login(app, userA.email);
    const tokenB = await login(app, userB.email);
    const room = (await createRoom(app, tokenA, { title: 'Room A' })).body;
    addMember(database, room.id, userB.id, 'EDITOR');

    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    database.roomMembers.splice(0, database.roomMembers.length);
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
  });

  it('does not let a super administrator bypass membership', async () => {
    const userA = seedUser(database, 'a@example.com');
    const userB = seedUser(database, 'b@example.com');
    const admin = seedUser(database, 'e@example.com', {
      globalRole: 'SUPER_ADMIN',
    });
    const tokenA = await login(app, userA.email);
    const tokenB = await login(app, userB.email);
    const tokenAdmin = await login(app, admin.email);
    const room = (await createRoom(app, tokenA, { title: 'Room A' })).body;

    await request(app.getHttpServer())
      .patch(`/api/admin/users/${userB.id}/role`)
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .send({ globalRole: 'SUPER_ADMIN' })
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);

    addMember(database, room.id, userB.id, 'VIEWER');
    const visible = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(visible.body.myRole).toBe('VIEWER');
    await request(app.getHttpServer())
      .patch(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ title: 'Taken over' })
      .expect(403);
    await request(app.getHttpServer())
      .delete(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);
    expect(database.rooms.find((entry) => entry.id === room.id)?.title).toBe(
      'Room A',
    );
  });

  it('keeps rooms when the owner is blocked and restores ownership after a new login', async () => {
    const userA = seedUser(database, 'a@example.com');
    const userB = seedUser(database, 'b@example.com');
    const admin = seedUser(database, 'e@example.com', {
      globalRole: 'SUPER_ADMIN',
    });
    const tokenA = await login(app, userA.email);
    const tokenB = await login(app, userB.email);
    const tokenAdmin = await login(app, admin.email);
    const room = (await createRoom(app, tokenA, { title: 'Room A' })).body;
    addMember(database, room.id, userB.id, 'EDITOR');

    await request(app.getHttpServer())
      .patch(`/api/admin/users/${userA.id}/status`)
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .send({ disabled: true })
      .expect(200);

    await request(app.getHttpServer())
      .get('/api/rooms')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(401);
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(401);
    expect(database.rooms.map((entry) => entry.id)).toContain(room.id);

    const stillShared = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(stillShared.body.myRole).toBe('EDITOR');

    await request(app.getHttpServer())
      .patch(`/api/admin/users/${userA.id}/status`)
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .send({ disabled: false })
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(401);

    const renewed = await login(app, userA.email);
    const restored = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${renewed}`)
      .expect(200);
    expect(restored.body.myRole).toBe('OWNER');
    expect(restored.body.ownerId).toBe(userA.id);
  });

  it('filters by scope and a literal search, then paginates', async () => {
    const userA = seedUser(database, 'a@example.com');
    const userB = seedUser(database, 'b@example.com');
    const tokenA = await login(app, userA.email);
    const tokenB = await login(app, userB.email);
    const percent = (
      await createRoom(app, tokenA, { title: '100% ready' })
    ).body;
    const plain = (await createRoom(app, tokenA, { title: 'Plain room' })).body;
    const third = (await createRoom(app, tokenA, { title: 'Third room' })).body;
    const shared = (await createRoom(app, tokenB, { title: 'Shared drill' })).body;
    addMember(database, shared.id, userA.id, 'VIEWER');

    const owned = await request(app.getHttpServer())
      .get('/api/rooms?scope=owned')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const sharedOnly = await request(app.getHttpServer())
      .get('/api/rooms?scope=shared')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const search = await request(app.getHttpServer())
      .get('/api/rooms')
      .query({ search: '%' })
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const page = await request(app.getHttpServer())
      .get('/api/rooms')
      .query({ scope: 'owned', page: 2, limit: 2 })
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    expect(owned.body.items).toHaveLength(3);
    expect(owned.body.items.map((item: RoomBody) => item.id)).toEqual(
      expect.arrayContaining([percent.id, plain.id, third.id]),
    );
    expect(owned.body.items.map((item: RoomBody) => item.id)).not.toContain(
      shared.id,
    );
    expect(sharedOnly.body.items).toEqual([
      expect.objectContaining({ id: shared.id, myRole: 'VIEWER' }),
    ]);
    expect(search.body.items).toEqual([
      expect.objectContaining({ id: percent.id, title: '100% ready' }),
    ]);
    expect(page.body.pagination).toEqual({
      page: 2,
      limit: 2,
      total: 3,
      totalPages: 2,
    });
    expect(page.body.items).toHaveLength(1);
    expect(page.headers['cache-control']).toBe('no-store');

    await request(app.getHttpServer())
      .get('/api/rooms')
      .query({ scope: 'public' })
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(400);
  });

  it('allows a DELETE preflight from the storefront and not from another origin', async () => {
    const allowed = await request(app.getHttpServer())
      .options('/api/rooms')
      .set('Origin', FRONTEND_ORIGIN)
      .set('Access-Control-Request-Method', 'DELETE')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    const denied = await request(app.getHttpServer())
      .options('/api/rooms')
      .set('Origin', 'http://evil.example')
      .set('Access-Control-Request-Method', 'DELETE');

    expect(allowed.headers['access-control-allow-origin']).toBe(FRONTEND_ORIGIN);
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    expect(String(allowed.headers['access-control-allow-methods'])).toMatch(
      /DELETE/,
    );
    expect(allowed.headers['access-control-allow-origin']).not.toBe('*');
    expect(denied.headers['access-control-allow-origin']).not.toBe(
      'http://evil.example',
    );
    expect(denied.headers['access-control-allow-origin']).not.toBe('*');
  });
});

function roomBody(): { title: string; description: string } {
  return { title: 'Personal training', description: 'Notes' };
}

function seedUser(
  database: InMemoryAuthDatabase,
  email: string,
  overrides: Partial<StoredUser> = {},
): StoredUser {
  const user: StoredUser = {
    id: randomUUID(),
    email,
    displayName: 'Room Actor',
    passwordHash: PASSWORD_HASH,
    globalRole: 'USER',
    emailVerifiedAt: new Date('2026-06-01T00:00:00.000Z'),
    disabledAt: null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    ...overrides,
  };
  database.users.push(user);
  return user;
}

function addMember(
  database: InMemoryAuthDatabase,
  roomId: string,
  userId: string,
  role: 'EDITOR' | 'VIEWER',
): void {
  database.roomMembers.push({
    id: randomUUID(),
    roomId,
    userId,
    role,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
  });
}

async function login(app: INestApplication<App>, email: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post('/api/auth/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  return response.body.accessToken as string;
}

async function createRoom(
  app: INestApplication<App>,
  accessToken: string,
  body: { title: string; description?: string },
): Promise<{ body: RoomBody; headers: Record<string, string> }> {
  const response = await request(app.getHttpServer())
    .post('/api/rooms')
    .set('Authorization', `Bearer ${accessToken}`)
    .send(body)
    .expect(201);
  return {
    body: response.body as RoomBody,
    headers: response.headers as Record<string, string>,
  };
}
