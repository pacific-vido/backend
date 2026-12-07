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
import {
  InvitationStatus,
  Prisma,
  RoomMemberRole,
} from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { lockRoomRow } from '../../../database/locks/room-lock.js';
import { lockUserRow } from '../../../database/locks/user-lock.js';
import { isUuid } from '../../auth/auth-ids.js';
import {
  MEMBER_ROLE_INVALID_MESSAGE,
  OWNER_CANNOT_BE_REMOVED_MESSAGE,
  OWNER_CANNOT_LEAVE_MESSAGE,
  OWNER_ROLE_CANNOT_CHANGE_MESSAGE,
  ROOM_MEMBER_NOT_FOUND_MESSAGE,
  assertActorEnabled,
  isInvitableRoomRole,
} from '../policies/room-membership.policy.js';
import {
  ROOM_NOT_FOUND_MESSAGE,
} from '../policies/room-access.policy.js';
import { RoomAccessService } from './room-access.service.js';
import type {
  RoomMemberListResponse,
  RoomMemberResponse,
} from '../types/room-member.types.js';
import type { RoomRole } from '../types/room.types.js';

const userNameSelect = {
  id: true,
  displayName: true,
  email: true,
} as const;

@Injectable()
export class RoomMembersService {
  private readonly logger = new Logger(RoomMembersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: RoomAccessService,
  ) {}

  async list(
    actorId: string,
    roomId: string,
  ): Promise<RoomMemberListResponse> {
    assertRoomId(roomId);
    try {
      const access = await this.access.requireRoomAccess(roomId, actorId);
      const [owner, members] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: access.room.ownerId },
          select: userNameSelect,
        }),
        this.prisma.roomMember.findMany({
          where: { roomId },
        }),
      ]);
      if (!owner) {
        throw new Error('Room owner record is missing');
      }
      const memberUsers =
        members.length === 0
          ? []
          : await this.prisma.user.findMany({
              where: {
                id: { in: members.map((member) => member.userId) },
              },
              select: userNameSelect,
            });
      const names = new Map(
        memberUsers.map((user) => [user.id, user.displayName]),
      );
      const items = members
        .filter((member) => member.userId !== access.room.ownerId)
        .map((member) => {
          const displayName = names.get(member.userId);
          if (displayName === undefined) {
            throw new Error('Room member user record is missing');
          }
          return toMember(
            member.userId,
            displayName,
            memberRole(member.role),
            member.createdAt,
          );
        })
        .sort(compareMembers);
      return {
        items: [
          toMember(
            owner.id,
            owner.displayName,
            'OWNER',
            access.room.createdAt,
          ),
          ...items,
        ],
      };
    } catch (error: unknown) {
      throw this.mapReadError(error);
    }
  }

  async updateRole(
    actorId: string,
    roomId: string,
    userId: string,
    role: string,
  ): Promise<RoomMemberResponse> {
    assertRoomId(roomId);
    assertUserId(userId);
    if (!isInvitableRoomRole(role)) {
      throw new BadRequestException(MEMBER_ROLE_INVALID_MESSAGE);
    }
    const nextRole = toStoredRole(role);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await assertActorEnabled(tx, actorId);
        await lockRoomRow(tx, roomId);
        const access = await this.access.requireRoomOwner(roomId, actorId, tx);
        if (userId === access.room.ownerId) {
          throw new ForbiddenException(OWNER_ROLE_CANNOT_CHANGE_MESSAGE);
        }
        const member = await tx.roomMember.findUnique({
          where: { roomId_userId: { roomId, userId } },
        });
        if (!member) {
          throw new NotFoundException(ROOM_MEMBER_NOT_FOUND_MESSAGE);
        }
        const stored =
          member.role === nextRole
            ? member
            : await tx.roomMember.update({
                where: { id: member.id },
                data: { role: nextRole },
              });
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: userNameSelect,
        });
        if (!user) {
          throw new Error('Room member user record is missing');
        }
        return toMember(
          user.id,
          user.displayName,
          memberRole(stored.role),
          stored.createdAt,
        );
      });
    } catch (error: unknown) {
      throw this.mapWriteError(error);
    }
  }

  async remove(
    actorId: string,
    roomId: string,
    userId: string,
  ): Promise<void> {
    assertRoomId(roomId);
    assertUserId(userId);
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await assertActorEnabled(tx, actorId);
        await lockRoomRow(tx, roomId);
        const access = await this.access.requireRoomOwner(roomId, actorId, tx);
        if (userId === access.room.ownerId) {
          throw new ForbiddenException(OWNER_CANNOT_BE_REMOVED_MESSAGE);
        }
        const member = await tx.roomMember.findUnique({
          where: { roomId_userId: { roomId, userId } },
        });
        if (!member) {
          throw new NotFoundException(ROOM_MEMBER_NOT_FOUND_MESSAGE);
        }
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: userNameSelect,
        });
        if (!user) {
          throw new Error('Room member user record is missing');
        }
        await tx.roomMember.delete({ where: { id: member.id } });
        await revokeMembershipInvitations(tx, roomId, user.email);
      });
    } catch (error: unknown) {
      throw this.mapWriteError(error);
    }
  }

  async leave(actorId: string, roomId: string): Promise<void> {
    assertRoomId(roomId);
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await assertActorEnabled(tx, actorId);
        await lockRoomRow(tx, roomId);
        const access = await this.access.requireRoomAccess(roomId, actorId, tx);
        if (access.role === 'OWNER') {
          throw new ForbiddenException(OWNER_CANNOT_LEAVE_MESSAGE);
        }
        const member = await tx.roomMember.findUnique({
          where: { roomId_userId: { roomId, userId: actorId } },
        });
        if (!member) {
          throw new NotFoundException(ROOM_NOT_FOUND_MESSAGE);
        }
        const user = await tx.user.findUnique({
          where: { id: actorId },
          select: userNameSelect,
        });
        if (!user) {
          throw new UnauthorizedException();
        }
        await tx.roomMember.delete({ where: { id: member.id } });
        await revokeMembershipInvitations(tx, roomId, user.email);
      });
    } catch (error: unknown) {
      throw this.mapWriteError(error);
    }
  }

  private mapWriteError(error: unknown): Error {
    if (error instanceof HttpException) {
      return error;
    }
    this.logger.error(
      `Room membership change was not stored (${errorName(error)})`,
    );
    return new InternalServerErrorException(
      'Room membership could not be changed',
    );
  }

  private mapReadError(error: unknown): Error {
    if (error instanceof HttpException) {
      return error;
    }
    this.logger.error(`Room members could not be read (${errorName(error)})`);
    return new InternalServerErrorException('Room members could not be read');
  }
}

