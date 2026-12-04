import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { lockRoomRow } from '../../database/locks/room-lock.js';
import { lockUserRow } from '../../database/locks/user-lock.js';
import { isUuid } from '../auth/auth-ids.js';
import {
  ROOM_LIMIT_DEFAULT,
  ROOM_LIMIT_MAX,
  ROOM_PAGE_DEFAULT,
  ROOM_SEARCH_MAX,
  ListRoomsQueryDto,
} from './dto/list-rooms-query.dto.js';
import {
  ROOM_FORBIDDEN_MESSAGE,
  ROOM_NOT_FOUND_MESSAGE,
  escapeLikePattern,
  isValidRoomDescription,
  isValidRoomTitle,
  normalizeRoomText,
  roomRoleFrom,
} from './policies/room-access.policy.js';
import { RoomAccessService } from './services/room-access.service.js';
import {
  isRoomListScope,
  toRoomResponse,
  type RoomListResponse,
  type RoomListScope,
  type RoomRecord,
  type RoomResponse,
  type RoomRole,
} from './types/room.types.js';

const roomScalarSelect = {
  id: true,
  title: true,
  description: true,
  ownerId: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface RoomWriteInput {
  title?: string;
  description?: string;
}

@Injectable()
export class RoomsService {
  private readonly logger = new Logger(RoomsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: RoomAccessService,
  ) {}

  async create(
    actorId: string,
    input: { title: string; description?: string },
  ): Promise<RoomResponse> {
    const title = normalizeRoomText(input.title);
    const description = normalizeRoomText(input.description ?? '');
    if (!isValidRoomTitle(title)) {
      throw new BadRequestException('title is invalid');
    }
    if (!isValidRoomDescription(description)) {
      throw new BadRequestException('description is invalid');
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await assertActorCanWrite(tx, actorId);
        const created = await tx.room.create({
          data: {
            ownerId: actorId,
            title,
            description,
          },
          select: roomScalarSelect,
        });
        return toRoomResponse(created, 'OWNER');
      });
    } catch (error: unknown) {
      throw this.mapWriteError(error);
    }
  }

  async list(
    actorId: string,
    query: ListRoomsQueryDto,
  ): Promise<RoomListResponse> {
    const page = query.page ?? ROOM_PAGE_DEFAULT;
    const limit = query.limit ?? ROOM_LIMIT_DEFAULT;
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > ROOM_LIMIT_MAX
    ) {
      throw new BadRequestException('pagination is invalid');
    }
    const search = query.search?.trim();
    if (search !== undefined && search.length > ROOM_SEARCH_MAX) {
      throw new BadRequestException('search is too long');
    }
    const scope = query.scope ?? 'all';
    if (!isRoomListScope(scope)) {
      throw new BadRequestException('scope is invalid');
    }

    const where = buildRoomListWhere(
      actorId,
      scope,
      search && search.length > 0 ? search : undefined,
    );
    try {
      const [rows, total] = await Promise.all([
        this.prisma.room.findMany({
          where,
          select: {
            ...roomScalarSelect,
            members: {
              where: { userId: actorId },
              select: { role: true },
              take: 1,
            },
          },
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        this.prisma.room.count({ where }),
      ]);
      return {
        items: rows.map((row) =>
          toRoomResponse(row, roleForListedRoom(row, actorId)),
        ),
        pagination: {
          page,
          limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / limit),
        },
      };
    } catch (error: unknown) {
      throw this.mapReadError(error);
    }
  }

  async getById(actorId: string, roomId: string): Promise<RoomResponse> {
    assertRoomId(roomId);
    try {
      const access = await this.access.requireRoomAccess(roomId, actorId);
      return toRoomResponse(access.room, access.role);
    } catch (error: unknown) {
      throw this.mapReadError(error);
    }
  }

  async update(
    actorId: string,
    roomId: string,
    input: RoomWriteInput,
  ): Promise<RoomResponse> {
    assertRoomId(roomId);
    const patch = normalizePatch(input);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await assertActorCanWrite(tx, actorId);
        await lockRoomRow(tx, roomId);
        const access = await this.access.requireRoomOwner(roomId, actorId, tx);
        const next = applyPatch(access.room, patch);
        if (
          next.title === access.room.title &&
          next.description === access.room.description
        ) {
          return toRoomResponse(access.room, 'OWNER');
        }
        const written = await tx.room.updateMany({
          where: { id: roomId, ownerId: actorId },
          data: {
            title: next.title,
            description: next.description,
          },
        });
        if (written.count !== 1) {
          throw await this.lostRoomWrite(tx, roomId, actorId);
        }
        const fresh = await tx.room.findUnique({
          where: { id: roomId },
          select: roomScalarSelect,
        });
        if (!fresh || fresh.ownerId !== actorId) {
          throw new NotFoundException(ROOM_NOT_FOUND_MESSAGE);
        }
        return toRoomResponse(fresh, 'OWNER');
      });
    } catch (error: unknown) {
      throw this.mapWriteError(error);
    }
  }

  async remove(actorId: string, roomId: string): Promise<void> {
    assertRoomId(roomId);
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await assertActorCanWrite(tx, actorId);
        await lockRoomRow(tx, roomId);
        await this.access.requireRoomOwner(roomId, actorId, tx);
        const deleted = await tx.room.deleteMany({
          where: { id: roomId, ownerId: actorId },
        });
        if (deleted.count !== 1) {
          throw await this.lostRoomWrite(tx, roomId, actorId);
        }
      });
    } catch (error: unknown) {
      throw this.mapWriteError(error);
    }
  }

  private async lostRoomWrite(
    tx: Prisma.TransactionClient,
    roomId: string,
    actorId: string,
  ): Promise<HttpException> {
    const role = await this.access.getRoomRole(roomId, actorId, tx);
    if (role === 'EDITOR' || role === 'VIEWER') {
      return new ForbiddenException(ROOM_FORBIDDEN_MESSAGE);
    }
    return new NotFoundException(ROOM_NOT_FOUND_MESSAGE);
  }

  private mapWriteError(error: unknown): Error {
    if (error instanceof HttpException) {
      return error;
    }
    this.logger.error(`Room change was not stored (${errorName(error)})`);
    return new InternalServerErrorException(
      'Room change could not be completed',
    );
  }

  private mapReadError(error: unknown): Error {
    if (error instanceof HttpException) {
      return error;
    }
    this.logger.error(`Room could not be read (${errorName(error)})`);
    return new InternalServerErrorException('Room could not be read');
  }
}

