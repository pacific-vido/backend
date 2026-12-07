import { randomUUID } from 'node:crypto';

export interface StoredRoom {
  id: string;
  ownerId: string;
  title: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredRoomMember {
  id: string;
  roomId: string;
  userId: string;
  role: 'EDITOR' | 'VIEWER';
  createdAt: Date;
}

export interface StoredRoomInvitation {
  id: string;
  roomId: string;
  email: string;
  invitedById: string;
  grantedRole: 'EDITOR' | 'VIEWER';
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  tokenHash: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  acceptedById: string | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface RoomMemory {
  rooms: StoredRoom[];
  roomMembers: StoredRoomMember[];
  roomInvitations: StoredRoomInvitation[];
  failNextRoomWrite: boolean;
  missNextRoomWrite: boolean;
  failNextInvitationWrite: boolean;
  roomWriteCount: number;
}

export interface RoomOverlay {
  newRooms: StoredRoom[];
  roomUpdates: Map<string, StoredRoom>;
  deletedRoomIds: Set<string>;
  newMembers: StoredRoomMember[];
  deletedMemberIds: Set<string>;
  memberUpdates: Map<string, StoredRoomMember>;
  newInvitations: StoredRoomInvitation[];
  invitationUpdates: Map<string, StoredRoomInvitation>;
}

interface RoomTextFilter {
  contains: string;
  mode?: 'insensitive' | 'default';
}

interface RoomWhere {
  id?: string;
  ownerId?: string | { not: string };
  title?: RoomTextFilter;
  AND?: RoomWhere[];
  OR?: RoomWhere[];
  members?: { some: { userId: string } };
}

interface RoomOrder {
  updatedAt?: 'asc' | 'desc';
  id?: 'asc' | 'desc';
}

interface MemberSelect {
  where?: { userId?: string };
  select?: { role?: boolean };
  take?: number;
}

interface RoomSelect {
  members?: MemberSelect;
}

interface RoomQuery {
  where?: RoomWhere;
  orderBy?: RoomOrder[];
  skip?: number;
  take?: number;
  select?: RoomSelect;
}

interface RoomCreateData {
  id?: string;
  ownerId: string;
  title: string;
  description?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface RoomDelegate {
  findUnique: (args: RoomQuery) => Promise<Record<string, unknown> | null>;
  findMany: (args?: RoomQuery) => Promise<Record<string, unknown>[]>;
  count: (args?: { where?: RoomWhere }) => Promise<number>;
  create: (args: {
    data: RoomCreateData;
    select?: RoomSelect;
  }) => Promise<Record<string, unknown>>;
  updateMany: (args: {
    where: RoomWhere;
    data: { title?: string; description?: string };
  }) => Promise<{ count: number }>;
  deleteMany: (args: { where: RoomWhere }) => Promise<{ count: number }>;
}

export function emptyRoomOverlay(): RoomOverlay {
  return {
    newRooms: [],
    roomUpdates: new Map<string, StoredRoom>(),
    deletedRoomIds: new Set<string>(),
    newMembers: [],
    deletedMemberIds: new Set<string>(),
    memberUpdates: new Map<string, StoredRoomMember>(),
    newInvitations: [],
    invitationUpdates: new Map<string, StoredRoomInvitation>(),
  };
}

export function commitRoomOverlay(
  memory: RoomMemory,
  overlay: RoomOverlay,
): void {
  for (const id of overlay.deletedRoomIds) {
    removeRoom(memory, id);
  }
  for (const room of overlay.roomUpdates.values()) {
    if (overlay.deletedRoomIds.has(room.id)) {
      continue;
    }
    const index = memory.rooms.findIndex((entry) => entry.id === room.id);
    if (index >= 0) {
      memory.rooms[index] = room;
    }
  }
  for (const room of overlay.newRooms) {
    if (!overlay.deletedRoomIds.has(room.id)) {
      memory.rooms.push(room);
    }
  }
  for (const id of overlay.deletedMemberIds) {
    const index = memory.roomMembers.findIndex((entry) => entry.id === id);
    if (index >= 0) {
      memory.roomMembers.splice(index, 1);
    }
  }
  for (const member of overlay.memberUpdates.values()) {
    if (
      overlay.deletedMemberIds.has(member.id) ||
      overlay.deletedRoomIds.has(member.roomId)
    ) {
      continue;
    }
    const index = memory.roomMembers.findIndex((entry) => entry.id === member.id);
    if (index >= 0) {
      memory.roomMembers[index] = member;
    }
  }
  memory.roomMembers.push(
    ...overlay.newMembers.filter(
      (member) =>
        !overlay.deletedRoomIds.has(member.roomId) &&
        !overlay.deletedMemberIds.has(member.id),
    ),
  );
  for (const invitation of overlay.invitationUpdates.values()) {
    if (overlay.deletedRoomIds.has(invitation.roomId)) {
      continue;
    }
    const index = memory.roomInvitations.findIndex(
      (entry) => entry.id === invitation.id,
    );
    if (index >= 0) {
      memory.roomInvitations[index] = invitation;
    }
  }
  memory.roomInvitations.push(
    ...overlay.newInvitations.filter(
      (invitation) => !overlay.deletedRoomIds.has(invitation.roomId),
    ),
  );
}

/**
 * In-process stand-in for Prisma room queries. LIKE metacharacters in
 * `contains` follow PostgreSQL's default backslash escape so a missing
 * escape in the service matches every title. It does not execute SQL.
 */
export function createRoomDelegate(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
): RoomDelegate {
  return {
    findUnique: async (args) => {
      const found = visibleRooms(memory, overlay).find((room) =>
        roomMatches(room, visibleMembers(memory, overlay), args.where),
      );
      return found
        ? projectRoom(found, visibleMembers(memory, overlay), args.select)
        : null;
    },
    findMany: async (args = {}) => {
      const members = visibleMembers(memory, overlay);
      const matched = visibleRooms(memory, overlay).filter((room) =>
        roomMatches(room, members, args.where),
      );
      if (args.orderBy && args.orderBy.length > 0) {
        matched.sort((left, right) => compareRooms(args.orderBy ?? [], left, right));
      }
      const skip = args.skip ?? 0;
      const take = args.take ?? matched.length;
      return matched
        .slice(skip, skip + take)
        .map((room) => projectRoom(room, members, args.select));
    },
    count: async (args = {}) => {
      const members = visibleMembers(memory, overlay);
      return visibleRooms(memory, overlay).filter((room) =>
        roomMatches(room, members, args.where),
      ).length;
    },
    create: async (args) => {
      if (consumeFailure(memory)) {
        throw new Error('room write failed');
      }
      const now = new Date();
      const room: StoredRoom = {
        id: args.data.id ?? randomUUID(),
        ownerId: args.data.ownerId,
        title: args.data.title,
        description: args.data.description ?? '',
        createdAt: args.data.createdAt ?? now,
        updatedAt: args.data.updatedAt ?? now,
      };
      memory.roomWriteCount += 1;
      if (overlay) {
        overlay.newRooms.push(room);
      } else {
        memory.rooms.push(room);
      }
      return projectRoom(room, visibleMembers(memory, overlay), args.select);
    },
    updateMany: async (args) => {
      if (consumeFailure(memory)) {
        throw new Error('room write failed');
      }
      if (consumeMiss(memory)) {
        return { count: 0 };
      }
      const members = visibleMembers(memory, overlay);
      const matched = visibleRooms(memory, overlay).filter((room) =>
        roomMatches(room, members, args.where),
      );
      const now = new Date();
      for (const room of matched) {
        const next: StoredRoom = {
          ...cloneRoom(room),
          title: args.data.title ?? room.title,
          description: args.data.description ?? room.description,
          updatedAt: now,
        };
        storeRoom(memory, overlay, next);
      }
      if (matched.length > 0) {
        memory.roomWriteCount += 1;
      }
      return { count: matched.length };
    },
    deleteMany: async (args) => {
      if (consumeFailure(memory)) {
        throw new Error('room write failed');
      }
      if (consumeMiss(memory)) {
        return { count: 0 };
      }
      const members = visibleMembers(memory, overlay);
      const matched = visibleRooms(memory, overlay).filter((room) =>
        roomMatches(room, members, args.where),
      );
      for (const room of matched) {
        deleteRoom(memory, overlay, room.id);
      }
      if (matched.length > 0) {
        memory.roomWriteCount += 1;
      }
      return { count: matched.length };
    },
  };
}

function consumeFailure(memory: RoomMemory): boolean {
  if (!memory.failNextRoomWrite) {
    return false;
  }
  memory.failNextRoomWrite = false;
  return true;
}

function consumeMiss(memory: RoomMemory): boolean {
  if (!memory.missNextRoomWrite) {
    return false;
  }
  memory.missNextRoomWrite = false;
  return true;
}

export function visibleRooms(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
): StoredRoom[] {
  if (!overlay) {
    return memory.rooms.map((room) => cloneRoom(room));
  }
  const byId = new Map<string, StoredRoom>();
  for (const room of memory.rooms) {
    if (!overlay.deletedRoomIds.has(room.id)) {
      byId.set(room.id, room);
    }
  }
  for (const room of overlay.roomUpdates.values()) {
    if (!overlay.deletedRoomIds.has(room.id)) {
      byId.set(room.id, room);
    }
  }
  for (const room of overlay.newRooms) {
    if (!overlay.deletedRoomIds.has(room.id)) {
      byId.set(room.id, room);
    }
  }
  return [...byId.values()].map((room) => cloneRoom(room));
}

export function visibleMembers(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
): StoredRoomMember[] {
  const deletedRooms = overlay?.deletedRoomIds ?? new Set<string>();
  const deletedMembers = overlay?.deletedMemberIds ?? new Set<string>();
  const updates = overlay?.memberUpdates ?? new Map<string, StoredRoomMember>();
  const combined = [...memory.roomMembers, ...(overlay?.newMembers ?? [])];
  return combined
    .map((member) => updates.get(member.id) ?? member)
    .filter(
      (member) =>
        !deletedMembers.has(member.id) && !deletedRooms.has(member.roomId),
    );
}

function storeRoom(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
  room: StoredRoom,
): void {
  if (!overlay) {
    const index = memory.rooms.findIndex((entry) => entry.id === room.id);
    if (index >= 0) {
      memory.rooms[index] = room;
    }
    return;
  }
  const createdIndex = overlay.newRooms.findIndex(
    (entry) => entry.id === room.id,
  );
  if (createdIndex >= 0) {
    overlay.newRooms[createdIndex] = room;
    return;
  }
  overlay.roomUpdates.set(room.id, room);
}

function deleteRoom(
  memory: RoomMemory,
  overlay: RoomOverlay | null,
  roomId: string,
): void {
  if (!overlay) {
    removeRoom(memory, roomId);
    return;
  }
  const createdIndex = overlay.newRooms.findIndex(
    (entry) => entry.id === roomId,
  );
  if (createdIndex >= 0) {
    overlay.newRooms.splice(createdIndex, 1);
  }
  overlay.roomUpdates.delete(roomId);
  overlay.deletedRoomIds.add(roomId);
}

function removeRoom(memory: RoomMemory, roomId: string): void {
  const index = memory.rooms.findIndex((entry) => entry.id === roomId);
  if (index >= 0) {
    memory.rooms.splice(index, 1);
  }
  for (let cursor = memory.roomMembers.length - 1; cursor >= 0; cursor -= 1) {
    if (memory.roomMembers[cursor]?.roomId === roomId) {
      memory.roomMembers.splice(cursor, 1);
    }
  }
  for (
    let cursor = memory.roomInvitations.length - 1;
    cursor >= 0;
    cursor -= 1
  ) {
    if (memory.roomInvitations[cursor]?.roomId === roomId) {
      memory.roomInvitations.splice(cursor, 1);
    }
  }
}

function projectRoom(
  room: StoredRoom,
  members: StoredRoomMember[],
  select: RoomSelect | undefined,
): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    id: room.id,
    ownerId: room.ownerId,
    title: room.title,
    description: room.description,
    createdAt: new Date(room.createdAt.getTime()),
    updatedAt: new Date(room.updatedAt.getTime()),
  };
  if (select?.members) {
    const userId = select.members.where?.userId;
    const matched = members.filter(
      (member) =>
        member.roomId === room.id &&
        (userId === undefined || member.userId === userId),
    );
    const take = select.members.take ?? matched.length;
    projected.members = matched.slice(0, take).map((member) => ({
      role: member.role,
    }));
  }
  return projected;
}

function roomMatches(
  room: StoredRoom,
  members: StoredRoomMember[],
  where: RoomWhere | undefined,
): boolean {
  if (where === undefined) {
    return true;
  }
  if (
    where.AND !== undefined &&
    !where.AND.every((entry) => roomMatches(room, members, entry))
  ) {
    return false;
  }
  if (
    where.OR !== undefined &&
    !where.OR.some((entry) => roomMatches(room, members, entry))
  ) {
    return false;
  }
  if (where.id !== undefined && room.id !== where.id) {
    return false;
  }
  if (!ownerMatches(room.ownerId, where.ownerId)) {
    return false;
  }
  if (
    where.title !== undefined &&
    !likeContains(room.title, where.title.contains)
  ) {
    return false;
  }
  if (where.members?.some !== undefined) {
    const userId = where.members.some.userId;
    const belongs = members.some(
      (member) => member.roomId === room.id && member.userId === userId,
    );
    if (!belongs) {
      return false;
    }
  }
  return true;
}

function ownerMatches(
  ownerId: string,
  filter: string | { not: string } | undefined,
): boolean {
  if (filter === undefined) {
    return true;
  }
  if (typeof filter === 'string') {
    return ownerId === filter;
  }
  return ownerId !== filter.not;
}

function compareRooms(
  orderBy: RoomOrder[],
  left: StoredRoom,
  right: StoredRoom,
): number {
  for (const key of orderBy) {
    if (key.updatedAt !== undefined) {
      const diff = left.updatedAt.getTime() - right.updatedAt.getTime();
      if (diff !== 0) {
        return key.updatedAt === 'desc' ? -diff : diff;
      }
    }
    if (key.id !== undefined && left.id !== right.id) {
      const diff = left.id < right.id ? -1 : 1;
      return key.id === 'desc' ? -diff : diff;
    }
  }
  return 0;
}

function cloneRoom(room: StoredRoom): StoredRoom {
  return {
    ...room,
    createdAt: new Date(room.createdAt.getTime()),
    updatedAt: new Date(room.updatedAt.getTime()),
  };
}

function likeContains(title: string, pattern: string): boolean {
  return likeToRegExp(`%${pattern}%`).test(title);
}

function likeToRegExp(pattern: string): RegExp {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? '';
    if (character === '\\' && index + 1 < pattern.length) {
      source += escapeRegExp(pattern[index + 1] ?? '');
      index += 1;
      continue;
    }
    if (character === '%') {
      source += '[\\s\\S]*';
      continue;
    }
    if (character === '_') {
      source += '[\\s\\S]';
      continue;
    }
    source += escapeRegExp(character);
  }
  return new RegExp(`^${source}$`, 'i');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
