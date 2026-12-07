import { randomUUID } from 'node:crypto';
import { Prisma } from '../../src/generated/prisma/client.js';
import {
  visibleMembers,
  visibleRooms,
  type RoomMemory,
  type RoomOverlay,
  type StoredRoomInvitation,
  type StoredRoomMember,
} from './in-memory-room-delegate.js';

interface MemberWhere {
  id?: string;
  roomId?: string;
  userId?: string;
  roomId_userId?: { roomId: string; userId: string };
}

interface MemberCreateData {
  id?: string;
  roomId: string;
  userId: string;
  role: 'EDITOR' | 'VIEWER';
  createdAt?: Date;
}

interface InvitationWhere {
  id?: string;
  roomId?: string;
  email?: string;
  tokenHash?: string;
  status?: InvitationStatusFilter;
  expiresAt?: { gt?: Date };
  AND?: InvitationWhere[];
}

type InvitationStatus = StoredRoomInvitation['status'];

type InvitationStatusFilter =
  | InvitationStatus
  | { in: InvitationStatus[] };

interface InvitationCreateData {
  id?: string;
  roomId: string;
  email: string;
  invitedById: string;
  grantedRole?: 'EDITOR' | 'VIEWER';
  status?: InvitationStatus;
  tokenHash: string;
  expiresAt: Date;
  acceptedAt?: Date | null;
  acceptedById?: string | null;
  revokedAt?: Date | null;
  createdAt?: Date;
}

interface InvitationUpdateData {
  status?: InvitationStatus;
  grantedRole?: 'EDITOR' | 'VIEWER';
  acceptedAt?: Date | null;
  acceptedById?: string | null;
  revokedAt?: Date | null;
  expiresAt?: Date;
}

export interface RoomMemberDelegate {
  findMany: (args?: {
    where?: MemberWhere;
  }) => Promise<StoredRoomMember[]>;
  findUnique: (args: {
    where: MemberWhere;
  }) => Promise<StoredRoomMember | null>;
  create: (args: { data: MemberCreateData }) => Promise<StoredRoomMember>;
  update: (args: {
    where: { id: string };
    data: { role: 'EDITOR' | 'VIEWER' };
  }) => Promise<StoredRoomMember>;
  delete: (args: { where: { id: string } }) => Promise<StoredRoomMember>;
}

export interface RoomInvitationDelegate {
  findMany: (args?: {
    where?: InvitationWhere;
  }) => Promise<StoredRoomInvitation[]>;
  findFirst: (args: {
    where: InvitationWhere;
  }) => Promise<StoredRoomInvitation | null>;
  findUnique: (args: {
    where: { id?: string; tokenHash?: string };
  }) => Promise<StoredRoomInvitation | null>;
  create: (args: {
    data: InvitationCreateData;
  }) => Promise<StoredRoomInvitation>;
  update: (args: {
    where: { id: string };
    data: InvitationUpdateData;
  }) => Promise<StoredRoomInvitation>;
  updateMany: (args: {
    where: InvitationWhere;
    data: InvitationUpdateData;
  }) => Promise<{ count: number }>;
}

