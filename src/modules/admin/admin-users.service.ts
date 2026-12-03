import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AuthTokenType,
  GlobalRole,
  Prisma,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { lockGlobalAdminMutations } from '../../database/locks/global-role-lock.js';
import { lockUserRows } from '../../database/locks/user-lock.js';
import { isUuid } from '../auth/auth-ids.js';
import { toGlobalRole } from '../auth/authenticated-user.js';
import { logAdminEvent } from './admin-audit.js';
import {
  ADMIN_USER_LIMIT_DEFAULT,
  ADMIN_USER_LIMIT_MAX,
  ADMIN_USER_PAGE_DEFAULT,
  ADMIN_USER_SEARCH_MAX,
  ListUsersQueryDto,
} from './dto/list-users-query.dto.js';
import {
  canBecomeSuperAdmin,
  isActiveSuperAdmin,
  LAST_ACTIVE_SUPER_ADMIN_CODE,
  LAST_ACTIVE_SUPER_ADMIN_MESSAGE,
  SUPER_ADMIN_TARGET_NOT_ELIGIBLE_CODE,
  SUPER_ADMIN_TARGET_NOT_ELIGIBLE_MESSAGE,
} from './policies/admin-user.policy.js';
import type {
  AdminUserListResponse,
  AdminUserRecord,
  AdminUserResponse,
} from './types/admin-user.types.js';

