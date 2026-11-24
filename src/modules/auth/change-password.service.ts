import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthTokenType, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { isValidPassword } from './registration-policy.js';
import { AUTH_RATE_LIMIT_MESSAGE } from './session.constants.js';
import { AuthRateLimitService } from './services/auth-rate-limit.service.js';
import { PasswordService } from './services/password.service.js';

export const PASSWORD_CHANGED_MESSAGE =
  'Password changed successfully. Please sign in again.';

export const CURRENT_PASSWORD_REJECTED_MESSAGE =
  'Current password is incorrect.';

export const PASSWORD_UNCHANGED_MESSAGE =
  'New password must be different from the current password.';

export const PASSWORD_CHANGE_CONFLICT_MESSAGE =
  'Password could not be changed. Please sign in again.';

export const PASSWORD_CHANGE_FAILED_MESSAGE =
  'Password change could not be completed';

export interface ChangePasswordResponse {
  message: string;
}

type PasswordChangeOutcome = 'changed' | 'rejected' | 'conflict';

@Injectable()
export class ChangePasswordService {
  private readonly logger = new Logger(ChangePasswordService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly rateLimit: AuthRateLimitService,
  ) {}

  /**
   * Replaces the password of the signed-in user and revokes every refresh
   * family. The Argon2id hash is computed before the transaction. A concurrent
   * writer that already replaced password_hash is refused without a second write.
   * This method does not sign the user in.
   */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<ChangePasswordResponse> {
    const now = new Date();
    this.assertWithinRateLimit(userId, now);

    const account = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        passwordHash: true,
        disabledAt: true,
      },
    });
    if (!account || account.disabledAt !== null) {
      throw new UnauthorizedException();
    }

    const currentMatches = await this.passwordMatches(
      currentPassword,
      account.passwordHash,
    );
    if (!currentMatches) {
      throw new BadRequestException(CURRENT_PASSWORD_REJECTED_MESSAGE);
    }
    if (!isValidPassword(newPassword, account.email)) {
      throw new BadRequestException('password is invalid');
    }
    if (
      currentPassword === newPassword ||
      (await this.passwordMatches(newPassword, account.passwordHash))
    ) {
      throw new BadRequestException(PASSWORD_UNCHANGED_MESSAGE);
    }

    const passwordHash = await this.passwords.hash(newPassword);
    const expectedHash = account.passwordHash;
    let outcome: PasswordChangeOutcome;
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, account.id);
        const user = await tx.user.findUnique({
          where: { id: account.id },
          select: {
            id: true,
            passwordHash: true,
            disabledAt: true,
          },
        });
        if (!user || user.disabledAt !== null) {
          return 'rejected';
        }
        if (user.passwordHash !== expectedHash) {
          return 'conflict';
        }

        await tx.user.update({
          where: { id: user.id },
          data: { passwordHash },
        });
        await tx.authToken.updateMany({
          where: {
            userId: user.id,
            tokenType: AuthTokenType.REFRESH,
            revokedAt: null,
          },
          data: { revokedAt: now },
        });
        await tx.authToken.updateMany({
          where: {
            userId: user.id,
            tokenType: AuthTokenType.PASSWORD_RESET,
            usedAt: null,
          },
          data: { usedAt: now },
        });
        return 'changed';
      });
    } catch (error: unknown) {
      this.logger.error(`Password change was not stored (${errorName(error)})`);
      throw new InternalServerErrorException(PASSWORD_CHANGE_FAILED_MESSAGE);
    }

    if (outcome === 'rejected') {
      throw new UnauthorizedException();
    }
    if (outcome === 'conflict') {
      throw new ConflictException(PASSWORD_CHANGE_CONFLICT_MESSAGE);
    }
    return { message: PASSWORD_CHANGED_MESSAGE };
  }

  private assertWithinRateLimit(userId: string, now: Date): void {
    if (this.rateLimit.tryConsume('change-password', userId, now)) {
      return;
    }
    throw new HttpException(
      AUTH_RATE_LIMIT_MESSAGE,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private async passwordMatches(
    password: string,
    passwordHash: string,
  ): Promise<boolean> {
    try {
      return await this.passwords.verify(password, passwordHash);
    } catch (error: unknown) {
      this.logger.error(`Password verification failed (${errorName(error)})`);
      return false;
    }
  }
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

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
