import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import { EmailService } from '../email/email.service.js';
import { composeVerificationEmail } from '../email/verification-email.js';
import {
  InMemoryAuthDatabase,
  type StoredToken,
  type StoredUser,
} from '../../../test/support/in-memory-auth-db.js';
import {
  EMAIL_VERIFICATION_REJECTED_MESSAGE,
  EMAIL_VERIFIED_MESSAGE,
  REGISTRATION_ACCEPTED_MESSAGE,
  RESEND_RATE_LIMIT_MESSAGE,
  RESEND_VERIFICATION_MESSAGE,
  AuthService,
} from './auth.service.js';
import type { RegistrationInput } from './auth.service.js';
import { EmailVerificationTokenService } from './services/email-verification-token.service.js';
import { PasswordService } from './services/password.service.js';
import {
  RESEND_HOUR_MS,
  RESEND_IP_MAX_PER_HOUR,
  ResendRateLimitService,
} from './services/resend-rate-limit.service.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const FAKE_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2g';

const validInput: RegistrationInput = {
  displayName: 'John Smith',
  email: 'john@example.com',
  password: 'StrongPassword123!',
};

describe('AuthService email verification', () => {
  let database: InMemoryAuthDatabase;
  let email: { sendEmailVerification: ReturnType<typeof vi.fn> };
  let service: AuthService;
  let tokenService: EmailVerificationTokenService;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    database = new InMemoryAuthDatabase();
    email = {
      sendEmailVerification: vi.fn().mockResolvedValue(undefined),
    };
    tokenService = new EmailVerificationTokenService();
    service = new AuthService(
      database.client as unknown as PrismaService,
      {
        hash: vi.fn().mockResolvedValue(FAKE_HASH),
        verify: vi.fn(),
      } as unknown as PasswordService,
      tokenService,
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

  it('verifies a registration token once and records both timestamps', async () => {
    await service.register(validInput);
    const rawToken = sentToken();

    const result = await service.verifyEmail(rawToken);

    expect(result).toEqual({ message: EMAIL_VERIFIED_MESSAGE });
    expect(Object.keys(result)).toEqual(['message']);
    expect(database.users[0]?.emailVerifiedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(database.tokens[0]?.usedAt?.toISOString()).toBe(NOW.toISOString());
    expect(database.tokens[0]?.tokenHash).toBe(
      createHash('sha256').update(rawToken).digest('hex'),
    );
    expect(JSON.stringify(result)).not.toContain(rawToken);
    expect(JSON.stringify(result)).not.toContain(FAKE_HASH);
    expect(JSON.stringify(result)).not.toContain('accessToken');
    expect(loggedText()).not.toContain(rawToken);
    expect(database.lockKeys).toContain(`user:${database.users[0]?.id}`);
    expect(database.lockKeys).toContain(
      `token:${database.tokens[0]?.tokenHash}`,
    );
  });

  it('rejects an unknown token, a malformed token, and a token of another type with one body', async () => {
    const user = seedUser();
    const reset = seedToken(user.id, { tokenType: 'PASSWORD_RESET' });
    const unknown = tokenService.issue(NOW).rawToken;

    const responses = await Promise.all([
      rejectedBody('not-a-token'),
      rejectedBody(unknown),
      rejectedBody(reset.rawToken),
    ]);

    expect(new Set(responses).size).toBe(1);
    expect(responses[0]).toContain(EMAIL_VERIFICATION_REJECTED_MESSAGE);
    expect(database.users[0]?.emailVerifiedAt).toBeNull();
    expect(database.tokens[0]?.usedAt).toBeNull();
    expect(database.lockKeys).toEqual([]);
    expect(loggedText()).not.toContain(unknown);
    expect(loggedText()).not.toContain(reset.rawToken);
  });

  it('rejects an expired token without consuming it', async () => {
    const user = seedUser();
    const issued = seedToken(user.id, {
      expiresAt: new Date(NOW.getTime() - 1),
    });

    expect(await rejectedBody(issued.rawToken)).toContain(
      EMAIL_VERIFICATION_REJECTED_MESSAGE,
    );
    expect(database.tokens[0]?.usedAt).toBeNull();
    expect(database.users[0]?.emailVerifiedAt).toBeNull();
  });

  it('rejects a used token and does not move emailVerifiedAt on a repeat', async () => {
    const user = seedUser();
    const issued = seedToken(user.id);
    await service.verifyEmail(issued.rawToken);
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));

    expect(await rejectedBody(issued.rawToken)).toContain(
      EMAIL_VERIFICATION_REJECTED_MESSAGE,
    );
    expect(database.users[0]?.emailVerifiedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(database.tokens[0]?.usedAt?.toISOString()).toBe(NOW.toISOString());
  });

  it('rejects a revoked verification token without consuming it', async () => {
    const user = seedUser();
    const issued = seedToken(user.id, { revokedAt: NOW });

    expect(await rejectedBody(issued.rawToken)).toContain(
      EMAIL_VERIFICATION_REJECTED_MESSAGE,
    );
    expect(database.tokens[0]?.usedAt).toBeNull();
    expect(database.users[0]?.emailVerifiedAt).toBeNull();
  });

  it('rejects a token whose user is missing or disabled with the same body', async () => {
    const missing = seedToken(randomUUID());
    const blockedUser = seedUser({
      email: 'blocked@example.com',
      disabledAt: NOW,
    });
    const blocked = seedToken(blockedUser.id);
    const unknown = tokenService.issue(NOW).rawToken;

    const responses = await Promise.all([
      rejectedBody(missing.rawToken),
      rejectedBody(blocked.rawToken),
      rejectedBody(unknown),
    ]);

    expect(new Set(responses).size).toBe(1);
    expect(database.tokens.every((token) => token.usedAt === null)).toBe(true);
    expect(database.users[0]?.emailVerifiedAt).toBeNull();
  });

  it("invalidates the user's other unused verification tokens", async () => {
    const user = seedUser();
    const current = seedToken(user.id);
    const previous = seedToken(user.id);
    const reset = seedToken(user.id, { tokenType: 'PASSWORD_RESET' });

    await service.verifyEmail(current.rawToken);

    expect(tokenById(current.token.id).usedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(tokenById(previous.token.id).usedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(tokenById(reset.token.id).usedAt).toBeNull();
    expect(await rejectedBody(previous.rawToken)).toContain(
      EMAIL_VERIFICATION_REJECTED_MESSAGE,
    );
  });

  it('lets only one of two concurrent confirmations succeed', async () => {
    // The double queues FOR UPDATE inside this process. This does not prove
    // PostgreSQL row locks; that still needs a database integration test.
    const user = seedUser();
    const issued = seedToken(user.id);

    const results = await Promise.allSettled([
      service.verifyEmail(issued.rawToken),
      service.verifyEmail(issued.rawToken),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = rejected[0]?.reason as BadRequestException;
    expect(JSON.stringify(reason.getResponse())).toContain(
      EMAIL_VERIFICATION_REJECTED_MESSAGE,
    );
    expect(database.users[0]?.emailVerifiedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(tokenById(issued.token.id).usedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
  });

  it('consumes a second live token when another confirmation wins the user lock', async () => {
    const user = seedUser();
    const first = seedToken(user.id);
    const second = seedToken(user.id);

    const results = await Promise.allSettled([
      service.verifyEmail(first.rawToken),
      service.verifyEmail(second.rawToken),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(database.users[0]?.emailVerifiedAt).not.toBeNull();
    expect(database.tokens.every((token) => token.usedAt !== null)).toBe(true);
  });

  it('does not mark the token used when the user update fails', async () => {
    const user = seedUser();
    const issued = seedToken(user.id);
    database.failNextUserUpdate = true;

    await expect(service.verifyEmail(issued.rawToken)).rejects.toThrow(
      'user update failed',
    );

    expect(database.users[0]?.emailVerifiedAt).toBeNull();
    expect(tokenById(issued.token.id).usedAt).toBeNull();
    expect(loggedText()).not.toContain(issued.rawToken);
  });

  it('sends one replacement link to an unverified user and retires older links', async () => {
    const user = seedUser();
    const older = seedToken(user.id, {
      createdAt: new Date(NOW.getTime() - 120_000),
    });
    const reset = seedToken(user.id, { tokenType: 'PASSWORD_RESET' });

    const result = await service.resendVerification(
      '  John@Example.COM ',
      '203.0.113.10',
    );
    const rawToken = sentToken();
    const message = composeVerificationEmail({
      from: 'noreply@example.com',
      frontendUrl: 'http://localhost:3001',
      to: 'john@example.com',
      displayName: user.displayName,
      rawToken,
    });

    expect(result).toEqual({ message: RESEND_VERIFICATION_MESSAGE });
    expect(Object.keys(result)).toEqual(['message']);
    expect(JSON.stringify(result)).not.toContain(rawToken);
    expect(JSON.stringify(result)).not.toContain(user.email);
    expect(message.text).toContain(
      `http://localhost:3001/verify-email?token=${rawToken}`,
    );
    expect(email.sendEmailVerification).toHaveBeenCalledWith({
      to: 'john@example.com',
      displayName: 'John Smith',
      rawToken,
    });
    expect(tokenById(older.token.id).usedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(tokenById(reset.token.id).usedAt).toBeNull();
    const active = database.tokens.filter(
      (token) =>
        token.tokenType === 'EMAIL_VERIFICATION' && token.usedAt === null,
    );
    expect(active).toHaveLength(1);
    expect(active[0]?.tokenHash).toBe(
      createHash('sha256').update(rawToken).digest('hex'),
    );
    expect(active[0]?.expiresAt.toISOString()).toBe(
      new Date(NOW.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    );
    expect(JSON.stringify(database.tokens)).not.toContain(rawToken);
    expect(database.users[0]?.emailVerifiedAt).toBeNull();
    expect(database.lockKeys).toContain(`user:${user.id}`);

    await expect(service.verifyEmail(older.rawToken)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.verifyEmail(rawToken)).resolves.toEqual({
      message: EMAIL_VERIFIED_MESSAGE,
    });
  });

  it('returns the same acknowledgement when no message is sent', async () => {
    seedUser({ email: 'verified@example.com', emailVerifiedAt: NOW });
    seedUser({ email: 'blocked@example.com', disabledAt: NOW });
    const pending = seedUser();
    seedToken(pending.id);

    const unknown = await service.resendVerification(
      'missing@example.com',
      '203.0.113.1',
    );
    const verified = await service.resendVerification(
      'verified@example.com',
      '203.0.113.2',
    );
    const blocked = await service.resendVerification(
      'blocked@example.com',
      '203.0.113.3',
    );
    const cooledDown = await service.resendVerification(
      'john@example.com',
      '203.0.113.4',
    );

    expect(unknown).toEqual({ message: RESEND_VERIFICATION_MESSAGE });
    expect(verified).toEqual(unknown);
    expect(blocked).toEqual(unknown);
    expect(cooledDown).toEqual(unknown);
    expect(email.sendEmailVerification).not.toHaveBeenCalled();
    expect(database.tokens).toHaveLength(1);
    expect(database.tokens[0]?.usedAt).toBeNull();
    expect(database.lockKeys).toEqual([`user:${pending.id}`]);
    expect(loggedText()).toBe('');
  });

  it('waits 60 seconds before another message and then replaces the link', async () => {
    const user = seedUser();
    const original = seedToken(user.id);

    await service.resendVerification(user.email, '203.0.113.20');
    vi.setSystemTime(new Date(NOW.getTime() + 59_999));
    await service.resendVerification(user.email, '203.0.113.20');
    expect(email.sendEmailVerification).not.toHaveBeenCalled();
    expect(database.tokens).toHaveLength(1);

    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await service.resendVerification(user.email, '203.0.113.20');

    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);
    expect(tokenById(original.token.id).usedAt).not.toBeNull();
    expect(
      database.tokens.filter((token) => token.usedAt === null),
    ).toHaveLength(1);
  });

  it('caps verification rows at five per hour and counts other users separately', async () => {
    const user = seedUser();
    const other = seedUser({ email: 'other@example.com' });
    const createdAt = new Date(NOW.getTime() - 120_000);
    for (let index = 0; index < 5; index += 1) {
      seedToken(other.id, { createdAt });
    }
    for (let index = 0; index < 4; index += 1) {
      seedToken(user.id, { createdAt });
    }

    await service.resendVerification(other.email, '203.0.113.30');
    expect(email.sendEmailVerification).not.toHaveBeenCalled();

    await service.resendVerification(user.email, '203.0.113.31');
    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);
    for (const token of database.tokens) {
      token.createdAt = createdAt;
    }

    await service.resendVerification(user.email, '203.0.113.31');
    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);
    expect(
      database.tokens.filter(
        (token) => token.userId === user.id && token.usedAt === null,
      ),
    ).toHaveLength(1);

    vi.setSystemTime(new Date(createdAt.getTime() + RESEND_HOUR_MS + 1));
    await service.resendVerification(user.email, '203.0.113.31');
    expect(email.sendEmailVerification).toHaveBeenCalledTimes(2);
  });

  it('does not count password-reset rows toward the verification cap', async () => {
    const user = seedUser();
    for (let index = 0; index < 5; index += 1) {
      seedToken(user.id, { tokenType: 'PASSWORD_RESET' });
    }

    await service.resendVerification(user.email, '203.0.113.40');

    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);
    expect(
      database.tokens.filter((token) => token.tokenType === 'PASSWORD_RESET'),
    ).toHaveLength(5);
  });

  it('sends one link when two resend requests race', async () => {
    // Same limit as the concurrent confirmation test: the queue stands in
    // for PostgreSQL FOR UPDATE and is not itself a database proof.
    const user = seedUser();
    seedToken(user.id, { createdAt: new Date(NOW.getTime() - 120_000) });

    const [first, second] = await Promise.all([
      service.resendVerification(user.email, '203.0.113.50'),
      service.resendVerification(user.email, '203.0.113.51'),
    ]);

    expect(first).toEqual(second);
    expect(first).toEqual({ message: RESEND_VERIFICATION_MESSAGE });
    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);
    expect(
      database.tokens.filter((token) => token.usedAt === null),
    ).toHaveLength(1);
    const rawToken = sentToken();
    expect(JSON.stringify(first)).not.toContain(rawToken);
    await expect(service.verifyEmail(rawToken)).resolves.toEqual({
      message: EMAIL_VERIFIED_MESSAGE,
    });
  });

  it('keeps the new token usable when delivery fails and hides provider details', async () => {
    const user = seedUser();
    seedToken(user.id, { createdAt: new Date(NOW.getTime() - 120_000) });
    email.sendEmailVerification.mockImplementation(
      async (input: { rawToken: string; to: string }) => {
        throw new Error(
          `SMTP token=${input.rawToken} to=${input.to} secret-mail-host verify-email?token=`,
        );
      },
    );

    const result = await service.resendVerification(user.email, '203.0.113.60');
    const rawToken = sentToken();

    expect(result).toEqual({ message: RESEND_VERIFICATION_MESSAGE });
    expect(JSON.stringify(result)).not.toContain(rawToken);
    expect(JSON.stringify(result)).not.toContain(user.email);
    expect(JSON.stringify(result)).not.toContain('secret-mail-host');
    expect(loggedText()).not.toContain(rawToken);
    expect(loggedText()).not.toContain(user.email);
    expect(loggedText()).not.toContain('secret-mail-host');
    expect(loggedText()).not.toContain('verify-email?token=');
    expect(loggedText()).toContain('Error');
    expect(database.users).toHaveLength(1);
    expect(database.users[0]?.emailVerifiedAt).toBeNull();

    await expect(service.verifyEmail(rawToken)).resolves.toEqual({
      message: EMAIL_VERIFIED_MESSAGE,
    });
  });

  it('does not send when the replacement transaction rolls back', async () => {
    const user = seedUser();
    const original = seedToken(user.id, {
      createdAt: new Date(NOW.getTime() - 120_000),
    });
    database.failNextTokenInsert = true;

    const result = await service.resendVerification(user.email, '203.0.113.70');

    expect(result).toEqual({ message: RESEND_VERIFICATION_MESSAGE });
    expect(email.sendEmailVerification).not.toHaveBeenCalled();
    expect(database.tokens).toHaveLength(1);
    expect(tokenById(original.token.id).usedAt).toBeNull();
    expect(loggedText()).not.toContain(user.email);
    expect(loggedText()).not.toContain(FAKE_HASH);
  });

  it('hides persistence failures behind the same acknowledgement', async () => {
    const user = seedUser();
    database.client.$transaction = async () => {
      throw new Error(
        `db down token=raw-secret email=${user.email} hash=${user.passwordHash}`,
      );
    };

    await expect(
      service.resendVerification(user.email, '203.0.113.71'),
    ).resolves.toEqual({ message: RESEND_VERIFICATION_MESSAGE });

    expect(email.sendEmailVerification).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain('raw-secret');
    expect(loggedText()).not.toContain(user.email);
    expect(loggedText()).not.toContain(user.passwordHash);
    expect(loggedText()).toContain('Error');
  });

  it('uses one HTTP 429 for a full address bucket and still allows another address', async () => {
    const user = seedUser();
    const limited = '::ffff:203.0.113.80';

    for (let attempt = 0; attempt < RESEND_IP_MAX_PER_HOUR; attempt += 1) {
      await service.resendVerification('missing@example.com', limited);
    }

    const unknown = await rejectedResend('missing@example.com', limited);
    const known = await rejectedResend(user.email, '203.0.113.80');

    expect(unknown.getStatus()).toBe(429);
    expect(unknown.message).toBe(RESEND_RATE_LIMIT_MESSAGE);
    expect(unknown.getResponse()).toEqual(known.getResponse());
    expect(JSON.stringify(unknown.getResponse())).not.toContain(user.email);
    expect(email.sendEmailVerification).not.toHaveBeenCalled();
    expect(database.tokens).toHaveLength(0);

    await expect(
      service.resendVerification('missing@example.com', '203.0.113.81'),
    ).resolves.toEqual({ message: RESEND_VERIFICATION_MESSAGE });
  });

  it('finishes registration through resend after the first delivery fails', async () => {
    email.sendEmailVerification.mockImplementationOnce(
      async (input: { rawToken: string; to: string }) => {
        throw new Error(`SMTP token=${input.rawToken} to=${input.to}`);
      },
    );

    const registered = await service.register(validInput);
    const firstToken = sentToken();
    expect(registered).toEqual({ message: REGISTRATION_ACCEPTED_MESSAGE });
    expect(loggedText()).not.toContain(firstToken);

    email.sendEmailVerification.mockResolvedValue(undefined);
    await service.resendVerification(validInput.email, '203.0.113.90');
    expect(email.sendEmailVerification).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await service.resendVerification(validInput.email, '203.0.113.90');
    const replacement = email.sendEmailVerification.mock.calls[1]?.[0]
      .rawToken as string;

    await expect(service.verifyEmail(firstToken)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.verifyEmail(replacement)).resolves.toEqual({
      message: EMAIL_VERIFIED_MESSAGE,
    });
  });

  function seedUser(overrides: Partial<StoredUser> = {}): StoredUser {
    const user: StoredUser = {
      id: randomUUID(),
      email: 'john@example.com',
      displayName: 'John Smith',
      passwordHash: FAKE_HASH,
      globalRole: 'USER',
      emailVerifiedAt: null,
      disabledAt: null,
      ...overrides,
    };
    database.users.push(user);
    return user;
  }

  function seedToken(
    userId: string,
    overrides: Partial<StoredToken> = {},
  ): { rawToken: string; token: StoredToken } {
    const issued = tokenService.issue(NOW);
    const token: StoredToken = {
      id: randomUUID(),
      userId,
      tokenHash: issued.tokenHash,
      tokenType: 'EMAIL_VERIFICATION',
      familyId: null,
      expiresAt: issued.expiresAt,
      usedAt: null,
      revokedAt: null,
      createdAt: NOW,
      ...overrides,
    };
    database.tokens.push(token);
    return { rawToken: issued.rawToken, token };
  }

  function tokenById(id: string): StoredToken {
    const token = database.tokens.find((entry) => entry.id === id);
    if (!token) {
      throw new Error('Token was not stored');
    }
    return token;
  }

  function sentToken(): string {
    const rawToken = email.sendEmailVerification.mock.calls.at(-1)?.[0]
      .rawToken as string | undefined;
    expect(rawToken).toEqual(expect.any(String));
    return rawToken ?? '';
  }

  async function rejectedBody(rawToken: string): Promise<string> {
    try {
      await service.verifyEmail(rawToken);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BadRequestException);
      return JSON.stringify((error as BadRequestException).getResponse());
    }
    throw new Error('Expected verification to fail');
  }

  async function rejectedResend(
    emailAddress: string,
    clientIp: string,
  ): Promise<HttpException> {
    try {
      await service.resendVerification(emailAddress, clientIp);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(HttpException);
      return error as HttpException;
    }
    throw new Error('Expected resend to be limited');
  }

  function loggedText(): string {
    return errorLog.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
  }
});
