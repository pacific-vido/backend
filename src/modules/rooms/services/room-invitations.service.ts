import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  InvitationStatus,
  Prisma,
  RoomMemberRole,
} from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  lockInvitationRow,
  lockPendingRoomInvitations,
} from '../../../database/locks/invitation-lock.js';
import { lockRoomRow } from '../../../database/locks/room-lock.js';
import { lockUserRow } from '../../../database/locks/user-lock.js';
import { EmailService } from '../../email/email.service.js';
import { isUuid } from '../../auth/auth-ids.js';
import {
  isValidNormalizedEmail,
  normalizeEmail,
} from '../../auth/registration-policy.js';
import {
  INVITATION_EMAIL_FAILED_MESSAGE,
  INVITATION_EXISTS_MESSAGE,
  INVITATION_INVALID_MESSAGE,
  INVITATION_MEMBER_MESSAGE,
  INVITATION_NOT_FOUND_MESSAGE,
  INVITATION_OWNER_MESSAGE,
  INVITATION_RATE_LIMIT_MESSAGE,
  MEMBER_ROLE_INVALID_MESSAGE,
  assertActorEnabled,
  isInvitableRoomRole,
  type InvitableRoomRole,
} from '../policies/room-membership.policy.js';
import { RoomAccessService } from './room-access.service.js';
import { InvitationRateLimitService } from './invitation-rate-limit.service.js';
import {
  InvitationTokenService,
  isInvitationTokenFormat,
} from './invitation-token.service.js';
import type {
  RoomInvitationListResponse,
  RoomInvitationResponse,
} from '../types/room-invitation.types.js';
import {
  toRoomResponse,
  type RoomRecord,
  type RoomResponse,
  type RoomRole,
} from '../types/room.types.js';

