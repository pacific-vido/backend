import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import {
  AuthTokenType,
  GlobalRole,
  Prisma,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { EmailService } from '../email/email.service.js';
import {
  isValidDisplayName,
  isValidNormalizedEmail,
  isValidPassword,
  normalizeDisplayName,
  normalizeEmail,
} from './registration-policy.js';
import {
  EmailVerificationTokenService,
  isEmailVerificationTokenFormat,
} from './services/email-verification-token.service.js';
import { PasswordService } from './services/password.service.js';
import {
  RESEND_HOUR_MS,
  RESEND_MAX_PER_HOUR,
  RESEND_MIN_INTERVAL_MS,
  ResendRateLimitService,
  normalizeClientIp,
} from './services/resend-rate-limit.service.js';

export const REGISTRATION_ACCEPTED_MESSAGE =
  'Registration successful. Please verify your email.';

export const EMAIL_VERIFIED_MESSAGE = 'Email verified successfully.';

export const EMAIL_VERIFICATION_REJECTED_MESSAGE =
  'Verification link is invalid or has expired.';

export const RESEND_VERIFICATION_MESSAGE =
  'If the account requires verification, an email will be sent.';

export const RESEND_RATE_LIMIT_MESSAGE = 'Too many requests. Try again later.';

export interface RegistrationInput {
  displayName: string;
  email: string;
  password: string;
}

export interface RegistrationResponse {
  message: string;
}

export interface EmailVerifiedResponse {
  message: string;
}

export interface ResendVerificationResponse {
  message: string;
}

interface IssuedVerification {
  tokenId: string;
  rawToken: string;
  email: string;
  displayName: string;
}

interface VerificationTokenState {
  id: string;
  userId: string;
  tokenType: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}

class EmailAlreadyRegisteredError extends Error {
  constructor() {
    super('Email already registered');
    this.name = 'EmailAlreadyRegisteredError';
  }
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly verificationTokens: EmailVerificationTokenService,
    private readonly emailService: EmailService,
    private readonly resendRateLimit: ResendRateLimitService,
  ) {}

  async register(input: RegistrationInput): Promise<RegistrationResponse> {
    const email = normalizeEmail(input.email);
    const displayName = normalizeDisplayName(input.displayName);
    const password = input.password;

    if (!isValidDisplayName(displayName)) {
      throw new BadRequestException('displayName is invalid');
    }
    if (!isValidNormalizedEmail(email)) {
      throw new BadRequestException('email is invalid');
    }
    if (!isValidPassword(password, email)) {
      throw new BadRequestException('password is invalid');
    }

    const passwordHash = await this.passwords.hash(password);

    let rawToken: string;
    try {
      rawToken = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.user.findUnique({
          where: { email },
          select: { id: true },
        });
        if (existing) {
          throw new EmailAlreadyRegisteredError();
        }

        const user = await tx.user.create({
          data: {
            email,
            displayName,
            passwordHash,
            globalRole: GlobalRole.USER,
            emailVerifiedAt: null,
            disabledAt: null,
          },
          select: { id: true },
        });

        const issued = this.verificationTokens.issue();
        await tx.authToken.create({
          data: {
            userId: user.id,
            tokenHash: issued.tokenHash,
            tokenType: AuthTokenType.EMAIL_VERIFICATION,
            expiresAt: issued.expiresAt,
            usedAt: null,
            familyId: null,
            revokedAt: null,
          },
        });

        return issued.rawToken;
      });
    } catch (error: unknown) {
      if (
        error instanceof EmailAlreadyRegisteredError ||
        isUserEmailConflict(error)
      ) {
        return { message: REGISTRATION_ACCEPTED_MESSAGE };
      }
      this.logger.error(
        `Registration persistence failed (${errorName(error)})`,
      );
      throw new InternalServerErrorException(
        'Registration could not be completed',
      );
    }

    try {
      await this.emailService.sendEmailVerification({
        to: email,
        displayName,
        rawToken,
      });
    } catch (error: unknown) {
      this.logger.error(
        `Verification email was not sent (${errorName(error)})`,
      );
      return { message: REGISTRATION_ACCEPTED_MESSAGE };
    }

    return { message: REGISTRATION_ACCEPTED_MESSAGE };
  }

  async verifyEmail(rawToken: string): Promise<EmailVerifiedResponse> {
    if (!isEmailVerificationTokenFormat(rawToken)) {
      throw new BadRequestException(EMAIL_VERIFICATION_REJECTED_MESSAGE);
    }

    const tokenHash = this.verificationTokens.hash(rawToken);
    const now = new Date();
    const verified = await this.prisma.$transaction(async (tx) => {
      const located = await tx.authToken.findUnique({
        where: { tokenHash },
        select: verificationTokenSelect,
      });
      if (!located || !isActiveVerificationToken(located, now)) {
        return false;
      }

      await this.lockUserRow(tx, located.userId);
      await this.lockVerificationToken(tx, tokenHash);

      const token = await tx.authToken.findUnique({
        where: { tokenHash },
        select: verificationTokenSelect,
      });
      if (!token || !isActiveVerificationToken(token, now)) {
        return false;
      }

      const user = await tx.user.findUnique({
        where: { id: token.userId },
        select: { id: true, disabledAt: true },
      });
      if (!user || user.disabledAt !== null) {
        return false;
      }

      await tx.user.update({
        where: { id: user.id },
        data: { emailVerifiedAt: now },
      });
      await tx.authToken.update({
        where: { id: token.id },
        data: { usedAt: now },
      });
      await tx.authToken.updateMany({
        where: {
          userId: user.id,
          tokenType: AuthTokenType.EMAIL_VERIFICATION,
          usedAt: null,
          id: { not: token.id },
        },
        data: { usedAt: now },
      });
      return true;
    });

    if (!verified) {
      throw new BadRequestException(EMAIL_VERIFICATION_REJECTED_MESSAGE);
    }

    return { message: EMAIL_VERIFIED_MESSAGE };
  }

  async resendVerification(
    emailInput: string,
    clientIp: string,
  ): Promise<ResendVerificationResponse> {
    const email = normalizeEmail(emailInput);
    if (!isValidNormalizedEmail(email)) {
      throw new BadRequestException('email is invalid');
    }

    const now = new Date();
    if (!this.resendRateLimit.tryConsume(normalizeClientIp(clientIp), now)) {
      throw new HttpException(
        RESEND_RATE_LIMIT_MESSAGE,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    let issued: IssuedVerification | undefined;
    try {
      issued = await this.issueReplacementVerification(email, now);
    } catch (error: unknown) {
      this.logger.error(
        `Verification resend was not stored (${errorName(error)})`,
      );
      return { message: RESEND_VERIFICATION_MESSAGE };
    }

    if (!issued) {
      return { message: RESEND_VERIFICATION_MESSAGE };
    }

    try {
      const current = await this.prisma.authToken.findUnique({
        where: { id: issued.tokenId },
        select: { usedAt: true, revokedAt: true },
      });
      if (!current || current.usedAt !== null || current.revokedAt !== null) {
        return { message: RESEND_VERIFICATION_MESSAGE };
      }
      await this.emailService.sendEmailVerification({
        to: issued.email,
        displayName: issued.displayName,
        rawToken: issued.rawToken,
      });
    } catch (error: unknown) {
      this.logger.error(
        `Verification email was not sent (${errorName(error)})`,
      );
    }

    return { message: RESEND_VERIFICATION_MESSAGE };
  }

  private async issueReplacementVerification(
    email: string,
    now: Date,
  ): Promise<IssuedVerification | undefined> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUnique({
        where: { email },
        select: {
          id: true,
          emailVerifiedAt: true,
          disabledAt: true,
        },
      });
      if (
        !existing ||
        existing.emailVerifiedAt !== null ||
        existing.disabledAt !== null
      ) {
        return undefined;
      }

      await this.lockUserRow(tx, existing.id);

      const user = await tx.user.findUnique({
        where: { id: existing.id },
        select: {
          id: true,
          email: true,
          displayName: true,
          emailVerifiedAt: true,
          disabledAt: true,
        },
      });
      if (!user || user.emailVerifiedAt !== null || user.disabledAt !== null) {
        return undefined;
      }

      const recent = await tx.authToken.findMany({
        where: {
          userId: user.id,
          tokenType: AuthTokenType.EMAIL_VERIFICATION,
          createdAt: { gt: new Date(now.getTime() - RESEND_HOUR_MS) },
        },
        select: { createdAt: true },
      });
      const cooldownStart = now.getTime() - RESEND_MIN_INTERVAL_MS;
      const withinCooldown = recent.some(
        (token) => token.createdAt.getTime() > cooldownStart,
      );
      if (withinCooldown || recent.length >= RESEND_MAX_PER_HOUR) {
        return undefined;
      }

      await tx.authToken.updateMany({
        where: {
          userId: user.id,
          tokenType: AuthTokenType.EMAIL_VERIFICATION,
          usedAt: null,
        },
        data: { usedAt: now },
      });

      const created = this.verificationTokens.issue(now);
      const stored = await tx.authToken.create({
        data: {
          userId: user.id,
          tokenHash: created.tokenHash,
          tokenType: AuthTokenType.EMAIL_VERIFICATION,
          expiresAt: created.expiresAt,
          usedAt: null,
          familyId: null,
          revokedAt: null,
          createdAt: now,
        },
        select: { id: true },
      });

      return {
        tokenId: stored.id,
        rawToken: created.rawToken,
        email: user.email,
        displayName: user.displayName,
      };
    });
  }

  private async lockUserRow(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<void> {
    await tx.$queryRaw`
      -- lock:user
      SELECT id
      FROM users
      WHERE id = CAST(${userId} AS uuid)
      FOR UPDATE
    `;
  }

  private async lockVerificationToken(
    tx: Prisma.TransactionClient,
    tokenHash: string,
  ): Promise<void> {
    await tx.$queryRaw`
      -- lock:auth_token
      SELECT id
      FROM auth_tokens
      WHERE token_hash = ${tokenHash}
        AND token_type = CAST(${AuthTokenType.EMAIL_VERIFICATION} AS "auth_token_type")
      FOR UPDATE
    `;
  }
}

