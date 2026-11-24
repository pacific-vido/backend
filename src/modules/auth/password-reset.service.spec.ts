import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  HttpException,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import { EmailService } from '../email/email.service.js';
import {
  InMemoryAuthDatabase,
  type StoredToken,
  type StoredUser,
} from '../../../test/support/in-memory-auth-db.js';
import { AuthService } from './auth.service.js';
import { AuthSessionService } from './auth-session.service.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import {
  FORGOT_PASSWORD_MESSAGE,
  PASSWORD_RESET_RATE_LIMIT_MESSAGE,
  PASSWORD_RESET_REJECTED_MESSAGE,
  PASSWORD_RESET_SUCCESS_MESSAGE,
  PasswordResetService,
} from './password-reset.service.js';
import { EmailVerificationTokenService } from './services/email-verification-token.service.js';
import { AuthRateLimitService } from './services/auth-rate-limit.service.js';
import { JwtAccessService } from './services/jwt-access.service.js';
import {
  ARGON2ID_MEMORY_COST_KIB,
  ARGON2ID_PARALLELISM,
  ARGON2ID_TIME_COST,
  PasswordService,
} from './services/password.service.js';
import {
  PASSWORD_RESET_HOUR_MS,
  PASSWORD_RESET_IP_MAX_PER_HOUR,
  PasswordResetRateLimitService,
} from './services/password-reset-rate-limit.service.js';
import { PasswordResetTokenService } from './services/password-reset-token.service.js';
import { RefreshSessionService } from './services/refresh-session.service.js';
import { ResendRateLimitService } from './services/resend-rate-limit.service.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const FAKE_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2g';
const OLD_PASSWORD = 'StrongPassword123!';
const NEW_PASSWORD = 'NewStrongPassword123!';
const TEST_JWT_SECRET = 'test-jwt-signing-key-9f3c2a7b1e8d4c6f';

