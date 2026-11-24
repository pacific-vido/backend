import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { AuthTokenType, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { EmailService } from '../email/email.service.js';
import {
  isValidNormalizedEmail,
  isValidPassword,
  normalizeEmail,
} from './registration-policy.js';
import { PasswordService } from './services/password.service.js';
import {
  PASSWORD_RESET_HOUR_MS,
  PASSWORD_RESET_MAX_PER_HOUR,
  PASSWORD_RESET_MIN_INTERVAL_MS,
  PasswordResetRateLimitService,
} from './services/password-reset-rate-limit.service.js';
import {
  PasswordResetTokenService,
  isPasswordResetTokenFormat,
} from './services/password-reset-token.service.js';
import { normalizeClientIp } from './services/resend-rate-limit.service.js';

export const FORGOT_PASSWORD_MESSAGE =
  'If an eligible account exists, password reset instructions will be sent.';

export const PASSWORD_RESET_SUCCESS_MESSAGE =
  'Password reset successfully. Please sign in again.';

export const PASSWORD_RESET_REJECTED_MESSAGE =
  'Password reset link is invalid or has expired.';

export const PASSWORD_RESET_RATE_LIMIT_MESSAGE =
  'Too many requests. Try again later.';

export interface ForgotPasswordResponse {
  message: string;
}

export interface PasswordResetResponse {
  message: string;
}

interface IssuedPasswordReset {
  tokenId: string;
  rawToken: string;
  email: string;
  displayName: string;
}

interface ResetTokenState {
  id: string;
  userId: string;
  tokenType: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly resetTokens: PasswordResetTokenService,
    private readonly emailService: EmailService,
    private readonly rateLimit: PasswordResetRateLimitService,
  ) {}

  async forgotPassword(
    emailInput: string,
    clientIp: string,
  ): Promise<ForgotPasswordResponse> {
    const email = normalizeEmail(emailInput);
    if (!isValidNormalizedEmail(email)) {
      throw new BadRequestException('email is invalid');
    }

    const now = new Date();
    if (!this.rateLimit.tryConsume(normalizeClientIp(clientIp), now)) {
      throw new HttpException(
        PASSWORD_RESET_RATE_LIMIT_MESSAGE,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    let issued: IssuedPasswordReset | undefined;
    try {
      issued = await this.issueReplacementReset(email, now);
    } catch (error: unknown) {
      this.logger.error(`Password reset was not stored (${errorName(error)})`);
      return { message: FORGOT_PASSWORD_MESSAGE };
    }

    if (!issued) {
      return { message: FORGOT_PASSWORD_MESSAGE };
    }

    try {
      const current = await this.prisma.authToken.findUnique({
        where: { id: issued.tokenId },
        select: { usedAt: true, revokedAt: true },
      });
      if (!current || current.usedAt !== null || current.revokedAt !== null) {
        return { message: FORGOT_PASSWORD_MESSAGE };
      }
      await this.emailService.sendPasswordReset({
        to: issued.email,
        displayName: issued.displayName,
        rawToken: issued.rawToken,
      });
    } catch (error: unknown) {
      this.logger.error(
        `Password reset email was not sent (${errorName(error)})`,
      );
    }

    return { message: FORGOT_PASSWORD_MESSAGE };
  }

  /**
   * Replaces the password when the secret is still unused, then revokes every
   * open refresh row. The HTTP error is raised after commit so a rejection
   * cannot roll back a password change. This method does not sign the user in.
   */
  async resetPassword(
    rawToken: string,
    newPassword: string,
  ): Promise<PasswordResetResponse> {
    if (!isPasswordResetTokenFormat(rawToken)) {
      throw new BadRequestException(PASSWORD_RESET_REJECTED_MESSAGE);
    }

    const tokenHash = this.resetTokens.hash(rawToken);
    const now = new Date();
    const located = await this.prisma.authToken.findUnique({
      where: { tokenHash },
      select: resetTokenSelect,
    });
    if (!located || !isActiveResetToken(located, now)) {
      throw new BadRequestException(PASSWORD_RESET_REJECTED_MESSAGE);
    }

    const account = await this.prisma.user.findUnique({
      where: { id: located.userId },
      select: { id: true, email: true, disabledAt: true },
    });
    if (!account || account.disabledAt !== null) {
      throw new BadRequestException(PASSWORD_RESET_REJECTED_MESSAGE);
    }
    if (!isValidPassword(newPassword, account.email)) {
      throw new BadRequestException('password is invalid');
    }

    const passwordHash = await this.passwords.hash(newPassword);
    let reset: boolean;
    try {
      reset = await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, account.id);
        await lockResetToken(tx, tokenHash);

        const token = await tx.authToken.findUnique({
          where: { tokenHash },
          select: resetTokenSelect,
        });
        if (!token || !isActiveResetToken(token, now)) {
          return false;
        }

        const user = await tx.user.findUnique({
          where: { id: token.userId },
          select: { id: true, disabledAt: true },
        });
        if (!user || user.disabledAt !== null || user.id !== account.id) {
          return false;
        }

        await tx.user.update({
          where: { id: user.id },
          data: { passwordHash },
        });
        await tx.authToken.update({
          where: { id: token.id },
          data: { usedAt: now },
        });
        await tx.authToken.updateMany({
          where: {
            userId: user.id,
            tokenType: AuthTokenType.PASSWORD_RESET,
            usedAt: null,
            id: { not: token.id },
          },
          data: { usedAt: now },
        });
        await tx.authToken.updateMany({
          where: {
            userId: user.id,
            tokenType: AuthTokenType.REFRESH,
            revokedAt: null,
          },
          data: { revokedAt: now },
        });
        return true;
      });
    } catch (error: unknown) {
      this.logger.error(`Password reset was not stored (${errorName(error)})`);
      throw new InternalServerErrorException(
        'Password reset could not be completed',
      );
    }

    if (!reset) {
      throw new BadRequestException(PASSWORD_RESET_REJECTED_MESSAGE);
    }

    return { message: PASSWORD_RESET_SUCCESS_MESSAGE };
  }

  private async issueReplacementReset(
    email: string,
    now: Date,
  ): Promise<IssuedPasswordReset | undefined> {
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
        existing.emailVerifiedAt === null ||
        existing.disabledAt !== null
      ) {
        return undefined;
      }

      await lockUserRow(tx, existing.id);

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
      if (!user || user.emailVerifiedAt === null || user.disabledAt !== null) {
        return undefined;
      }

      const recent = await tx.authToken.findMany({
        where: {
          userId: user.id,
          tokenType: AuthTokenType.PASSWORD_RESET,
          createdAt: { gt: new Date(now.getTime() - PASSWORD_RESET_HOUR_MS) },
        },
        select: { createdAt: true },
      });
      const cooldownStart = now.getTime() - PASSWORD_RESET_MIN_INTERVAL_MS;
      const withinCooldown = recent.some(
        (token) => token.createdAt.getTime() > cooldownStart,
      );
      if (withinCooldown || recent.length >= PASSWORD_RESET_MAX_PER_HOUR) {
        return undefined;
      }

      await tx.authToken.updateMany({
        where: {
          userId: user.id,
          tokenType: AuthTokenType.PASSWORD_RESET,
          usedAt: null,
        },
        data: { usedAt: now },
      });

      const created = this.resetTokens.issue(now);
      const stored = await tx.authToken.create({
        data: {
          userId: user.id,
          tokenHash: created.tokenHash,
          tokenType: AuthTokenType.PASSWORD_RESET,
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
}

const resetTokenSelect = {
  id: true,
  userId: true,
  tokenType: true,
  expiresAt: true,
  usedAt: true,
  revokedAt: true,
} as const;

function isActiveResetToken(token: ResetTokenState, now: Date): boolean {
  return (
    token.tokenType === AuthTokenType.PASSWORD_RESET &&
    token.usedAt === null &&
    token.revokedAt === null &&
    token.expiresAt.getTime() > now.getTime()
  );
}

async function lockUserRow(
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

async function lockResetToken(
  tx: Prisma.TransactionClient,
  tokenHash: string,
): Promise<void> {
  await tx.$queryRaw`
    -- lock:auth_token
    SELECT id
    FROM auth_tokens
    WHERE token_hash = ${tokenHash}
      AND token_type = CAST(${AuthTokenType.PASSWORD_RESET} AS "auth_token_type")
    FOR UPDATE
  `;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
