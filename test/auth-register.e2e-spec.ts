import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_GLOBAL_PREFIX } from '../src/common/constants.js';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { REGISTRATION_ACCEPTED_MESSAGE } from '../src/modules/auth/auth.service.js';
import { EmailService } from '../src/modules/email/email.service.js';
import { InMemoryAuthDatabase } from './support/in-memory-auth-db.js';

const validBody = {
  displayName: 'John Smith',
  email: 'john@example.com',
  password: 'StrongPassword123!',
};

describe('POST /api/auth/register (e2e)', () => {
  let app: INestApplication<App>;
  let database: InMemoryAuthDatabase;
  const email = {
    sendEmailVerification: vi.fn(),
  };

  beforeEach(async () => {
    database = new InMemoryAuthDatabase();
    email.sendEmailVerification.mockReset();
    email.sendEmailVerification.mockResolvedValue(undefined);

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

  it('returns 201 and does not include secrets', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send(validBody)
      .expect(201);

    const rawToken = email.sendEmailVerification.mock.calls[0]?.[0]
      .rawToken as string;
    expect(response.body).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain(validBody.password);
    expect(serialized).not.toContain(rawToken);
    expect(serialized).not.toContain(database.users[0]?.passwordHash);
    expect(database.users[0]?.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(database.users[0]?.globalRole).toBe('USER');
    expect(database.tokens).toHaveLength(1);
    expect(database.tokens[0]?.tokenType).toBe('EMAIL_VERIFICATION');
  });

  it('normalizes the email before storing it', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ ...validBody, email: '  John@Example.com ' })
      .expect(201);

    expect(database.users[0]?.email).toBe('john@example.com');
  });

  it('returns 400 for an invalid email', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ ...validBody, email: 'not-an-email' })
      .expect(400);

    expect(JSON.stringify(response.body)).not.toContain(validBody.password);
    expect(database.users).toHaveLength(0);
  });

  it('returns 400 for a short password without echoing it', async () => {
    const password = 'short-pw';
    const response = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ ...validBody, password })
      .expect(400);

    expect(JSON.stringify(response.body)).not.toContain(password);
    expect(database.users).toHaveLength(0);
  });

  it('returns 400 for an empty display name', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ ...validBody, displayName: '   ' })
      .expect(400);

    expect(database.users).toHaveLength(0);
  });

  it('returns the same acknowledgement for a duplicate email', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send(validBody)
      .expect(201);

    const response = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ ...validBody, displayName: 'Jane Smith' })
      .expect(201);

    expect(response.body).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    expect(database.users).toHaveLength(1);
    expect(database.tokens).toHaveLength(1);
    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(response.body)).not.toContain(validBody.email);
  });

  it('returns 400 for unknown fields and does not create a user', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ ...validBody, globalRole: 'SUPER_ADMIN' })
      .expect(400);

    expect(JSON.stringify(response.body)).toContain('should not exist');
    expect(JSON.stringify(response.body)).not.toContain('SUPER_ADMIN');
    expect(database.users).toHaveLength(0);
    expect(email.sendEmailVerification).not.toHaveBeenCalled();
  });

  it('keeps the account when email delivery fails and returns the same acknowledgement', async () => {
    const errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    email.sendEmailVerification.mockImplementation(
      async (input: { rawToken: string }) => {
        throw new Error(
          `SMTP token=${input.rawToken} secret-mail-host ${validBody.email}`,
        );
      },
    );

    const response = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send(validBody)
      .expect(201);

    const rawToken = email.sendEmailVerification.mock.calls[0]?.[0]
      .rawToken as string;
    const logged = errorLog.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
    errorLog.mockRestore();

    expect(response.body).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    expect(JSON.stringify(response.body)).not.toContain('secret-mail-host');
    expect(JSON.stringify(response.body)).not.toContain(rawToken);
    expect(logged).not.toContain('secret-mail-host');
    expect(logged).not.toContain(rawToken);
    expect(logged).not.toContain(validBody.email);
    expect(logged).not.toContain(validBody.password);
    expect(database.users).toHaveLength(1);
    expect(database.tokens).toHaveLength(1);
  });

  it('keeps GET /api/health available', async () => {
    await request(app.getHttpServer())
      .get('/api/health')
      .expect(200)
      .expect({ status: 'ok' });
  });
});