describe('PasswordResetService', () => {
  let database: InMemoryAuthDatabase;
  let email: { sendPasswordReset: ReturnType<typeof vi.fn> };
  let service: PasswordResetService;
  let tokenService: PasswordResetTokenService;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    database = new InMemoryAuthDatabase();
    email = {
      sendPasswordReset: vi.fn().mockResolvedValue(undefined),
    };
    tokenService = new PasswordResetTokenService();
    service = new PasswordResetService(
      database.client as unknown as PrismaService,
      {
        hash: vi.fn(async (password: string) => `hashed:${password}`),
        verify: vi.fn(),
      } as unknown as PasswordService,
      tokenService,
      email as unknown as EmailService,
      new PasswordResetRateLimitService(),
    );
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    errorLog.mockRestore();
  });

  it('stores only the SHA-256 of a 30-minute token and mails it after commit', async () => {
    const user = seedUser({ displayName: 'John <script>' });
    const previous = seedReset(user.id, {
      createdAt: new Date(NOW.getTime() - 120_000),
    });
    const verification = seedTyped(user.id, 'EMAIL_VERIFICATION');
    const refresh = seedRefresh(user.id);
    email.sendPasswordReset.mockImplementation(async (input: { rawToken: string }) => {
      const hash = createHash('sha256').update(input.rawToken).digest('hex');
      expect(database.tokens.some((token) => token.tokenHash === hash)).toBe(
        true,
      );
    });

    const result = await service.forgotPassword(
      '  John@Example.com ',
      '203.0.113.10',
    );
    const rawToken = sentToken();
    const created = database.tokens.find(
      (token) => token.tokenHash === tokenService.hash(rawToken),
    );

    expect(result).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    expect(Object.keys(result)).toEqual(['message']);
    expect(JSON.stringify(result)).not.toContain(rawToken);
    expect(email.sendPasswordReset).toHaveBeenCalledTimes(1);
    expect(email.sendPasswordReset).toHaveBeenCalledWith({
      to: 'john@example.com',
      displayName: 'John <script>',
      rawToken,
    });
    expect(created?.tokenType).toBe('PASSWORD_RESET');
    expect(created?.familyId).toBeNull();
    expect(created?.revokedAt).toBeNull();
    expect(created?.usedAt).toBeNull();
    expect(created?.expiresAt.toISOString()).toBe(
      new Date(NOW.getTime() + 30 * 60 * 1000).toISOString(),
    );
    expect(created?.tokenHash).not.toBe(rawToken);
    expect(tokenById(previous.token.id).usedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(tokenById(verification.id).usedAt).toBeNull();
    expect(tokenById(refresh.id).revokedAt).toBeNull();
    expect(database.lockKeys).toEqual([`user:${user.id}`]);
    expect(loggedText()).not.toContain(rawToken);
  });

  it('returns one body for an unknown, unverified, or disabled account and sends nothing', async () => {
    const pending = seedUser({
      email: 'pending@example.com',
      emailVerifiedAt: null,
    });
    const blocked = seedUser({
      email: 'blocked@example.com',
      disabledAt: NOW,
    });
    const blockedToken = seedReset(blocked.id);

    const unknown = await service.forgotPassword(
      'missing@example.com',
      '203.0.113.1',
    );
    const unverified = await service.forgotPassword(
      pending.email,
      '203.0.113.2',
    );
    const disabled = await service.forgotPassword(
      blocked.email,
      '203.0.113.3',
    );

    expect(unverified).toEqual(unknown);
    expect(disabled).toEqual(unknown);
    expect(unknown).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    expect(email.sendPasswordReset).not.toHaveBeenCalled();
    expect(
      database.tokens.filter((token) => token.tokenType === 'PASSWORD_RESET'),
    ).toHaveLength(1);
    expect(tokenById(blockedToken.token.id).usedAt).toBeNull();
    expect(database.lockKeys).toEqual([]);
    expect(loggedText()).toBe('');
  });

  it('waits 60 seconds before another message and then replaces the link', async () => {
    const user = seedUser();
    const original = seedReset(user.id);

    await service.forgotPassword(user.email, '203.0.113.20');
    vi.setSystemTime(new Date(NOW.getTime() + 59_999));
    await service.forgotPassword(user.email, '203.0.113.20');
    expect(email.sendPasswordReset).not.toHaveBeenCalled();
    expect(database.tokens).toHaveLength(1);
    expect(tokenById(original.token.id).usedAt).toBeNull();

    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await service.forgotPassword(user.email, '203.0.113.20');

    expect(email.sendPasswordReset).toHaveBeenCalledTimes(1);
    expect(tokenById(original.token.id).usedAt).not.toBeNull();
    expect(
      database.tokens.filter((token) => token.usedAt === null),
    ).toHaveLength(1);
    await expect(
      service.resetPassword(original.rawToken, NEW_PASSWORD),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.resetPassword(sentToken(), NEW_PASSWORD),
    ).resolves.toEqual({ message: PASSWORD_RESET_SUCCESS_MESSAGE });
  });

  it('caps reset rows at five per hour and counts other users and types separately', async () => {
    const user = seedUser();
    const other = seedUser({ email: 'other@example.com' });
    const createdAt = new Date(NOW.getTime() - 120_000);
    for (let index = 0; index < 5; index += 1) {
      seedReset(other.id, { createdAt });
    }
    for (let index = 0; index < 4; index += 1) {
      seedReset(user.id, { createdAt });
    }
    seedTyped(user.id, 'EMAIL_VERIFICATION', { createdAt });
    seedRefresh(user.id, { createdAt });

    await service.forgotPassword(other.email, '203.0.113.30');
    expect(email.sendPasswordReset).not.toHaveBeenCalled();
    expect(
      database.tokens.filter(
        (token) => token.userId === other.id && token.usedAt === null,
      ),
    ).toHaveLength(5);

    await service.forgotPassword(user.email, '203.0.113.31');
    expect(email.sendPasswordReset).toHaveBeenCalledTimes(1);
    for (const token of database.tokens) {
      token.createdAt = createdAt;
    }

    await service.forgotPassword(user.email, '203.0.113.31');
    expect(email.sendPasswordReset).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(createdAt.getTime() + PASSWORD_RESET_HOUR_MS + 1));
    await service.forgotPassword(user.email, '203.0.113.31');
    expect(email.sendPasswordReset).toHaveBeenCalledTimes(2);
  });

  it('sends one link when two forgot-password requests race', async () => {
    // The in-memory queue stands in for PostgreSQL FOR UPDATE. It does not
    // prove row locking on a real database.
    const user = seedUser();
    seedReset(user.id, { createdAt: new Date(NOW.getTime() - 120_000) });

    const [first, second] = await Promise.all([
      service.forgotPassword(user.email, '203.0.113.50'),
      service.forgotPassword(user.email, '203.0.113.51'),
    ]);

    expect(first).toEqual(second);
    expect(first).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    expect(email.sendPasswordReset).toHaveBeenCalledTimes(1);
    expect(
      database.tokens.filter(
        (token) =>
          token.tokenType === 'PASSWORD_RESET' && token.usedAt === null,
      ),
    ).toHaveLength(1);
    expect(JSON.stringify(first)).not.toContain(sentToken());
  });

  it('keeps the new token usable when delivery fails and hides provider details', async () => {
    const user = seedUser();
    email.sendPasswordReset.mockImplementation(
      async (input: { rawToken: string; to: string }) => {
        throw new Error(
          `SMTP token=${input.rawToken} to=${input.to} secret-mail-host reset-password?token=`,
        );
      },
    );

    const result = await service.forgotPassword(user.email, '203.0.113.60');
    const rawToken = sentToken();

    expect(result).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    expect(JSON.stringify(result)).not.toContain(rawToken);
    expect(JSON.stringify(result)).not.toContain(user.email);
    expect(JSON.stringify(result)).not.toContain('secret-mail-host');
    expect(loggedText()).not.toContain(rawToken);
    expect(loggedText()).not.toContain(user.email);
    expect(loggedText()).not.toContain('secret-mail-host');
    expect(loggedText()).not.toContain('reset-password?token=');
    expect(loggedText()).toContain('Error');

    await expect(service.resetPassword(rawToken, NEW_PASSWORD)).resolves.toEqual(
      { message: PASSWORD_RESET_SUCCESS_MESSAGE },
    );
  });

  it('does not invalidate the previous link when the new insert rolls back', async () => {
    const user = seedUser();
    const original = seedReset(user.id, {
      createdAt: new Date(NOW.getTime() - 120_000),
    });
    database.failNextTokenInsert = true;

    const result = await service.forgotPassword(user.email, '203.0.113.70');

    expect(result).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    expect(email.sendPasswordReset).not.toHaveBeenCalled();
    expect(database.tokens).toHaveLength(1);
    expect(tokenById(original.token.id).usedAt).toBeNull();
    expect(loggedText()).not.toContain(user.email);
    await expect(
      service.resetPassword(original.rawToken, NEW_PASSWORD),
    ).resolves.toEqual({ message: PASSWORD_RESET_SUCCESS_MESSAGE });
  });

  it('hides persistence failures behind the same acknowledgement', async () => {
    const user = seedUser();
    database.client.$transaction = async () => {
      throw new Error(
        `db down token=raw-secret email=${user.email} hash=${user.passwordHash}`,
      );
    };

    await expect(
      service.forgotPassword(user.email, '203.0.113.71'),
    ).resolves.toEqual({ message: FORGOT_PASSWORD_MESSAGE });

    expect(email.sendPasswordReset).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain('raw-secret');
    expect(loggedText()).not.toContain(user.email);
    expect(loggedText()).not.toContain(user.passwordHash);
    expect(loggedText()).toContain('Error');
  });

  it('uses one HTTP 429 for a full address bucket and still allows another address', async () => {
    const user = seedUser();
    const limited = '::ffff:203.0.113.80';

    for (let attempt = 0; attempt < PASSWORD_RESET_IP_MAX_PER_HOUR; attempt += 1) {
      await service.forgotPassword('missing@example.com', limited);
    }

    const unknown = await rejectedForgot('missing@example.com', limited);
    const known = await rejectedForgot(user.email, '203.0.113.80');

    expect(unknown.getStatus()).toBe(429);
    expect(unknown.message).toBe(PASSWORD_RESET_RATE_LIMIT_MESSAGE);
    expect(unknown.getResponse()).toEqual(known.getResponse());
    expect(JSON.stringify(unknown.getResponse())).not.toContain(user.email);
    expect(email.sendPasswordReset).not.toHaveBeenCalled();
    expect(database.tokens).toHaveLength(0);

    await expect(
      service.forgotPassword('missing@example.com', '203.0.113.81'),
    ).resolves.toEqual({ message: FORGOT_PASSWORD_MESSAGE });
  });

  it('replaces the password, revokes every refresh family, and keeps the profile fields', async () => {
    const user = seedUser({ globalRole: 'MODERATOR' });
    const issued = seedReset(user.id);
    const older = seedReset(user.id);
    const verification = seedTyped(user.id, 'EMAIL_VERIFICATION');
    const active = seedRefresh(user.id);
    const rotated = seedRefresh(user.id, { usedAt: NOW });
    const alreadyRevoked = seedRefresh(user.id, {
      revokedAt: new Date(NOW.getTime() - 60_000),
    });
    const other = seedUser({ email: 'other@example.com' });
    const otherRefresh = seedRefresh(other.id);
    const verifiedAt = user.emailVerifiedAt?.toISOString();

    const result = await service.resetPassword(issued.rawToken, NEW_PASSWORD);

    const stored = userById(user.id);
    expect(result).toEqual({ message: PASSWORD_RESET_SUCCESS_MESSAGE });
    expect(Object.keys(result)).toEqual(['message']);
    expect(JSON.stringify(result)).not.toContain(issued.rawToken);
    expect(JSON.stringify(result)).not.toContain('accessToken');
    expect(stored.passwordHash).toBe(`hashed:${NEW_PASSWORD}`);
    expect(stored.emailVerifiedAt?.toISOString()).toBe(verifiedAt);
    expect(stored.globalRole).toBe('MODERATOR');
    expect(stored.email).toBe(user.email);
    expect(tokenById(issued.token.id).usedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(tokenById(issued.token.id).revokedAt).toBeNull();
    expect(tokenById(issued.token.id).familyId).toBeNull();
    expect(tokenById(older.token.id).usedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(tokenById(older.token.id).revokedAt).toBeNull();
    expect(tokenById(verification.id).usedAt).toBeNull();
    expect(tokenById(active.id).revokedAt?.toISOString()).toBe(NOW.toISOString());
    expect(tokenById(active.id).usedAt).toBeNull();
    expect(tokenById(rotated.id).revokedAt?.toISOString()).toBe(
      NOW.toISOString(),
    );
    expect(tokenById(alreadyRevoked.id).revokedAt?.toISOString()).toBe(
      new Date(NOW.getTime() - 60_000).toISOString(),
    );
    expect(tokenById(otherRefresh.id).revokedAt).toBeNull();
    expect(userById(other.id).passwordHash).toBe(FAKE_HASH);
    const userLock = database.lockKeys.indexOf(`user:${user.id}`);
    const tokenLock = database.lockKeys.indexOf(
      `token:${issued.token.tokenHash}`,
    );
    expect(userLock).toBeGreaterThanOrEqual(0);
    expect(tokenLock).toBeGreaterThan(userLock);

    const sessions = new RefreshSessionService(
      database.client as unknown as PrismaService,
    );
    await expect(
      sessions.findAuthenticatedUser(user.id, active.familyId ?? '', NOW),
    ).resolves.toBeUndefined();
    await expect(
      sessions.findAuthenticatedUser(user.id, rotated.familyId ?? '', NOW),
    ).resolves.toBeUndefined();
    await expect(service.resetPassword(issued.rawToken, NEW_PASSWORD)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(userById(user.id).passwordHash).toBe(`hashed:${NEW_PASSWORD}`);
  });

  it('checks the Argon2id hash and makes the old access JWT and password fail', async () => {
    const passwords = new PasswordService();
    const real = new PasswordResetService(
      database.client as unknown as PrismaService,
      passwords,
      tokenService,
      email as unknown as EmailService,
      new PasswordResetRateLimitService(),
    );
    const user = seedUser({
      passwordHash: await passwords.hash(OLD_PASSWORD),
      globalRole: 'MODERATOR',
    });
    const issued = seedReset(user.id);
    const refresh = seedRefresh(user.id);
    const prisma = database.client as unknown as PrismaService;
    const sessions = new RefreshSessionService(prisma);
    const jwt = new JwtAccessService({
      getOrThrow: () => TEST_JWT_SECRET,
    } as ConfigService);
    const guard = new JwtAuthGuard(jwt, sessions);
    const access = await jwt.sign(user.id, refresh.familyId ?? '', NOW);
    const request = { headers: { authorization: `Bearer ${access}` } };
    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);

    await real.resetPassword(issued.rawToken, NEW_PASSWORD);

    const stored = userById(user.id);
    expect(stored.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(stored.passwordHash).toContain(
      `m=${ARGON2ID_MEMORY_COST_KIB},t=${ARGON2ID_TIME_COST},p=${ARGON2ID_PARALLELISM}`,
    );
    expect(stored.passwordHash).not.toContain(NEW_PASSWORD);
    expect(stored.passwordHash).not.toContain(OLD_PASSWORD);
    await expect(passwords.verify(NEW_PASSWORD, stored.passwordHash)).resolves.toBe(
      true,
    );
    await expect(passwords.verify(OLD_PASSWORD, stored.passwordHash)).resolves.toBe(
      false,
    );
    expect(stored.emailVerifiedAt?.toISOString()).toBe(NOW.toISOString());
    expect(stored.globalRole).toBe('MODERATOR');
    await expect(guard.canActivate(contextFor(request))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    const login = new AuthSessionService(
      prisma,
      passwords,
      sessions,
      jwt,
      new AuthRateLimitService(),
    );
    await expect(
      login.login(
        { email: user.email, password: OLD_PASSWORD },
        '203.0.113.90',
        NOW,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    const signedIn = await login.login(
      { email: user.email, password: NEW_PASSWORD },
      '203.0.113.91',
      NOW,
    );
    expect(signedIn.response.user.globalRole).toBe('MODERATOR');
    expect(signedIn.response.user.emailVerified).toBe(true);
    expect(signedIn.response.accessToken).toEqual(expect.any(String));
    expect(signedIn.refreshToken).not.toBe(access);
  });

  it('uses one error body for an unknown, expired, used, missing, and blocked token', async () => {
    const user = seedUser();
    const expired = seedReset(user.id, {
      expiresAt: new Date(NOW.getTime() - 1),
    });
    const used = seedReset(user.id, { usedAt: NOW });
    const missing = seedReset(randomUUID());
    const blocked = seedUser({
      email: 'blocked@example.com',
      disabledAt: NOW,
    });
    const blockedToken = seedReset(blocked.id);
    const unknown = tokenService.issue(NOW).rawToken;

    const responses = await Promise.all([
      rejectedReset('not-a-token', NEW_PASSWORD),
      rejectedReset(unknown, NEW_PASSWORD),
      rejectedReset(expired.rawToken, NEW_PASSWORD),
      rejectedReset(used.rawToken, NEW_PASSWORD),
      rejectedReset(missing.rawToken, NEW_PASSWORD),
      rejectedReset(blockedToken.rawToken, NEW_PASSWORD),
    ]);

    expect(new Set(responses).size).toBe(1);
    expect(responses[0]).toContain(PASSWORD_RESET_REJECTED_MESSAGE);
    expect(database.users.every((entry) => entry.passwordHash === FAKE_HASH)).toBe(
      true,
    );
    expect(tokenById(expired.token.id).usedAt).toBeNull();
    expect(tokenById(blockedToken.token.id).usedAt).toBeNull();
    expect(database.lockKeys).toEqual([]);
    expect(loggedText()).not.toContain(unknown);
  });

  it('rejects another token type without consuming it', async () => {
    const user = seedUser();
    const verificationService = new EmailVerificationTokenService();
    const verification = verificationService.issue(NOW);
    database.tokens.push({
      id: randomUUID(),
      userId: user.id,
      tokenHash: verification.tokenHash,
      tokenType: 'EMAIL_VERIFICATION',
      familyId: null,
      expiresAt: verification.expiresAt,
      usedAt: null,
      revokedAt: null,
      createdAt: NOW,
    });
    const refreshIssued = tokenService.issue(NOW);
    const refresh = seedRefresh(user.id, { tokenHash: refreshIssued.tokenHash });
    const auth = new AuthService(
      database.client as unknown as PrismaService,
      { hash: vi.fn(), verify: vi.fn() } as unknown as PasswordService,
      verificationService,
      { sendEmailVerification: vi.fn() } as unknown as EmailService,
      new ResendRateLimitService(),
    );
    const sessions = new RefreshSessionService(
      database.client as unknown as PrismaService,
    );

    expect(await rejectedReset(verification.rawToken, NEW_PASSWORD)).toContain(
      PASSWORD_RESET_REJECTED_MESSAGE,
    );
    expect(await rejectedReset(refreshIssued.rawToken, NEW_PASSWORD)).toContain(
      PASSWORD_RESET_REJECTED_MESSAGE,
    );
    expect(database.tokens.every((token) => token.usedAt === null)).toBe(true);
    expect(tokenById(refresh.id).revokedAt).toBeNull();
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);

    await expect(auth.verifyEmail(verification.rawToken)).resolves.toEqual({
      message: 'Email verified successfully.',
    });
    await expect(sessions.rotate(refreshIssued.rawToken, NOW)).resolves.toEqual({
      status: 'rotated',
      rawToken: expect.any(String),
      familyId: refresh.familyId,
      user: expect.objectContaining({ id: user.id }),
    });
  });

  it('rejects a reset secret presented as email verification or refresh', async () => {
    const user = seedUser();
    const issued = seedReset(user.id);
    const auth = new AuthService(
      database.client as unknown as PrismaService,
      { hash: vi.fn(), verify: vi.fn() } as unknown as PasswordService,
      new EmailVerificationTokenService(),
      { sendEmailVerification: vi.fn() } as unknown as EmailService,
      new ResendRateLimitService(),
    );
    const sessions = new RefreshSessionService(
      database.client as unknown as PrismaService,
    );

    await expect(auth.verifyEmail(issued.rawToken)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(sessions.rotate(issued.rawToken, NOW)).resolves.toEqual({
      status: 'rejected',
    });
    expect(tokenById(issued.token.id).usedAt).toBeNull();
    expect(tokenById(issued.token.id).revokedAt).toBeNull();
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);
  });

  it('rejects a weak password or one equal to the email without consuming the token', async () => {
    const user = seedUser();
    const issued = seedReset(user.id);

    for (const password of ['short', ' '.repeat(12), 'A'.repeat(129), user.email]) {
      expect(await rejectedReset(issued.rawToken, password)).toContain(
        'password is invalid',
      );
    }

    expect(tokenById(issued.token.id).usedAt).toBeNull();
    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);
    expect(database.lockKeys).toEqual([]);
  });

  it('rolls the password change back when a later write fails and then accepts a retry', async () => {
    const user = seedUser();
    const issued = seedReset(user.id);
    const refresh = seedRefresh(user.id);
    database.failNextTokenUpdate = true;

    await expect(
      service.resetPassword(issued.rawToken, NEW_PASSWORD),
    ).rejects.toBeInstanceOf(InternalServerErrorException);

    expect(userById(user.id).passwordHash).toBe(FAKE_HASH);
    expect(tokenById(issued.token.id).usedAt).toBeNull();
    expect(tokenById(refresh.id).revokedAt).toBeNull();
    expect(loggedText()).not.toContain(NEW_PASSWORD);
    expect(loggedText()).not.toContain(issued.rawToken);
    expect(loggedText()).toContain('Error');

    await expect(
      service.resetPassword(issued.rawToken, NEW_PASSWORD),
    ).resolves.toEqual({ message: PASSWORD_RESET_SUCCESS_MESSAGE });
    expect(userById(user.id).passwordHash).toBe(`hashed:${NEW_PASSWORD}`);
  });

  it('lets one concurrent reset consume the token and rejects the other', async () => {
    // Same stand-in as the forgot-password race: one process queue, not PostgreSQL.
    const user = seedUser();
    const issued = seedReset(user.id);
    const refresh = seedRefresh(user.id);
    const otherPassword = 'OtherStrongPassword123!';

    const results = await Promise.allSettled([
      service.resetPassword(issued.rawToken, NEW_PASSWORD),
      service.resetPassword(issued.rawToken, otherPassword),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(userById(user.id).passwordHash).toMatch(/^hashed:/);
    expect([`hashed:${NEW_PASSWORD}`, `hashed:${otherPassword}`]).toContain(
      userById(user.id).passwordHash,
    );
    expect(tokenById(issued.token.id).usedAt).not.toBeNull();
    expect(tokenById(refresh.id).revokedAt).not.toBeNull();
    await expect(
      service.resetPassword(issued.rawToken, NEW_PASSWORD),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  function seedUser(overrides: Partial<StoredUser> = {}): StoredUser {
    const user: StoredUser = {
      id: randomUUID(),
      email: 'john@example.com',
      displayName: 'John Smith',
      passwordHash: FAKE_HASH,
      globalRole: 'USER',
      emailVerifiedAt: NOW,
      disabledAt: null,
      ...overrides,
    };
    database.users.push(user);
    return user;
  }

  function seedReset(
    userId: string,
    overrides: Partial<StoredToken> = {},
  ): { rawToken: string; token: StoredToken } {
    const issued = tokenService.issue(NOW);
    const token: StoredToken = {
      id: randomUUID(),
      userId,
      tokenHash: issued.tokenHash,
      tokenType: 'PASSWORD_RESET',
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

  function seedTyped(
    userId: string,
    tokenType: string,
    overrides: Partial<StoredToken> = {},
  ): StoredToken {
    const issued = tokenService.issue(NOW);
    const token: StoredToken = {
      id: randomUUID(),
      userId,
      tokenHash: issued.tokenHash,
      tokenType,
      familyId: null,
      expiresAt: new Date(NOW.getTime() + 60_000),
      usedAt: null,
      revokedAt: null,
      createdAt: NOW,
      ...overrides,
    };
    database.tokens.push(token);
    return token;
  }

  function seedRefresh(
    userId: string,
    overrides: Partial<StoredToken> = {},
  ): StoredToken {
    const token: StoredToken = {
      id: randomUUID(),
      userId,
      tokenHash: tokenService.issue(NOW).tokenHash,
      tokenType: 'REFRESH',
      familyId: randomUUID(),
      expiresAt: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
      usedAt: null,
      revokedAt: null,
      createdAt: NOW,
      ...overrides,
    };
    database.tokens.push(token);
    return token;
  }

  function tokenById(id: string): StoredToken {
    const token = database.tokens.find((entry) => entry.id === id);
    if (!token) {
      throw new Error('Token was not stored');
    }
    return token;
  }

  function userById(id: string): StoredUser {
    const user = database.users.find((entry) => entry.id === id);
    if (!user) {
      throw new Error('User was not stored');
    }
    return user;
  }

  function sentToken(): string {
    const rawToken = email.sendPasswordReset.mock.calls.at(-1)?.[0].rawToken as
      | string
      | undefined;
    expect(rawToken).toEqual(expect.any(String));
    return rawToken ?? '';
  }

  async function rejectedReset(
    rawToken: string,
    password: string,
  ): Promise<string> {
    try {
      await service.resetPassword(rawToken, password);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BadRequestException);
      return JSON.stringify((error as BadRequestException).getResponse());
    }
    throw new Error('Expected password reset to fail');
  }

  async function rejectedForgot(
    emailAddress: string,
    clientIp: string,
  ): Promise<HttpException> {
    try {
      await service.forgotPassword(emailAddress, clientIp);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(HttpException);
      return error as HttpException;
    }
    throw new Error('Expected forgot-password to be limited');
  }

  function loggedText(): string {
    return errorLog.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
  }
});

function contextFor(request: object): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as ExecutionContext;
}
