import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  ROOM_FORBIDDEN_MESSAGE,
  ROOM_NOT_FOUND_MESSAGE,
  roomRoleFrom,
} from '../policies/room-access.policy.js';
import type { RoomRecord, RoomRole } from '../types/room.types.js';

export type RoomDb = PrismaService | Prisma.TransactionClient;

const roomScalarSelect = {
  id: true,
  title: true,
  description: true,
  ownerId: true,
  createdAt: true,
  updatedAt: true,
} as const;

export interface RoomAccess {
  room: RoomRecord;
  role: RoomRole;
}

@Injectable()
export class RoomAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async getRoomRole(
    roomId: string,
    actorId: string,
    db: RoomDb = this.prisma,
  ): Promise<RoomRole | null> {
    const access = await this.load(roomId, actorId, db);
    return access?.role ?? null;
  }

  async requireRoomAccess(
    roomId: string,
    actorId: string,
    db: RoomDb = this.prisma,
  ): Promise<RoomAccess> {
    const access = await this.load(roomId, actorId, db);
    if (!access) {
      throw new NotFoundException(ROOM_NOT_FOUND_MESSAGE);
    }
    return access;
  }

  async requireRoomRole(
    roomId: string,
    actorId: string,
    allowedRoles: readonly RoomRole[],
    db: RoomDb = this.prisma,
  ): Promise<RoomAccess> {
    const access = await this.requireRoomAccess(roomId, actorId, db);
    if (!allowedRoles.includes(access.role)) {
      throw new ForbiddenException(ROOM_FORBIDDEN_MESSAGE);
    }
    return access;
  }

  async requireRoomOwner(
    roomId: string,
    actorId: string,
    db: RoomDb = this.prisma,
  ): Promise<RoomAccess> {
    return this.requireRoomRole(roomId, actorId, ['OWNER'], db);
  }

  private async load(
    roomId: string,
    actorId: string,
    db: RoomDb,
  ): Promise<RoomAccess | null> {
    const room = await db.room.findUnique({
      where: { id: roomId },
      select: {
        ...roomScalarSelect,
        members: {
          where: { userId: actorId },
          select: { role: true },
          take: 1,
        },
      },
    });
    if (!room) {
      return null;
    }
    const role = roomRoleFrom(room.ownerId, actorId, room.members[0]?.role);
    if (!role) {
      return null;
    }
    return {
      role,
      room: {
        id: room.id,
        title: room.title,
        description: room.description,
        ownerId: room.ownerId,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
      },
    };
  }
}
