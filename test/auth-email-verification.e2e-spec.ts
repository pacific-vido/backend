import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_GLOBAL_PREFIX } from '../src/common/constants.js';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import {
  EMAIL_VERIFICATION_REJECTED_MESSAGE,
  EMAIL_VERIFIED_MESSAGE,
  RESEND_RATE_LIMIT_MESSAGE,
  RESEND_VERIFICATION_MESSAGE,
} from '../src/modules/auth/auth.service.js';
import { RESEND_IP_MAX_PER_HOUR } from '../src/modules/auth/services/resend-rate-limit.service.js';
import { EmailService } from '../src/modules/email/email.service.js';
import { composeVerificationEmail } from '../src/modules/email/verification-email.js';
import { InMemoryAuthDatabase } from './support/in-memory-auth-db.js';

const validBody = {
  displayName: 'John Smith',
  email: 'john@example.com',
  password: 'StrongPassword123!',
};

describe('email verification HTTP', () => {
  let app: INestApplication<App>;
  let database: InMemoryAuthDatabase;
  const sent: Array<{ to: string; displayName: string; rawToken: string }> = [];
  const email = {
    sendEmailVerification: vi.fn(
      async (input: { to: string; displayName: string; rawToken: string }) => {
        const message = composeVerificationEmail({
          from: 'noreply@example.com',
          frontendUrl: 'http://localhost:3001',
          to: input.to,
          displayName: input.displayName,
          rawToken: input.rawToken,
        });
        expect(message.text).toContain(
          `http://localhost:3001/verify-email?token=${input.rawToken}`,
        );
        sent.push(input);
      },
    ),
  };

  beforeEach(async () => {
    database = new InMemoryAuthDatabase();
    sent.length = 0;
    email.sendEmailVerification.mockReset();
    email.sendEmailVerification.mockImplementation(
      async (input: { to: string; displayName: string; rawToken: string }) => {
        const message = composeVerificationEmail({
          from: 'noreply@example.com',
          frontendUrl: 'http://localhost:3001',
          to: input.to,
          displayName: input.displayName,
          rawToken: input.rawToken,
        });
        expect(message.text).toContain(
          `http://localhost:3001/verify-email?token=${input.rawToken}`,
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
    app.setGlobalPrefix(API_GLOBAL_PREFIX);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('verifies the registration link once and hides the secret', async () => {
    await register();
    const rawToken = sent[0]?.rawToken ?? '';

    const response = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: rawToken })
      .expect(200);

    expect(response.body).toEqual({ message: EMAIL_VERIFIED_MESSAGE });
    expect(JSON.stringify(response.body)).not.toContain(rawToken);
    expect(JSON.stringify(response.body)).not.toContain(validBody.password);
    expect(database.users[0]?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(database.tokens[0]?.usedAt).toBeInstanceOf(Date);
    expect(database.users[0]?.emailVerifiedAt?.toISOString()).toBe(
      database.tokens[0]?.usedAt?.toISOString(),
    );

    const repeat = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: rawToken })
      .expect(400);

    expect(repeat.body.message).toBe(EMAIL_VERIFICATION_REJECTED_MESSAGE);
    expect(JSON.stringify(repeat.body)).not.toContain(rawToken);
  });

  it('uses one error body for an unknown, expired, used, missing, and blocked token', async () => {
    await register();
    const rawToken = sent[0]?.rawToken ?? '';
    const unknown = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: 'not-a-valid-token' })
      .expect(400);

    const expiredToken = requireToken();
    expiredToken.expiresAt = new Date(Date.now() - 1000);
    const expired = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: rawToken })
      .expect(400);
    expiredToken.expiresAt = new Date(Date.now() + 60_000);

    await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: rawToken })
      .expect(200);
    const used = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: rawToken })
      .expect(400);

    await registerFresh('jane@example.com');
    const janeToken = sent.at(-1)?.rawToken ?? '';
    const janeIndex = database.users.findIndex(
      (user) => user.email === 'jane@example.com',
    );
    expect(janeIndex).toBeGreaterThanOrEqual(0);
    database.users.splice(janeIndex, 1);
    const missing = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: janeToken })
      .expect(400);

    await registerFresh('blocked@example.com');
    const blockedToken = sent.at(-1)?.rawToken ?? '';
    const blockedUser = database.users.find(
      (user) => user.email === 'blocked@example.com',
    );
    if (!blockedUser) {
      throw new Error('Blocked user was not stored');
    }
    blockedUser.disabledAt = new Date();
    const blocked = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: blockedToken })
      .expect(400);

    expect(expired.body).toEqual(unknown.body);
    expect(used.body).toEqual(unknown.body);
    expect(missing.body).toEqual(unknown.body);
    expect(blocked.body).toEqual(unknown.body);
    expect(unknown.body.message).toBe(EMAIL_VERIFICATION_REJECTED_MESSAGE);
    expect(JSON.stringify(blocked.body)).not.toContain(blockedToken);
    expect(
      database.tokens.find((token) => token.userId === blockedUser.id)?.usedAt,
    ).toBeNull();
  });

  it('invalidates an older link when a second one is confirmed', async () => {
    await register();
    const first = sent[0]?.rawToken ?? '';
    const firstId = requireToken().id;
    requireToken().createdAt = new Date(Date.now() - 61_000);

    await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({ email: validBody.email })
      .expect(200);
    const second = sent[1]?.rawToken ?? '';

    await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: second })
      .expect(200);

    const stale = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: first })
      .expect(400);

    expect(stale.body.message).toBe(EMAIL_VERIFICATION_REJECTED_MESSAGE);
    expect(
      database.tokens.find((token) => token.id === firstId)?.usedAt,
    ).toBeInstanceOf(Date);
    expect(database.tokens.every((token) => token.usedAt !== null)).toBe(true);
  });

  it('accepts only one of two concurrent confirmations of the same token', async () => {
    await register();
    const rawToken = sent[0]?.rawToken ?? '';

    const responses = await Promise.all([
      request(app.getHttpServer())
        .post('/api/auth/verify-email')
        .send({ token: rawToken }),
      request(app.getHttpServer())
        .post('/api/auth/verify-email')
        .send({ token: rawToken }),
    ]);

    expect(
      responses
        .map((response) => response.status)
        .sort((left, right) => left - right),
    ).toEqual([200, 400]);
    expect(database.users[0]?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(database.tokens[0]?.usedAt).toBeInstanceOf(Date);
    const bodies = responses
      .map((response) => JSON.stringify(response.body))
      .join('\n');
    expect(bodies).not.toContain(rawToken);
    expect(bodies).not.toContain(validBody.password);
  });

  it('resends to an unverified address and not to a verified or unknown one', async () => {
    await register();
    const originalId = requireToken().id;
    requireToken().createdAt = new Date(Date.now() - 61_000);

    const sentAgain = await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({ email: '  John@Example.com ' })
      .expect(200);
    const unknown = await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({ email: 'missing@example.com' })
      .expect(200);

    expect(sentAgain.body).toEqual(unknown.body);
    expect(sentAgain.body).toEqual({ message: RESEND_VERIFICATION_MESSAGE });
    expect(JSON.stringify(sentAgain.body)).not.toContain(sent[1]?.rawToken);
    expect(sent).toHaveLength(2);
    expect(
      database.tokens.find((token) => token.id === originalId)?.usedAt,
    ).toBeInstanceOf(Date);
    expect(
      database.tokens.filter((token) => token.usedAt === null),
    ).toHaveLength(1);

    await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: sent[1]?.rawToken })
      .expect(200);

    const verified = await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({ email: validBody.email })
      .expect(200);
    expect(verified.body).toEqual(unknown.body);
    expect(sent).toHaveLength(2);
  });

  it('does not send a second message inside the cooldown or past the hourly cap', async () => {
    await register();

    await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({ email: validBody.email })
      .expect(200);
    expect(sent).toHaveLength(1);

    requireToken().createdAt = new Date(Date.now() - 120_000);
    for (let extra = 0; extra < 4; extra += 1) {
      await request(app.getHttpServer())
        .post('/api/auth/resend-verification')
        .send({ email: validBody.email })
        .expect(200);
      for (const token of database.tokens) {
        token.createdAt = new Date(Date.now() - 120_000);
      }
    }

    expect(sent).toHaveLength(5);
    await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({ email: validBody.email })
      .expect(200);
    expect(sent).toHaveLength(5);
    expect(
      database.tokens.filter((token) => token.usedAt === null),
    ).toHaveLength(1);
  });

  it('sends one link when two resend requests race', async () => {
    await register();
    requireToken().createdAt = new Date(Date.now() - 120_000);

    const responses = await Promise.all([
      request(app.getHttpServer())
        .post('/api/auth/resend-verification')
        .send({ email: validBody.email }),
      request(app.getHttpServer())
        .post('/api/auth/resend-verification')
        .send({ email: validBody.email }),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(responses[0]?.body).toEqual(responses[1]?.body);
    expect(sent).toHaveLength(2);
    expect(
      database.tokens.filter((token) => token.usedAt === null),
    ).toHaveLength(1);
    expect(JSON.stringify(responses[0]?.body)).not.toContain(sent[1]?.rawToken);
  });

  it('keeps a usable token when resend delivery fails and omits secrets from the log', async () => {
    await register();
    requireToken().createdAt = new Date(Date.now() - 61_000);
    const errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    email.sendEmailVerification.mockImplementation(
      async (input: { to: string; rawToken: string }) => {
        throw new Error(
          `SMTP token=${input.rawToken} to=${input.to} secret-mail-host`,
        );
      },
    );

    const response = await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({ email: validBody.email })
      .expect(200);

    const rawToken = email.sendEmailVerification.mock.calls.at(-1)?.[0]
      .rawToken as string;
    const logged = errorLog.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
    errorLog.mockRestore();

    expect(response.body).toEqual({ message: RESEND_VERIFICATION_MESSAGE });
    expect(JSON.stringify(response.body)).not.toContain(rawToken);
    expect(JSON.stringify(response.body)).not.toContain('secret-mail-host');
    expect(JSON.stringify(response.body)).not.toContain(validBody.email);
    expect(logged).not.toContain(rawToken);
    expect(logged).not.toContain('secret-mail-host');
    expect(logged).not.toContain(validBody.email);
    expect(database.users).toHaveLength(1);

    email.sendEmailVerification.mockResolvedValue(undefined);
    await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: rawToken })
      .expect(200);
  });

  it('returns the same 429 for every address and ignores X-Forwarded-For', async () => {
    await register();

    for (let attempt = 0; attempt < RESEND_IP_MAX_PER_HOUR; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/auth/resend-verification')
        .send({ email: `missing-${attempt}@example.com` })
        .expect(200);
    }

    const spoofed = await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ email: 'other@example.com' })
      .expect(429);
    const known = await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({ email: validBody.email })
      .expect(429);

    expect(spoofed.body).toEqual(known.body);
    expect(spoofed.body.message).toBe(RESEND_RATE_LIMIT_MESSAGE);
    expect(JSON.stringify(spoofed.body)).not.toContain('other@example.com');
    expect(JSON.stringify(known.body)).not.toContain(validBody.email);
    expect(sent).toHaveLength(1);
  });

  it('rejects internal fields and a huge token without echoing them', async () => {
    await register();
    const rawToken = sent[0]?.rawToken ?? '';
    const injected = 'injected-hash';

    const verify = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({
        token: rawToken,
        emailVerifiedAt: '2026-06-01T00:00:00.000Z',
        userId: '11111111-1111-1111-1111-111111111111',
        tokenHash: injected,
      })
      .expect(400);
    const resend = await request(app.getHttpServer())
      .post('/api/auth/resend-verification')
      .send({
        email: validBody.email,
        emailVerifiedAt: null,
        passwordHash: injected,
        displayName: 'Injected Name',
      })
      .expect(400);
    const hugeToken = 'a'.repeat(3000);
    const huge = await request(app.getHttpServer())
      .post('/api/auth/verify-email')
      .send({ token: hugeToken })
      .expect(400);

    expect(JSON.stringify(verify.body)).toContain('should not exist');
    expect(JSON.stringify(verify.body)).not.toContain(injected);
    expect(JSON.stringify(verify.body)).not.toContain(rawToken);
    expect(JSON.stringify(resend.body)).toContain('should not exist');
    expect(JSON.stringify(resend.body)).not.toContain(injected);
    expect(JSON.stringify(resend.body)).not.toContain('Injected Name');
    expect(JSON.stringify(huge.body)).not.toContain(hugeToken);
    expect(database.users[0]?.emailVerifiedAt).toBeNull();
    expect(database.tokens).toHaveLength(1);
  });

  it('keeps GET /api/health available', async () => {
    await request(app.getHttpServer())
      .get('/api/health')
      .expect(200)
      .expect({ status: 'ok' });
  });

  function requireToken(): (typeof database.tokens)[number] {
    const token = database.tokens[0];
    if (!token) {
      throw new Error('Token was not stored');
    }
    return token;
  }

  async function register(): Promise<void> {
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send(validBody)
      .expect(201);
  }

  async function registerFresh(emailAddress: string): Promise<void> {
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ ...validBody, email: emailAddress })
      .expect(201);
  }
});