export function createRoomMemberDelegate(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
): RoomMemberDelegate {
  return {
    findMany: async (args = {}) =>
      visibleMembers(memory, overlay)
        .filter((member) => memberMatches(member, args.where))
        .map((member) => cloneMember(member)),
    findUnique: async (args) => {
      const found = visibleMembers(memory, overlay).find((member) =>
        memberMatches(member, args.where),
      );
      return found ? cloneMember(found) : null;
    },
    create: async (args) => {
      const room = visibleRooms(memory, overlay).find(
        (entry) => entry.id === args.data.roomId,
      );
      if (!room) {
        throw new Error('room member room is missing');
      }
      if (room.ownerId === args.data.userId) {
        throw new Error('room owner cannot be a room member');
      }
      const members = visibleMembers(memory, overlay);
      if (
        members.some(
          (member) =>
            member.roomId === args.data.roomId &&
            member.userId === args.data.userId,
        )
      ) {
        throw uniqueConflict('RoomMember', 'room_members_room_id_user_id_key');
      }
      const member: StoredRoomMember = {
        id: args.data.id ?? randomUUID(),
        roomId: args.data.roomId,
        userId: args.data.userId,
        role: args.data.role,
        createdAt: args.data.createdAt ?? new Date(),
      };
      persistMember(memory, overlay, member);
      return cloneMember(member);
    },
    update: async (args) => {
      const current = visibleMembers(memory, overlay).find(
        (member) => member.id === args.where.id,
      );
      if (!current) {
        throw new Error('room member is missing');
      }
      const next: StoredRoomMember = {
        ...cloneMember(current),
        role: args.data.role,
      };
      persistMember(memory, overlay, next);
      return cloneMember(next);
    },
    delete: async (args) => {
      const current = visibleMembers(memory, overlay).find(
        (member) => member.id === args.where.id,
      );
      if (!current) {
        throw new Error('room member is missing');
      }
      forgetMember(memory, overlay, current.id);
      return cloneMember(current);
    },
  };
}

export function createRoomInvitationDelegate(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
): RoomInvitationDelegate {
  return {
    findMany: async (args = {}) =>
      visibleInvitations(memory, overlay)
        .filter((invitation) => invitationMatches(invitation, args.where))
        .map((invitation) => cloneInvitation(invitation)),
    findFirst: async (args) => {
      const found = visibleInvitations(memory, overlay).find((invitation) =>
        invitationMatches(invitation, args.where),
      );
      return found ? cloneInvitation(found) : null;
    },
    findUnique: async (args) => {
      const found = visibleInvitations(memory, overlay).find((invitation) => {
        if (args.where.id !== undefined && invitation.id !== args.where.id) {
          return false;
        }
        if (
          args.where.tokenHash !== undefined &&
          invitation.tokenHash !== args.where.tokenHash
        ) {
          return false;
        }
        return args.where.id !== undefined || args.where.tokenHash !== undefined;
      });
      return found ? cloneInvitation(found) : null;
    },
    create: async (args) => {
      if (consumeInvitationFailure(memory)) {
        throw new Error('invitation write failed');
      }
      const room = visibleRooms(memory, overlay).find(
        (entry) => entry.id === args.data.roomId,
      );
      if (!room) {
        throw new Error('invitation room is missing');
      }
      if (room.ownerId !== args.data.invitedById) {
        throw new Error('only the room owner can invite');
      }
      if (!/^[0-9a-f]{64}$/.test(args.data.tokenHash)) {
        throw new Error('invitation token hash is invalid');
      }
      const existing = visibleInvitations(memory, overlay);
      if (
        existing.some(
          (invitation) => invitation.tokenHash === args.data.tokenHash,
        )
      ) {
        throw uniqueConflict('RoomInvitation', 'token_hash');
      }
      const status = args.data.status ?? 'PENDING';
      if (
        status === 'PENDING' &&
        existing.some(
          (invitation) =>
            invitation.roomId === args.data.roomId &&
            invitation.email === args.data.email &&
            invitation.status === 'PENDING',
        )
      ) {
        throw uniqueConflict(
          'RoomInvitation',
          'room_invitations_one_pending_key',
        );
      }
      const createdAt = args.data.createdAt ?? new Date();
      if (args.data.expiresAt.getTime() <= createdAt.getTime()) {
        throw new Error('invitation expiry is not after creation');
      }
      const invitation: StoredRoomInvitation = {
        id: args.data.id ?? randomUUID(),
        roomId: args.data.roomId,
        email: args.data.email,
        invitedById: args.data.invitedById,
        grantedRole: args.data.grantedRole ?? 'VIEWER',
        status,
        tokenHash: args.data.tokenHash,
        expiresAt: new Date(args.data.expiresAt.getTime()),
        acceptedAt: args.data.acceptedAt ?? null,
        acceptedById: args.data.acceptedById ?? null,
        revokedAt: args.data.revokedAt ?? null,
        createdAt,
      };
      persistInvitation(memory, overlay, invitation);
      return cloneInvitation(invitation);
    },
    update: async (args) => {
      const current = visibleInvitations(memory, overlay).find(
        (invitation) => invitation.id === args.where.id,
      );
      if (!current) {
        throw new Error('invitation is missing');
      }
      const next = applyInvitationUpdate(current, args.data);
      persistInvitation(memory, overlay, next);
      return cloneInvitation(next);
    },
    updateMany: async (args) => {
      const matched = visibleInvitations(memory, overlay).filter((invitation) =>
        invitationMatches(invitation, args.where),
      );
      for (const invitation of matched) {
        persistInvitation(
          memory,
          overlay,
          applyInvitationUpdate(invitation, args.data),
        );
      }
      return { count: matched.length };
    },
  };
}

