import { Injectable, Logger } from '@nestjs/common';
import { GlobalRole } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { lockGlobalAdminMutations } from '../../database/locks/global-role-lock.js';
import { lockUserRow } from '../../database/locks/user-lock.js';
import { isUuid } from '../auth/auth-ids.js';
import { logAdminEvent } from './admin-audit.js';
import { BootstrapSuperAdminError } from './bootstrap-super-admin.error.js';

export type BootstrapSuperAdminResult =
  | { status: 'promoted'; userId: string }
  | { status: 'unchanged'; userId: string };

@Injectable()
export class BootstrapSuperAdminService {
  private readonly logger = new Logger(BootstrapSuperAdminService.name);

  constructor(private readonly prisma: PrismaService) {}

  async promote(userId: string): Promise<BootstrapSuperAdminResult> {
    if (!isUuid(userId)) {
      throw new BootstrapSuperAdminError('user-id must be a UUID');
    }

    let result: BootstrapSuperAdminResult;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        await lockGlobalAdminMutations(tx);
        await lockUserRow(tx, userId);
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            globalRole: true,
            disabledAt: true,
            emailVerifiedAt: true,
          },
        });
        if (!user) {
          throw new BootstrapSuperAdminError('User was not found');
        }
        if (user.disabledAt !== null) {
          throw new BootstrapSuperAdminError('User is disabled');
        }
        if (user.emailVerifiedAt === null) {
          throw new BootstrapSuperAdminError('User email is not verified');
        }
        const others = await tx.user.count({
          where: {
            globalRole: GlobalRole.SUPER_ADMIN,
            id: { not: user.id },
          },
        });
        if (others > 0) {
          throw new BootstrapSuperAdminError(
            'A super administrator already exists',
          );
        }
        if (user.globalRole === GlobalRole.SUPER_ADMIN) {
          return { status: 'unchanged' as const, userId: user.id };
        }
        await tx.user.update({
          where: { id: user.id },
          data: { globalRole: GlobalRole.SUPER_ADMIN },
        });
        return { status: 'promoted' as const, userId: user.id };
      });
    } catch (error: unknown) {
      if (error instanceof BootstrapSuperAdminError) {
        throw error;
      }
      this.logger.error(`Bootstrap was not stored (${errorName(error)})`);
      throw new BootstrapSuperAdminError('Bootstrap could not be completed');
    }

    if (result.status === 'promoted') {
      logAdminEvent(this.logger, {
        event: 'admin.bootstrap.completed',
        targetUserId: result.userId,
        timestamp: new Date().toISOString(),
      });
    }
    return result;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