async function revokeMembershipInvitations(
  tx: Prisma.TransactionClient,
  roomId: string,
  email: string,
): Promise<void> {
  await tx.roomInvitation.updateMany({
    where: {
      roomId,
      email,
      status: { in: [InvitationStatus.PENDING, InvitationStatus.ACCEPTED] },
    },
    data: {
      status: InvitationStatus.REVOKED,
      revokedAt: new Date(),
    },
  });
}

function toMember(
  userId: string,
  displayName: string,
  role: RoomRole,
  joinedAt: Date,
): RoomMemberResponse {
  return {
    userId,
    displayName,
    role,
    joinedAt: joinedAt.toISOString(),
  };
}

function compareMembers(
  left: RoomMemberResponse,
  right: RoomMemberResponse,
): number {
  const joined = left.joinedAt < right.joinedAt ? -1 : left.joinedAt > right.joinedAt ? 1 : 0;
  if (joined !== 0) {
    return joined;
  }
  return left.userId < right.userId ? -1 : left.userId > right.userId ? 1 : 0;
}

function memberRole(role: RoomMemberRole): Exclude<RoomRole, 'OWNER'> {
  if (role === RoomMemberRole.EDITOR) {
    return 'EDITOR';
  }
  if (role === RoomMemberRole.VIEWER) {
    return 'VIEWER';
  }
  throw new Error('Unsupported room member role');
}

function toStoredRole(role: string): RoomMemberRole {
  if (role === RoomMemberRole.EDITOR) {
    return RoomMemberRole.EDITOR;
  }
  if (role === RoomMemberRole.VIEWER) {
    return RoomMemberRole.VIEWER;
  }
  throw new BadRequestException(MEMBER_ROLE_INVALID_MESSAGE);
}

function assertRoomId(roomId: string): void {
  if (!isUuid(roomId)) {
    throw new BadRequestException('id must be a UUID');
  }
}

function assertUserId(userId: string): void {
  if (!isUuid(userId)) {
    throw new BadRequestException('userId must be a UUID');
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