const roomScalarSelect = {
  id: true,
  title: true,
  description: true,
  ownerId: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface CreatedInvitation {
  id: string;
  email: string;
  grantedRole: RoomMemberRole;
  status: InvitationStatus;
  expiresAt: Date;
  createdAt: Date;
  roomTitle: string;
  inviterDisplayName: string;
}

type AcceptResult =
  | { kind: 'room'; response: RoomResponse }
  | { kind: 'invalid' };

type RevokeResult = 'revoked' | 'missing';

@Injectable()
export class RoomInvitationsService {
  private readonly logger = new Logger(RoomInvitationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: RoomAccessService,
    private readonly tokens: InvitationTokenService,
    private readonly rateLimit: InvitationRateLimitService,
    private readonly email: EmailService,
  ) {}

  async list(
    actorId: string,
    roomId: string,
  ): Promise<RoomInvitationListResponse> {
    assertRoomId(roomId);
    try {
      await this.access.requireRoomOwner(roomId, actorId);
      const rows = await this.prisma.roomInvitation.findMany({
        where: {
          roomId,
          status: InvitationStatus.PENDING,
          expiresAt: { gt: new Date() },
        },
      });
      return {
        items: rows
          .map((row) => toInvitationResponse(row))
          .sort(compareInvitations),
      };
    } catch (error: unknown) {
      throw this.mapReadError(error);
    }
  }

  async create(
    actorId: string,
    roomId: string,
    input: { email: string; role: string },
  ): Promise<RoomInvitationResponse> {
    assertRoomId(roomId);
    const email = normalizeEmail(input.email);
    if (!isValidNormalizedEmail(email)) {
      throw new BadRequestException('email is invalid');
    }
    if (!isInvitableRoomRole(input.role)) {
      throw new BadRequestException(MEMBER_ROLE_INVALID_MESSAGE);
    }
    if (!this.rateLimit.tryConsume(actorId, new Date())) {
      throw new HttpException(
        INVITATION_RATE_LIMIT_MESSAGE,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const issued = this.tokens.issue();
    let created: CreatedInvitation;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await assertActorEnabled(tx, actorId);
        await lockRoomRow(tx, roomId);
        const access = await this.access.requireRoomOwner(roomId, actorId, tx);
        const actor = await tx.user.findUnique({
          where: { id: actorId },
          select: { id: true, email: true, displayName: true },
        });
        if (!actor) {
          throw new Error('Room owner record is missing');
        }
        if (normalizeEmail(actor.email) === email) {
          throw new ConflictException(INVITATION_OWNER_MESSAGE);
        }
        const invitee = await tx.user.findUnique({
          where: { email },
          select: { id: true },
        });
        if (invitee) {
          const membership = await tx.roomMember.findUnique({
            where: { roomId_userId: { roomId, userId: invitee.id } },
          });
          if (membership) {
            throw new ConflictException(INVITATION_MEMBER_MESSAGE);
          }
        }
        await lockPendingRoomInvitations(tx, roomId, email);
        const pending = await tx.roomInvitation.findFirst({
          where: {
            roomId,
            email,
            status: InvitationStatus.PENDING,
          },
        });
        if (pending && pending.expiresAt.getTime() > new Date().getTime()) {
          throw new ConflictException(INVITATION_EXISTS_MESSAGE);
        }
        if (pending) {
          await tx.roomInvitation.update({
            where: { id: pending.id },
            data: { status: InvitationStatus.EXPIRED },
          });
        }
        const row = await tx.roomInvitation.create({
          data: {
            roomId,
            email,
            invitedById: actorId,
            grantedRole: toStoredRole(input.role),
            status: InvitationStatus.PENDING,
            tokenHash: issued.tokenHash,
            expiresAt: issued.expiresAt,
          },
        });
        return {
          id: row.id,
          email: row.email,
          grantedRole: row.grantedRole,
          status: row.status,
          expiresAt: row.expiresAt,
          createdAt: row.createdAt,
          roomTitle: access.room.title,
          inviterDisplayName: actor.displayName,
        };
      });
    } catch (error: unknown) {
      if (isPendingInvitationConflict(error)) {
        throw new ConflictException(INVITATION_EXISTS_MESSAGE);
      }
      throw this.mapWriteError(error);
    }

    try {
      await this.email.sendRoomInvitation({
        to: created.email,
        inviterDisplayName: created.inviterDisplayName,
        roomTitle: created.roomTitle,
        grantedRole: memberRole(created.grantedRole),
        rawToken: issued.rawToken,
      });
    } catch (error: unknown) {
      this.logger.error(
        `Invitation email was not sent (${errorName(error)})`,
      );
      try {
        await this.revokeUnsent(actorId, roomId, created.id);
      } catch (revokeError: unknown) {
        this.logger.error(
          `Unsent invitation could not be withdrawn (${errorName(revokeError)})`,
        );
      }
      throw new ServiceUnavailableException(INVITATION_EMAIL_FAILED_MESSAGE);
    }
    return toInvitationResponse(created);
  }

  async revoke(
    actorId: string,
    roomId: string,
    invitationId: string,
  ): Promise<void> {
    assertRoomId(roomId);
    if (!isUuid(invitationId)) {
      throw new BadRequestException('invitationId must be a UUID');
    }
    try {
      const result = await this.prisma.$transaction((tx) =>
        this.revokePending(tx, actorId, roomId, invitationId),
      );
      if (result !== 'revoked') {
        throw new NotFoundException(INVITATION_NOT_FOUND_MESSAGE);
      }
    } catch (error: unknown) {
      throw this.mapWriteError(error);
    }
  }

  async accept(actorId: string, rawToken: string): Promise<RoomResponse> {
    if (!isInvitationTokenFormat(rawToken)) {
      throw new BadRequestException(INVITATION_INVALID_MESSAGE);
    }
    const tokenHash = this.tokens.hash(rawToken);
    try {
      const result = await this.prisma.$transaction((tx) =>
        this.acceptLocked(tx, actorId, tokenHash),
      );
      if (result.kind === 'invalid') {
        throw new BadRequestException(INVITATION_INVALID_MESSAGE);
      }
      return result.response;
    } catch (error: unknown) {
      throw this.mapWriteError(error);
    }
  }

  private async revokeUnsent(
    actorId: string,
    roomId: string,
    invitationId: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, actorId);
      await assertActorEnabled(tx, actorId);
      await lockRoomRow(tx, roomId);
      await lockInvitationRow(tx, invitationId);
      const invitation = await tx.roomInvitation.findUnique({
        where: { id: invitationId },
      });
      if (
        !invitation ||
        invitation.roomId !== roomId ||
        invitation.status !== InvitationStatus.PENDING
      ) {
        return;
      }
      await tx.roomInvitation.update({
        where: { id: invitation.id },
        data: {
          status: InvitationStatus.REVOKED,
          revokedAt: new Date(),
        },
      });
    });
  }

  private async revokePending(
    tx: Prisma.TransactionClient,
    actorId: string,
    roomId: string,
    invitationId: string,
  ): Promise<RevokeResult> {
    await lockUserRow(tx, actorId);
    await assertActorEnabled(tx, actorId);
    await lockRoomRow(tx, roomId);
    await this.access.requireRoomOwner(roomId, actorId, tx);
    const preview = await tx.roomInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!preview || preview.roomId !== roomId) {
      return 'missing';
    }
    await lockInvitationRow(tx, invitationId);
    const invitation = await tx.roomInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!invitation || invitation.roomId !== roomId) {
      return 'missing';
    }
    if (
      invitation.status === InvitationStatus.PENDING &&
      invitation.expiresAt.getTime() <= new Date().getTime()
    ) {
      await tx.roomInvitation.update({
        where: { id: invitation.id },
        data: { status: InvitationStatus.EXPIRED },
      });
      return 'missing';
    }
    if (invitation.status !== InvitationStatus.PENDING) {
      return 'missing';
    }
    await tx.roomInvitation.update({
      where: { id: invitation.id },
      data: {
        status: InvitationStatus.REVOKED,
        revokedAt: new Date(),
      },
    });
    return 'revoked';
  }

  private async acceptLocked(
    tx: Prisma.TransactionClient,
    actorId: string,
    tokenHash: string,
  ): Promise<AcceptResult> {
    await lockUserRow(tx, actorId);
    await assertActorEnabled(tx, actorId);
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: {
        id: true,
        email: true,
        emailVerifiedAt: true,
      },
    });
    if (!actor) {
      throw new Error('User record is missing');
    }
    const preview = await tx.roomInvitation.findUnique({
      where: { tokenHash },
    });
    if (!preview) {
      return { kind: 'invalid' };
    }
    await lockRoomRow(tx, preview.roomId);
    await lockInvitationRow(tx, preview.id);
    const invitation = await tx.roomInvitation.findUnique({
      where: { id: preview.id },
    });
    if (!invitation || invitation.tokenHash !== tokenHash) {
      return { kind: 'invalid' };
    }
    if (
      invitation.status === InvitationStatus.PENDING &&
      invitation.expiresAt.getTime() <= new Date().getTime()
    ) {
      await tx.roomInvitation.update({
        where: { id: invitation.id },
        data: { status: InvitationStatus.EXPIRED },
      });
      return { kind: 'invalid' };
    }
    if (
      invitation.status !== InvitationStatus.PENDING ||
      normalizeEmail(actor.email) !== invitation.email ||
      actor.emailVerifiedAt === null
    ) {
      return { kind: 'invalid' };
    }
    const room = await tx.room.findUnique({
      where: { id: invitation.roomId },
      select: roomScalarSelect,
    });
    if (!room || room.ownerId === actorId) {
      return { kind: 'invalid' };
    }
    const existing = await tx.roomMember.findUnique({
      where: {
        roomId_userId: { roomId: invitation.roomId, userId: actorId },
      },
    });
    const role = existing
      ? memberRole(existing.role)
      : await insertMember(
          tx,
          invitation.roomId,
          actorId,
          invitation.grantedRole,
        );
    const acceptedAt = new Date();
    await tx.roomInvitation.update({
      where: { id: invitation.id },
      data: {
        status: InvitationStatus.ACCEPTED,
        acceptedAt,
        acceptedById: actorId,
      },
    });
    const record: RoomRecord = {
      id: room.id,
      title: room.title,
      description: room.description,
      ownerId: room.ownerId,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
    };
    return {
      kind: 'room',
      response: toRoomResponse(record, role),
    };
  }

  private mapWriteError(error: unknown): Error {
    if (error instanceof HttpException) {
      return error;
    }
    this.logger.error(
      `Room invitation change was not stored (${errorName(error)})`,
    );
    return new InternalServerErrorException(
      'Room invitation could not be completed',
    );
  }

  private mapReadError(error: unknown): Error {
    if (error instanceof HttpException) {
      return error;
    }
    this.logger.error(
      `Room invitations could not be read (${errorName(error)})`,
    );
    return new InternalServerErrorException(
      'Room invitations could not be read',
    );
  }
}

