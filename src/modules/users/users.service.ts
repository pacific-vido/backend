import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import {
  toGlobalRole,
  toPublicUserProfile,
  type PublicUserProfile,
} from '../auth/authenticated-user.js';
import {
  isValidDisplayName,
  normalizeDisplayName,
} from '../auth/registration-policy.js';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Renames the signed-in user. The id is the subject already checked by
   * JwtAuthGuard. Only displayName is written.
   */
  async updateDisplayName(
    userId: string,
    displayName: string,
  ): Promise<PublicUserProfile> {
    const normalized = normalizeDisplayName(displayName);
    if (!isValidDisplayName(normalized)) {
      throw new BadRequestException('displayName is invalid');
    }

    let updated: PublicUserProfile | undefined;
    try {
      updated = await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, userId);
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            email: true,
            globalRole: true,
            emailVerifiedAt: true,
            disabledAt: true,
          },
        });
        if (!user || user.disabledAt !== null) {
          return undefined;
        }
        const role = toGlobalRole(user.globalRole);
        if (!role) {
          return undefined;
        }
        const saved = await tx.user.update({
          where: { id: user.id },
          data: { displayName: normalized },
          select: {
            id: true,
            email: true,
            displayName: true,
            emailVerifiedAt: true,
          },
        });
        return toPublicUserProfile({
          id: saved.id,
          email: saved.email,
          displayName: saved.displayName,
          globalRole: role,
          emailVerified: saved.emailVerifiedAt !== null,
        });
      });
    } catch (error: unknown) {
      this.logger.error(`Profile update was not stored (${errorName(error)})`);
      throw new InternalServerErrorException(
        'Profile update could not be completed',
      );
    }

    if (!updated) {
      throw new UnauthorizedException();
    }
    return updated;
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