function assertRoomId(roomId: string): void {
  if (!isUuid(roomId)) {
    throw new BadRequestException('id must be a UUID');
  }
}

async function assertActorCanWrite(
  tx: Prisma.TransactionClient,
  actorId: string,
): Promise<void> {
  const actor = await tx.user.findUnique({
    where: { id: actorId },
    select: { id: true, disabledAt: true },
  });
  if (!actor || actor.disabledAt !== null) {
    throw new UnauthorizedException();
  }
}

function normalizePatch(input: RoomWriteInput): {
  title?: string;
  description?: string;
} {
  const title =
    input.title === undefined ? undefined : normalizeRoomText(input.title);
  const description =
    input.description === undefined
      ? undefined
      : normalizeRoomText(input.description);
  if (title === undefined && description === undefined) {
    throw new BadRequestException(
      'At least one of title or description is required',
    );
  }
  if (title !== undefined && !isValidRoomTitle(title)) {
    throw new BadRequestException('title is invalid');
  }
  if (description !== undefined && !isValidRoomDescription(description)) {
    throw new BadRequestException('description is invalid');
  }
  return { title, description };
}

function applyPatch(
  room: RoomRecord,
  patch: { title?: string; description?: string },
): { title: string; description: string } {
  return {
    title: patch.title ?? room.title,
    description: patch.description ?? room.description,
  };
}

function buildRoomListWhere(
  actorId: string,
  scope: RoomListScope,
  search: string | undefined,
): Prisma.RoomWhereInput {
  const filters: Prisma.RoomWhereInput[] = [scopeWhere(actorId, scope)];
  if (search) {
    filters.push({
      title: {
        contains: escapeLikePattern(search),
        mode: 'insensitive',
      },
    });
  }
  return { AND: filters };
}

function scopeWhere(
  actorId: string,
  scope: RoomListScope,
): Prisma.RoomWhereInput {
  if (scope === 'owned') {
    return { ownerId: actorId };
  }
  if (scope === 'shared') {
    return {
      AND: [
        { ownerId: { not: actorId } },
        { members: { some: { userId: actorId } } },
      ],
    };
  }
  return {
    OR: [
      { ownerId: actorId },
      { members: { some: { userId: actorId } } },
    ],
  };
}

function roleForListedRoom(
  room: RoomRecord & { members: Array<{ role: string }> },
  actorId: string,
): RoomRole {
  const role = roomRoleFrom(room.ownerId, actorId, room.members[0]?.role);
  if (!role) {
    throw new InternalServerErrorException('Room list could not be completed');
  }
  return role;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