const verificationTokenSelect = {
  id: true,
  userId: true,
  tokenType: true,
  expiresAt: true,
  usedAt: true,
  revokedAt: true,
} as const;

function isActiveVerificationToken(
  token: VerificationTokenState,
  now: Date,
): boolean {
  return (
    token.tokenType === AuthTokenType.EMAIL_VERIFICATION &&
    token.usedAt === null &&
    token.revokedAt === null &&
    token.expiresAt.getTime() > now.getTime()
  );
}

function isUserEmailConflict(error: unknown): boolean {
  const known = findCause(
    error,
    (value): value is Prisma.PrismaClientKnownRequestError =>
      value instanceof Prisma.PrismaClientKnownRequestError,
  );
  if (known?.code !== 'P2002') {
    return false;
  }

  const target = known.meta?.target;
  if (typeof target === 'string') {
    return target === 'email' || target.includes('users_email');
  }
  if (Array.isArray(target)) {
    return target.some(
      (entry) => entry === 'email' || entry === 'users_email_key',
    );
  }
  return known.meta?.modelName === 'User';
}

function findCause<T>(
  error: unknown,
  predicate: (value: unknown) => value is T,
): T | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    if (predicate(current)) {
      return current;
    }
    if (typeof current !== 'object') {
      return undefined;
    }
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
