import { createHash } from 'node:crypto';
import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import { EmailService } from '../email/email.service.js';
import { InMemoryAuthDatabase } from '../../../test/support/in-memory-auth-db.js';
import { REGISTRATION_ACCEPTED_MESSAGE, AuthService } from './auth.service.js';
import type { RegistrationInput } from './auth.service.js';
import { EmailVerificationTokenService } from './services/email-verification-token.service.js';
import { PasswordService } from './services/password.service.js';
import { ResendRateLimitService } from './services/resend-rate-limit.service.js';

const FAKE_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2g';

const validInput: RegistrationInput = {
  displayName: 'John Smith',
  email: 'john@example.com',
  password: 'StrongPassword123!',
};

describe('AuthService.register', () => {
  let database: InMemoryAuthDatabase;
  let passwords: {
    hash: ReturnType<typeof vi.fn>;
    verify: ReturnType<typeof vi.fn>;
  };
  let email: { sendEmailVerification: ReturnType<typeof vi.fn> };
  let service: AuthService;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    database = new InMemoryAuthDatabase();
    passwords = {
      hash: vi.fn().mockResolvedValue(FAKE_HASH),
      verify: vi.fn(),
    };
    email = {
      sendEmailVerification: vi.fn().mockResolvedValue(undefined),
    };
    service = new AuthService(
      database.client as unknown as PrismaService,
      passwords as unknown as PasswordService,
      new EmailVerificationTokenService(),
      email as unknown as EmailService,
      new ResendRateLimitService(),
    );
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    errorLog.mockRestore();
  });

  it('registers a user and returns an acknowledgement without secrets', async () => {
    const result = await service.register(validInput);
    const rawToken = sentToken();

    expect(result).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    expect(Object.keys(result)).toEqual(['message']);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(validInput.password);
    expect(serialized).not.toContain(rawToken);
    expect(serialized).not.toContain(FAKE_HASH);
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('accessToken');
    expect(serialized).not.toContain('refresh');
  });

  it('normalizes email and display name before saving', async () => {
    await service.register({
      displayName: '  John Smith  ',
      email: '  John@Example.COM ',
      password: validInput.password,
    });

    expect(database.users[0]).toMatchObject({
      email: 'john@example.com',
      displayName: 'John Smith',
    });
    expect(email.sendEmailVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'john@example.com',
        displayName: 'John Smith',
      }),
    );
  });

  it('rejects an invalid email before hashing or writing', async () => {
    await expect(
      service.register({ ...validInput, email: 'not-an-email' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(passwords.hash).not.toHaveBeenCalled();
    expect(database.users).toHaveLength(0);
  });

  it('rejects a short password before hashing or writing', async () => {
    await expect(
      service.register({ ...validInput, password: 'short-pw' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(passwords.hash).not.toHaveBeenCalled();
    expect(database.users).toHaveLength(0);
  });

  it('rejects an empty display name', async () => {
    await expect(
      service.register({ ...validInput, displayName: '   ' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(database.users).toHaveLength(0);
    expect(email.sendEmailVerification).not.toHaveBeenCalled();
  });

  it('returns the same acknowledgement when the email is already registered', async () => {
    await service.register(validInput);
    const result = await service.register({
      ...validInput,
      displayName: 'Somebody Else',
      password: 'DifferentPassword123!',
    });

    expect(result).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    expect(database.users).toHaveLength(1);
    expect(database.tokens).toHaveLength(1);
    expect(database.users[0]?.displayName).toBe('John Smith');
    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(validInput.email);
  });

  it('treats a concurrent unique-constraint conflict as the same acknowledgement', async () => {
    const [first, second] = await Promise.all([
      service.register(validInput),
      service.register({ ...validInput, displayName: 'Race User' }),
    ]);

    expect(first).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    expect(second).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    expect(database.users).toHaveLength(1);
    expect(database.tokens).toHaveLength(1);
    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);
  });

  it('creates a USER with an unverified, enabled account', async () => {
    await service.register(validInput);

    expect(database.users[0]).toMatchObject({
      globalRole: 'USER',
      emailVerifiedAt: null,
      disabledAt: null,
    });
  });

  it('persists the password only as the Argon2id hash from PasswordService', async () => {
    const realPasswords = new PasswordService();
    const hashingService = new AuthService(
      database.client as unknown as PrismaService,
      realPasswords,
      new EmailVerificationTokenService(),
      email as unknown as EmailService,
      new ResendRateLimitService(),
    );

    await hashingService.register(validInput);

    const stored = database.users[0]?.passwordHash ?? '';
    expect(stored.startsWith('$argon2id$')).toBe(true);
    expect(stored).toContain('m=19456,t=2,p=1');
    expect(stored).not.toBe(validInput.password);
    expect(stored).not.toContain(validInput.password);
    await expect(
      realPasswords.verify(validInput.password, stored),
    ).resolves.toBe(true);
  });

  it('hashes the password without trimming it', async () => {
    const password = '  StrongPassword123!';
    await service.register({ ...validInput, password });

    expect(passwords.hash).toHaveBeenCalledWith(password);
    expect(database.users[0]?.passwordHash).toBe(FAKE_HASH);
  });

  it('creates one EMAIL_VERIFICATION token and does not store the raw secret', async () => {
    await service.register(validInput);
    const rawToken = sentToken();
    const token = database.tokens[0];

    expect(database.tokens).toHaveLength(1);
    expect(token).toMatchObject({
      userId: database.users[0]?.id,
      tokenType: 'EMAIL_VERIFICATION',
      usedAt: null,
      familyId: null,
      revokedAt: null,
    });
    expect(token?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(token?.tokenHash).toBe(
      createHash('sha256').update(rawToken).digest('hex'),
    );
    expect(JSON.stringify(token)).not.toContain(rawToken);
    expect(JSON.stringify(database.users[0])).not.toContain(rawToken);
  });

  it('sets the verification token to expire 24 hours later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-21T12:00:00.000Z'));

    await service.register(validInput);

    expect(database.tokens[0]?.expiresAt.toISOString()).toBe(
      '2026-11-22T12:00:00.000Z',
    );
  });

  it('does not keep a user when the token insert rolls the transaction back', async () => {
    database.failNextTokenInsert = true;

    await expect(service.register(validInput)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );

    expect(database.users).toHaveLength(0);
    expect(database.tokens).toHaveLength(0);
    expect(email.sendEmailVerification).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain('token insert failed');
    expect(loggedText()).not.toContain(validInput.password);

    database.failNextTokenInsert = false;
    await expect(service.register(validInput)).resolves.toEqual({
      message: REGISTRATION_ACCEPTED_MESSAGE,
    });
    expect(database.users).toHaveLength(1);
  });

  it('does not treat a token hash conflict as a duplicate email', async () => {
    database.failNextTokenWithHashConflict = true;

    await expect(service.register(validInput)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );

    expect(database.users).toHaveLength(0);
    expect(database.tokens).toHaveLength(0);
    expect(email.sendEmailVerification).not.toHaveBeenCalled();
  });

  it('keeps the account when the email provider fails and uses the same acknowledgement', async () => {
    email.sendEmailVerification.mockImplementation(
      async (input: { rawToken: string }) => {
        throw new Error(
          `SMTP 535 authentication failed token=${input.rawToken} mailbox=secret-mailbox`,
        );
      },
    );

    const result = await service.register(validInput);
    const rawToken = email.sendEmailVerification.mock.calls[0]?.[0]
      .rawToken as string;

    expect(result).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    expect(database.users).toHaveLength(1);
    expect(database.tokens).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(rawToken);
    expect(JSON.stringify(result)).not.toContain('secret-mailbox');
    expect(JSON.stringify(result)).not.toContain('SMTP');
    expect(loggedText()).not.toContain(rawToken);
    expect(loggedText()).not.toContain('secret-mailbox');
    expect(loggedText()).toContain('Error');
  });

  function sentToken(): string {
    const rawToken = email.sendEmailVerification.mock.calls[0]?.[0].rawToken as
      string | undefined;
    expect(rawToken).toEqual(expect.any(String));
    return rawToken ?? '';
  }

  function loggedText(): string {
    return errorLog.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
  }
});