function persistMember(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
  member: StoredRoomMember,
): void {
  if (!overlay) {
    const index = memory.roomMembers.findIndex((entry) => entry.id === member.id);
    if (index >= 0) {
      memory.roomMembers[index] = member;
      return;
    }
    memory.roomMembers.push(member);
    return;
  }
  const createdIndex = overlay.newMembers.findIndex(
    (entry) => entry.id === member.id,
  );
  if (createdIndex >= 0) {
    overlay.newMembers[createdIndex] = member;
    return;
  }
  if (memory.roomMembers.some((entry) => entry.id === member.id)) {
    overlay.memberUpdates.set(member.id, member);
    return;
  }
  overlay.newMembers.push(member);
}

function forgetMember(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
  memberId: string,
): void {
  if (!overlay) {
    const index = memory.roomMembers.findIndex((entry) => entry.id === memberId);
    if (index >= 0) {
      memory.roomMembers.splice(index, 1);
    }
    return;
  }
  const createdIndex = overlay.newMembers.findIndex(
    (entry) => entry.id === memberId,
  );
  if (createdIndex >= 0) {
    overlay.newMembers.splice(createdIndex, 1);
  }
  overlay.memberUpdates.delete(memberId);
  overlay.deletedMemberIds.add(memberId);
}

function persistInvitation(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
  invitation: StoredRoomInvitation,
): void {
  if (!overlay) {
    const index = memory.roomInvitations.findIndex(
      (entry) => entry.id === invitation.id,
    );
    if (index >= 0) {
      memory.roomInvitations[index] = invitation;
      return;
    }
    memory.roomInvitations.push(invitation);
    return;
  }
  const createdIndex = overlay.newInvitations.findIndex(
    (entry) => entry.id === invitation.id,
  );
  if (createdIndex >= 0) {
    overlay.newInvitations[createdIndex] = invitation;
    return;
  }
  if (memory.roomInvitations.some((entry) => entry.id === invitation.id)) {
    overlay.invitationUpdates.set(invitation.id, invitation);
    return;
  }
  overlay.newInvitations.push(invitation);
}

export function visibleInvitations(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
): StoredRoomInvitation[] {
  const deletedRooms = overlay?.deletedRoomIds ?? new Set<string>();
  const updates =
    overlay?.invitationUpdates ?? new Map<string, StoredRoomInvitation>();
  const byId = new Map<string, StoredRoomInvitation>();
  for (const invitation of memory.roomInvitations) {
    if (!deletedRooms.has(invitation.roomId)) {
      byId.set(invitation.id, invitation);
    }
  }
  for (const invitation of updates.values()) {
    if (!deletedRooms.has(invitation.roomId)) {
      byId.set(invitation.id, invitation);
    }
  }
  for (const invitation of overlay?.newInvitations ?? []) {
    if (!deletedRooms.has(invitation.roomId)) {
      byId.set(invitation.id, updates.get(invitation.id) ?? invitation);
    }
  }
  return [...byId.values()].map((invitation) => cloneInvitation(invitation));
}