const adminUserSelect = {
  id: true,
  email: true,
  displayName: true,
  globalRole: true,
  emailVerifiedAt: true,
  disabledAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

class ActorUnauthorizedError extends Error {
  constructor() {
    super('Actor is not an active account');
    this.name = 'ActorUnauthorizedError';
  }
}

class ActorForbiddenError extends Error {
  constructor() {
    super('Actor is not an active super administrator');
    this.name = 'ActorForbiddenError';
  }
}

class TargetNotFoundError extends Error {
  constructor() {
    super('User was not found');
    this.name = 'TargetNotFoundError';
  }
}

class LastActiveSuperAdminError extends Error {
  constructor() {
    super(LAST_ACTIVE_SUPER_ADMIN_MESSAGE);
    this.name = 'LastActiveSuperAdminError';
  }
}

class TargetNotEligibleError extends Error {
  constructor() {
    super(SUPER_ADMIN_TARGET_NOT_ELIGIBLE_MESSAGE);
    this.name = 'TargetNotEligibleError';
  }
}

type StatusOutcome =
  | { type: 'unchanged'; user: AdminUserRecord }
  | { type: 'disabled'; revokedRefreshCount: number; user: AdminUserRecord }
  | { type: 'enabled'; user: AdminUserRecord };

@Injectable()
export class AdminUsersService {
  private readonly logger = new Logger(AdminUsersService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list(query: ListUsersQueryDto): Promise<AdminUserListResponse> {
    const page = query.page ?? ADMIN_USER_PAGE_DEFAULT;
    const limit = query.limit ?? ADMIN_USER_LIMIT_DEFAULT;
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > ADMIN_USER_LIMIT_MAX
    ) {
      throw new BadRequestException('pagination is invalid');
    }
    const search = query.search?.trim();
    if (search !== undefined && search.length > ADMIN_USER_SEARCH_MAX) {
      throw new BadRequestException('search is too long');
    }
    if (query.role !== undefined && !toGlobalRole(query.role)) {
      throw new BadRequestException('role is invalid');
    }

    const where = buildListWhere({
      search: search && search.length > 0 ? search : undefined,
      role: query.role,
      status: query.status,
      emailVerified: query.emailVerified,
    });
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: adminUserSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    return {
      items: rows.map((row) => toAdminUserResponse(row)),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  }

  async getById(id: string): Promise<AdminUserResponse> {
    assertUserId(id);
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: adminUserSelect,
    });
    if (!user) {
      throw new NotFoundException('User was not found');
    }
    return toAdminUserResponse(user);
  }

  async updateRole(
    actorId: string,
    targetId: string,
    globalRole: GlobalRole,
  ): Promise<AdminUserResponse> {
    assertUserId(targetId);
    const outcome = await this.execute(
      actorId,
      targetId,
      async (tx, target) => {
        if (target.globalRole === globalRole) {
          return { type: 'unchanged' as const, user: target };
        }
        if (
          globalRole === GlobalRole.SUPER_ADMIN &&
          !canBecomeSuperAdmin(target)
        ) {
          throw new TargetNotEligibleError();
        }
        if (isActiveSuperAdmin(target)) {
          const active = await countActiveSuperAdmins(tx);
          if (active <= 1) {
            throw new LastActiveSuperAdminError();
          }
        }
        const previousRole = toGlobalRole(target.globalRole);
        if (!previousRole) {
          throw new Error('Stored global role is invalid');
        }
        await tx.user.update({
          where: { id: target.id },
          data: { globalRole },
        });
        const fresh = await readAdminUser(tx, target.id);
        return { type: 'role_changed' as const, previousRole, user: fresh };
      },
    );

    if (outcome.type === 'role_changed') {
      logAdminEvent(this.logger, {
        event: 'admin.user.role_changed',
        actorId,
        targetUserId: targetId,
        previousRole: outcome.previousRole,
        newRole: globalRole,
        timestamp: new Date().toISOString(),
      });
    }
    return toAdminUserResponse(outcome.user);
  }

  async updateStatus(
    actorId: string,
    targetId: string,
    disabled: boolean,
  ): Promise<AdminUserResponse> {
    assertUserId(targetId);
    const now = new Date();
    const outcome = await this.execute(
      actorId,
      targetId,
      async (tx, target) => {
        if (disabled) {
          return disableUser(tx, target, now);
        }
        if (target.disabledAt === null) {
          return { type: 'unchanged' as const, user: target };
        }
        await tx.user.update({
          where: { id: target.id },
          data: { disabledAt: null },
        });
        const fresh = await readAdminUser(tx, target.id);
        return { type: 'enabled' as const, user: fresh };
      },
    );

    if (outcome.type === 'disabled') {
      logAdminEvent(this.logger, {
        event: 'admin.user.disabled',
        actorId,
        targetUserId: targetId,
        revokedRefreshCount: outcome.revokedRefreshCount,
        timestamp: new Date().toISOString(),
      });
    }
    if (outcome.type === 'enabled') {
      logAdminEvent(this.logger, {
        event: 'admin.user.enabled',
        actorId,
        targetUserId: targetId,
        timestamp: new Date().toISOString(),
      });
    }
    return toAdminUserResponse(outcome.user);
  }

  private async execute<T>(
    actorId: string,
    targetId: string,
    work: (tx: Prisma.TransactionClient, target: AdminUserRecord) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockGlobalAdminMutations(tx);
        await lockUserRows(tx, [actorId, targetId]);
        const actor = await tx.user.findUnique({
          where: { id: actorId },
          select: {
            id: true,
            globalRole: true,
            disabledAt: true,
            emailVerifiedAt: true,
          },
        });
        if (!actor || actor.disabledAt !== null) {
          throw new ActorUnauthorizedError();
        }
        if (!isActiveSuperAdmin(actor)) {
          throw new ActorForbiddenError();
        }
        const target = await tx.user.findUnique({
          where: { id: targetId },
          select: adminUserSelect,
        });
        if (!target) {
          throw new TargetNotFoundError();
        }
        return work(tx, target);
      });
    } catch (error: unknown) {
      throw this.mapAdminError(error, actorId, targetId);
    }
  }

  private mapAdminError(
    error: unknown,
    actorId: string,
    targetUserId: string,
  ): Error {
    if (error instanceof ActorUnauthorizedError) {
      return new UnauthorizedException();
    }
    if (error instanceof ActorForbiddenError) {
      return new ForbiddenException();
    }
    if (error instanceof TargetNotFoundError) {
      return new NotFoundException('User was not found');
    }
    if (error instanceof LastActiveSuperAdminError) {
      logAdminEvent(this.logger, {
        event: 'admin.user.change_rejected',
        actorId,
        targetUserId,
        code: LAST_ACTIVE_SUPER_ADMIN_CODE,
        timestamp: new Date().toISOString(),
      });
      return adminConflict(
        LAST_ACTIVE_SUPER_ADMIN_CODE,
        LAST_ACTIVE_SUPER_ADMIN_MESSAGE,
      );
    }
    if (error instanceof TargetNotEligibleError) {
      logAdminEvent(this.logger, {
        event: 'admin.user.change_rejected',
        actorId,
        targetUserId,
        code: SUPER_ADMIN_TARGET_NOT_ELIGIBLE_CODE,
        timestamp: new Date().toISOString(),
      });
      return adminConflict(
        SUPER_ADMIN_TARGET_NOT_ELIGIBLE_CODE,
        SUPER_ADMIN_TARGET_NOT_ELIGIBLE_MESSAGE,
      );
    }
    this.logger.error(`Admin user change was not stored (${errorName(error)})`);
    return new InternalServerErrorException(
      'Admin user change could not be completed',
    );
  }
}

