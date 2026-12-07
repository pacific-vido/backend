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
import { EmailService } from '../src/modules/email/email.service.js';
import {
  InMemoryAuthDatabase,
  type StoredUser,
} from './support/in-memory-auth-db.js';

const PASSWORD = 'StrongPassword123!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDmPUB1vbRkwYx2WPjZvnQ$t3D1j35PYfWK3uD2QIlDQLPv34Ahr4DT0OrMx+Di3Xs';

interface SentInvitation {
  to: string;
  rawToken: string;
}

describe('room members and invitations (e2e)', () => {
  let app: INestApplication<App>;
  let database: InMemoryAuthDatabase;
  let sent: SentInvitation[];
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    database = new InMemoryAuthDatabase();
    sent = [];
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
    const email = app.get(EmailService);
    vi.spyOn(email, 'sendRoomInvitation').mockImplementation(async (input) => {
      sent.push({ to: input.to, rawToken: input.rawToken });
      await EmailService.prototype.sendRoomInvitation.call(email, input);
    });
  });

  afterEach(async () => {
    errorLog.mockRestore();
    if (app !== undefined) {
      await app.close();
    }
  });

  it('rejects anonymous callers on member and invitation routes', async () => {
    const roomId = randomUUID();
    const userId = randomUUID();
    const invitationId = randomUUID();
    await request(app.getHttpServer())
      .get(`/api/rooms/${roomId}/members`)
      .expect(401);
    await request(app.getHttpServer())
      .patch(`/api/rooms/${roomId}/members/${userId}`)
      .send({ role: 'VIEWER' })
      .expect(401);
    await request(app.getHttpServer())
      .delete(`/api/rooms/${roomId}/members/${userId}`)
      .expect(401);
    await request(app.getHttpServer())
      .post(`/api/rooms/${roomId}/leave`)
      .expect(401);
    await request(app.getHttpServer())
      .get(`/api/rooms/${roomId}/invitations`)
      .expect(401);
    await request(app.getHttpServer())
      .post(`/api/rooms/${roomId}/invitations`)
      .send({ email: 'b@example.com', role: 'EDITOR' })
      .expect(401);
    await request(app.getHttpServer())
      .delete(`/api/rooms/${roomId}/invitations/${invitationId}`)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .send({ token: 'a'.repeat(43) })
      .expect(401);
    expect(database.roomInvitations).toEqual([]);
    expect(database.roomMembers).toEqual([]);
  });

  it('runs the owner invitation, role change, and removal flow', async () => {
    const owner = seedUser(database, 'a@example.com', 'Owner Ada');
    const editor = seedUser(database, 'b@example.com', 'Editor Bo');
    const tokenA = await login(app, owner.email);
    const tokenB = await login(app, editor.email);
    const room = await createRoom(app, tokenA, 'Training room');

    const created = await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: '  B@Example.com ', role: 'EDITOR' })
      .expect(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.body).toMatchObject({
      email: 'b@example.com',
      grantedRole: 'EDITOR',
      status: 'PENDING',
    });
    expect(created.body).not.toHaveProperty('token');
    expect(created.body).not.toHaveProperty('tokenHash');
    expect(sent).toEqual([
      expect.objectContaining({ to: 'b@example.com' }),
    ]);
    const rawToken = sent[0]?.rawToken ?? '';
    expect(JSON.stringify(created.body)).not.toContain(rawToken);
    expect(loggedText()).not.toContain(rawToken);

    const invitationList = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(invitationList.body.items).toEqual([created.body]);
    expect(JSON.stringify(invitationList.body)).not.toContain(rawToken);

    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);

    const accepted = await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ token: rawToken })
      .expect(200);
    expect(accepted.body).toMatchObject({
      id: room.id,
      myRole: 'EDITOR',
      ownerId: owner.id,
    });
    expect(accepted.headers['cache-control']).toBe('no-store');

    const shared = await request(app.getHttpServer())
      .get('/api/rooms?scope=shared')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    const ownedByGuest = await request(app.getHttpServer())
      .get('/api/rooms?scope=owned')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    const allForOwner = await request(app.getHttpServer())
      .get('/api/rooms?scope=all')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const ownedByOwner = await request(app.getHttpServer())
      .get('/api/rooms?scope=owned')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(shared.body.items.map((item: { id: string }) => item.id)).toEqual([
      room.id,
    ]);
    expect(ownedByGuest.body.items).toEqual([]);
    expect(allForOwner.body.items.map((item: { id: string }) => item.id)).toEqual([
      room.id,
    ]);
    expect(ownedByOwner.body.items.map((item: { id: string; myRole: string }) => [
      item.id,
      item.myRole,
    ])).toEqual([[room.id, 'OWNER']]);

    const opened = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(opened.body.myRole).toBe('EDITOR');
    await request(app.getHttpServer())
      .patch(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ title: 'Taken over' })
      .expect(403);
    await request(app.getHttpServer())
      .delete(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);
    expect(database.rooms[0]?.title).toBe('Training room');

    const members = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}/members`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(members.headers['cache-control']).toBe('no-store');
    expect(members.body.items.map((item: { userId: string; role: string }) => [
      item.userId,
      item.role,
    ])).toEqual([
      [owner.id, 'OWNER'],
      [editor.id, 'EDITOR'],
    ]);
    expect(JSON.stringify(members.body)).not.toContain('@');

    const demoted = await request(app.getHttpServer())
      .patch(`/api/rooms/${room.id}/members/${editor.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ role: 'VIEWER' })
      .expect(200);
    expect(demoted.body).toMatchObject({ userId: editor.id, role: 'VIEWER' });
    await request(app.getHttpServer())
      .patch(`/api/rooms/${room.id}/members/${editor.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ role: 'EDITOR' })
      .expect(403);
    const asViewer = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(asViewer.body.myRole).toBe('VIEWER');

    await request(app.getHttpServer())
      .delete(`/api/rooms/${room.id}/members/${editor.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(204);
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);
    const sharedAfter = await request(app.getHttpServer())
      .get('/api/rooms?scope=shared')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(sharedAfter.body.items).toEqual([]);
    const membersAfter = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}/members`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(membersAfter.body.items.map((item: { userId: string }) => item.userId)).toEqual([
      owner.id,
    ]);
    await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ token: rawToken })
      .expect(400);
  });

  it('invites an unregistered address and rejects a different account', async () => {
    const owner = seedUser(database, 'a@example.com', 'Owner Ada');
    const other = seedUser(database, 'c@example.com', 'Other Cy');
    const tokenA = await login(app, owner.email);
    const tokenC = await login(app, other.email);
    const room = await createRoom(app, tokenA, 'Training room');

    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: 'future@example.com', role: 'VIEWER' })
      .expect(201);
    expect(database.users.some((user) => user.email === 'future@example.com')).toBe(
      false,
    );
    expect(database.roomMembers).toEqual([]);

    await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ token: sent[0]?.rawToken })
      .expect(400);
    expect(database.roomMembers).toEqual([]);
    expect(database.roomInvitations[0]?.status).toBe('PENDING');

    const future = seedUser(database, 'future@example.com', 'Future Guest');
    const tokenFuture = await login(app, future.email);
    const accepted = await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .set('Authorization', `Bearer ${tokenFuture}`)
      .send({ token: sent[0]?.rawToken })
      .expect(200);
    expect(accepted.body.myRole).toBe('VIEWER');
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenC}`)
      .expect(404);
  });

  it('rejects revoked and expired invitations', async () => {
    const owner = seedUser(database, 'a@example.com', 'Owner Ada');
    const guest = seedUser(database, 'b@example.com', 'Guest Bo');
    const tokenA = await login(app, owner.email);
    const tokenB = await login(app, guest.email);
    const room = await createRoom(app, tokenA, 'Training room');
    const revoked = await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: guest.email, role: 'EDITOR' })
      .expect(201);
    await request(app.getHttpServer())
      .delete(`/api/rooms/${room.id}/invitations/${revoked.body.id as string}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(204);
    await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ token: sent[0]?.rawToken })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: guest.email, role: 'VIEWER' })
      .expect(201);
    const pending = database.roomInvitations.find((entry) => entry.status === 'PENDING');
    if (!pending) {
      throw new Error('pending invitation missing');
    }
    pending.expiresAt = new Date('2020-01-01T00:00:00.000Z');
    await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ token: sent[1]?.rawToken })
      .expect(400);
    expect(database.roomMembers).toEqual([]);
    expect(
      database.roomInvitations.find((entry) => entry.id === pending.id)?.status,
    ).toBe('EXPIRED');
  });

  it('keeps one membership when one invitation is accepted twice at once', async () => {
    const owner = seedUser(database, 'a@example.com', 'Owner Ada');
    const guest = seedUser(database, 'b@example.com', 'Guest Bo');
    const tokenA = await login(app, owner.email);
    const tokenB = await login(app, guest.email);
    const room = await createRoom(app, tokenA, 'Training room');
    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: guest.email, role: 'EDITOR' })
      .expect(201);

    const [first, second] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/rooms/invitations/accept')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ token: sent[0]?.rawToken }),
      request(app.getHttpServer())
        .post('/api/rooms/invitations/accept')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ token: sent[0]?.rawToken }),
    ]);

    expect([first.status, second.status].sort((left, right) => left - right)).toEqual([
      200,
      400,
    ]);
    expect(
      database.roomMembers.filter((member) => member.userId === guest.id),
    ).toHaveLength(1);
    expect(database.roomInvitations[0]?.status).toBe('ACCEPTED');
  });

  it('does not both grant and cancel one invitation', async () => {
    const owner = seedUser(database, 'a@example.com', 'Owner Ada');
    const guest = seedUser(database, 'b@example.com', 'Guest Bo');
    const tokenA = await login(app, owner.email);
    const tokenB = await login(app, guest.email);
    const room = await createRoom(app, tokenA, 'Training room');
    const created = await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: guest.email, role: 'EDITOR' })
      .expect(201);

    const [accepted, revoked] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/rooms/invitations/accept')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ token: sent[0]?.rawToken }),
      request(app.getHttpServer())
        .delete(`/api/rooms/${room.id}/invitations/${created.body.id as string}`)
        .set('Authorization', `Bearer ${tokenA}`),
    ]);
    const successes = [accepted.status === 200, revoked.status === 204].filter(
      Boolean,
    );
    expect(successes).toHaveLength(1);

    const opened = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`);
    const members = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}/members`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const isMember = (
      members.body.items as Array<{ userId: string }>
    ).some((item) => item.userId === guest.id);
    expect(opened.status === 200).toBe(isMember);
    expect(database.roomInvitations[0]?.status).not.toBe('PENDING');
    expect(database.roomMembers.filter((member) => member.roomId === room.id)).toHaveLength(
      isMember ? 1 : 0,
    );
  });

  it('isolates two private rooms and a super admin without membership', async () => {
    const ownerA = seedUser(database, 'a@example.com', 'Owner Ada');
    const ownerB = seedUser(database, 'b@example.com', 'Owner Bo');
    const guest = seedUser(database, 'c@example.com', 'Guest Cy');
    const admin = seedUser(database, 'admin@example.com', 'Super Admin', {
      globalRole: 'SUPER_ADMIN',
    });
    const tokenA = await login(app, ownerA.email);
    const tokenB = await login(app, ownerB.email);
    const tokenGuest = await login(app, guest.email);
    const tokenAdmin = await login(app, admin.email);
    const roomA = await createRoom(app, tokenA, 'Room A');
    const roomB = await createRoom(app, tokenB, 'Room B');
    await request(app.getHttpServer())
      .post(`/api/rooms/${roomA.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: guest.email, role: 'VIEWER' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .set('Authorization', `Bearer ${tokenGuest}`)
      .send({ token: sent[0]?.rawToken })
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/rooms/${roomB.id}`)
      .set('Authorization', `Bearer ${tokenGuest}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/rooms/${roomB.id}/members`)
      .set('Authorization', `Bearer ${tokenGuest}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/rooms/${roomA.id}`)
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/rooms/${roomA.id}/members`)
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .expect(404);
    await request(app.getHttpServer())
      .post(`/api/rooms/${roomA.id}/invitations`)
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .send({ email: 'x@example.com', role: 'EDITOR' })
      .expect(404);
    const adminList = await request(app.getHttpServer())
      .get('/api/rooms?scope=all')
      .set('Authorization', `Bearer ${tokenAdmin}`)
      .expect(200);
    expect(adminList.body.items).toEqual([]);
    const guestList = await request(app.getHttpServer())
      .get('/api/rooms?scope=shared')
      .set('Authorization', `Bearer ${tokenGuest}`)
      .expect(200);
    expect(guestList.body.items.map((item: { id: string }) => item.id)).toEqual([
      roomA.id,
    ]);
  });

  it('rejects a blocked account and lets a viewer leave', async () => {
    const owner = seedUser(database, 'a@example.com', 'Owner Ada');
    const guest = seedUser(database, 'b@example.com', 'Guest Bo');
    const tokenA = await login(app, owner.email);
    const tokenB = await login(app, guest.email);
    const room = await createRoom(app, tokenA, 'Training room');
    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: guest.email, role: 'VIEWER' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/rooms/invitations/accept')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ token: sent[0]?.rawToken })
      .expect(200);

    guest.disabledAt = new Date();
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}/members`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(401);
    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/leave`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(401);
    expect(database.roomMembers).toHaveLength(1);

    guest.disabledAt = null;
    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/leave`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(204);
    await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);
    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/leave`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(403);
    expect(database.rooms).toHaveLength(1);
  });

  it('does not report success when the invitation email fails', async () => {
    const owner = seedUser(database, 'a@example.com', 'Owner Ada');
    const tokenA = await login(app, owner.email);
    const room = await createRoom(app, tokenA, 'Training room');
    const email = app.get(EmailService);
    vi.spyOn(email, 'sendRoomInvitation').mockRejectedValue(
      new Error('token-should-not-leak'),
    );

    const failed = await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: 'guest@example.com', role: 'EDITOR' })
      .expect(503);
    expect(failed.body.message).toBe('Invitation email could not be sent.');
    expect(JSON.stringify(failed.body)).not.toContain('token-should-not-leak');
    expect(database.roomInvitations[0]?.status).toBe('REVOKED');
    const listed = await request(app.getHttpServer())
      .get(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(listed.body.items).toEqual([]);
  });

  it('rejects owner, duplicate, and client-supplied role escalation', async () => {
    const owner = seedUser(database, 'a@example.com', 'Owner Ada');
    const guest = seedUser(database, 'b@example.com', 'Guest Bo');
    const tokenA = await login(app, owner.email);
    const room = await createRoom(app, tokenA, 'Training room');
    database.roomMembers.push({
      id: randomUUID(),
      roomId: room.id,
      userId: guest.id,
      role: 'VIEWER',
      createdAt: new Date('2026-06-02T00:00:00.000Z'),
    });

    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: owner.email, role: 'EDITOR' })
      .expect(409);
    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: guest.email, role: 'EDITOR' })
      .expect(409);
    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/invitations`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: 'new@example.com', role: 'OWNER', userId: guest.id })
      .expect(400);
    await request(app.getHttpServer())
      .delete(`/api/rooms/${room.id}/members/${owner.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(403);
    expect(database.roomInvitations).toEqual([]);
    expect(database.roomMembers).toHaveLength(1);
  });

  function loggedText(): string {
    return errorLog.mock.calls
      .map((call) => call.map((part) => String(part)).join(' '))
      .join('\n');
  }
});


function seedUser(
  database: InMemoryAuthDatabase,
  email: string,
  displayName: string,
  overrides: Partial<StoredUser> = {},
): StoredUser {
  const user: StoredUser = {
    id: randomUUID(),
    email,
    displayName,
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
  title: string,
): Promise<{ id: string }> {
  const response = await request(app.getHttpServer())
    .post('/api/rooms')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ title })
    .expect(201);
  return response.body as { id: string };
}