function consumeInvitationFailure(memory: RoomMemory): boolean {
  if (!memory.failNextInvitationWrite) {
    return false;
  }
  memory.failNextInvitationWrite = false;
  return true;
}

function memberMatches(
  member: StoredRoomMember,
  where: MemberWhere | undefined,
): boolean {
  if (where === undefined) {
    return true;
  }
  if (where.id !== undefined && member.id !== where.id) {
    return false;
  }
  if (where.roomId !== undefined && member.roomId !== where.roomId) {
    return false;
  }
  if (where.userId !== undefined && member.userId !== where.userId) {
    return false;
  }
  if (
    where.roomId_userId !== undefined &&
    (member.roomId !== where.roomId_userId.roomId ||
      member.userId !== where.roomId_userId.userId)
  ) {
    return false;
  }
  return true;
}

function invitationMatches(
  invitation: StoredRoomInvitation,
  where: InvitationWhere | undefined,
): boolean {
  if (where === undefined) {
    return true;
  }
  if (
    where.AND !== undefined &&
    !where.AND.every((entry) => invitationMatches(invitation, entry))
  ) {
    return false;
  }
  if (where.id !== undefined && invitation.id !== where.id) {
    return false;
  }
  if (where.roomId !== undefined && invitation.roomId !== where.roomId) {
    return false;
  }
  if (where.email !== undefined && invitation.email !== where.email) {
    return false;
  }
  if (
    where.tokenHash !== undefined &&
    invitation.tokenHash !== where.tokenHash
  ) {
    return false;
  }
  if (!statusMatches(invitation.status, where.status)) {
    return false;
  }
  if (
    where.expiresAt?.gt !== undefined &&
    invitation.expiresAt.getTime() <= where.expiresAt.gt.getTime()
  ) {
    return false;
  }
  return true;
}

function statusMatches(
  status: InvitationStatus,
  filter: InvitationStatusFilter | undefined,
): boolean {
  if (filter === undefined) {
    return true;
  }
  if (typeof filter === 'string') {
    return status === filter;
  }
  return filter.in.includes(status);
}

function applyInvitationUpdate(
  invitation: StoredRoomInvitation,
  data: InvitationUpdateData,
): StoredRoomInvitation {
  return {
    ...cloneInvitation(invitation),
    status: data.status ?? invitation.status,
    grantedRole: data.grantedRole ?? invitation.grantedRole,
    acceptedAt:
      data.acceptedAt === undefined
        ? cloneDate(invitation.acceptedAt)
        : cloneDate(data.acceptedAt),
    acceptedById:
      data.acceptedById === undefined
        ? invitation.acceptedById
        : data.acceptedById,
    revokedAt:
      data.revokedAt === undefined
        ? cloneDate(invitation.revokedAt)
        : cloneDate(data.revokedAt),
    expiresAt:
      data.expiresAt === undefined
        ? new Date(invitation.expiresAt.getTime())
        : new Date(data.expiresAt.getTime()),
  };
}

function cloneMember(member: StoredRoomMember): StoredRoomMember {
  return {
    ...member,
    createdAt: new Date(member.createdAt.getTime()),
  };
}

function cloneInvitation(
  invitation: StoredRoomInvitation,
): StoredRoomInvitation {
  return {
    ...invitation,
    expiresAt: new Date(invitation.expiresAt.getTime()),
    acceptedAt: cloneDate(invitation.acceptedAt),
    revokedAt: cloneDate(invitation.revokedAt),
    createdAt: new Date(invitation.createdAt.getTime()),
  };
}

function cloneDate(value: Date | null): Date | null {
  return value === null ? null : new Date(value.getTime());
}

function uniqueConflict(
  modelName: string,
  target: string,
): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the fields: (${target})`,
    {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: { modelName, target },
    },
  );
}