export function toAdminUserResponse(user: AdminUserRecord): AdminUserResponse {
  const globalRole = toGlobalRole(user.globalRole);
  if (!globalRole) {
    throw new InternalServerErrorException(
      'Admin user change could not be completed',
    );
  }
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    globalRole,
    emailVerified: user.emailVerifiedAt !== null,
    disabledAt: user.disabledAt ? user.disabledAt.toISOString() : null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

function assertUserId(id: string): void {
  if (!isUuid(id)) {
    throw new BadRequestException('id must be a UUID');
  }
}

function buildListWhere(query: {
  search?: string;
  role?: GlobalRole;
  status?: 'active' | 'disabled';
  emailVerified?: boolean;
}): Prisma.UserWhereInput {
  const filters: Prisma.UserWhereInput[] = [];
  if (query.search) {
    filters.push({
      OR: [
        { email: { contains: query.search, mode: 'insensitive' } },
        { displayName: { contains: query.search, mode: 'insensitive' } },
      ],
    });
  }
  if (query.role) {
    filters.push({ globalRole: query.role });
  }
  if (query.status === 'active') {
    filters.push({ disabledAt: null });
  } else if (query.status === 'disabled') {
    filters.push({ disabledAt: { not: null } });
  }
  if (query.emailVerified === true) {
    filters.push({ emailVerifiedAt: { not: null } });
  } else if (query.emailVerified === false) {
    filters.push({ emailVerifiedAt: null });
  }
  if (filters.length === 0) {
    return {};
  }
  return { AND: filters };
}

async function countActiveSuperAdmins(
  tx: Prisma.TransactionClient,
): Promise<number> {
  return tx.user.count({
    where: {
      globalRole: GlobalRole.SUPER_ADMIN,
      disabledAt: null,
      emailVerifiedAt: { not: null },
    },
  });
}

async function readAdminUser(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<AdminUserRecord> {
  const user = await tx.user.findUnique({
    where: { id },
    select: adminUserSelect,
  });
  if (!user) {
    throw new TargetNotFoundError();
  }
  return user;
}

async function disableUser(
  tx: Prisma.TransactionClient,
  target: AdminUserRecord,
  now: Date,
): Promise<StatusOutcome> {
  if (isActiveSuperAdmin(target)) {
    const active = await countActiveSuperAdmins(tx);
    if (active <= 1) {
      throw new LastActiveSuperAdminError();
    }
  }

  let changed = false;
  if (target.disabledAt === null) {
    await tx.user.update({
      where: { id: target.id },
      data: { disabledAt: now },
    });
    changed = true;
  }
  const revoked = await tx.authToken.updateMany({
    where: {
      userId: target.id,
      tokenType: AuthTokenType.REFRESH,
      revokedAt: null,
    },
    data: { revokedAt: now },
  });
  const fresh = await readAdminUser(tx, target.id);
  if (!changed) {
    return { type: 'unchanged', user: fresh };
  }
  return {
    type: 'disabled',
    revokedRefreshCount: revoked.count,
    user: fresh,
  };
}

function adminConflict(code: string, message: string): ConflictException {
  return new ConflictException({
    statusCode: 409,
    message,
    code,
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