async function insertMember(
  tx: Prisma.TransactionClient,
  roomId: string,
  userId: string,
  grantedRole: RoomMemberRole,
): Promise<Exclude<RoomRole, 'OWNER'>> {
  try {
    const created = await tx.roomMember.create({
      data: {
        roomId,
        userId,
        role: grantedRole,
      },
    });
    return memberRole(created.role);
  } catch (error: unknown) {
    if (!isUniqueConflict(error)) {
      throw error;
    }
    const existing = await tx.roomMember.findUnique({
      where: { roomId_userId: { roomId, userId } },
    });
    if (!existing) {
      throw error;
    }
    return memberRole(existing.role);
  }
}

function toInvitationResponse(row: {
  id: string;
  email: string;
  grantedRole: RoomMemberRole;
  expiresAt: Date;
  createdAt: Date;
}): RoomInvitationResponse {
  return {
    id: row.id,
    email: row.email,
    grantedRole: memberRole(row.grantedRole),
    status: 'PENDING',
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

function compareInvitations(
  left: RoomInvitationResponse,
  right: RoomInvitationResponse,
): number {
  const created =
    left.createdAt < right.createdAt
      ? -1
      : left.createdAt > right.createdAt
        ? 1
        : 0;
  if (created !== 0) {
    return created;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function memberRole(role: RoomMemberRole): InvitableRoomRole {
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

function isUniqueConflict(
  error: unknown,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

function conflictTarget(target: unknown): string {
  if (typeof target === 'string') {
    return target;
  }
  if (Array.isArray(target)) {
    return target.filter((item) => typeof item === 'string').join(',');
  }
  return '';
}

function isPendingInvitationConflict(error: unknown): boolean {
  if (!isUniqueConflict(error)) {
    return false;
  }
  const text = conflictTarget(error.meta?.target);
  return (
    text.includes('room_invitations_one_pending_key') ||
    (text.includes('roomId') && text.includes('email'))
  );
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
