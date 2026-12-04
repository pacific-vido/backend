export const ROOM_ROLES = ['OWNER', 'EDITOR', 'VIEWER'] as const;

export type RoomRole = (typeof ROOM_ROLES)[number];

export const ROOM_LIST_SCOPES = ['all', 'owned', 'shared'] as const;

export type RoomListScope = (typeof ROOM_LIST_SCOPES)[number];

export interface RoomResponse {
  id: string;
  title: string;
  description: string;
  ownerId: string;
  myRole: RoomRole;
  createdAt: string;
  updatedAt: string;
}

export interface RoomListResponse {
  items: RoomResponse[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface RoomRecord {
  id: string;
  title: string;
  description: string;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
}

export function isRoomListScope(value: string): value is RoomListScope {
  return (ROOM_LIST_SCOPES as readonly string[]).includes(value);
}

export function toRoomResponse(
  room: RoomRecord,
  myRole: RoomRole,
): RoomResponse {
  return {
    id: room.id,
    title: room.title,
    description: room.description,
    ownerId: room.ownerId,
    myRole,
    createdAt: room.createdAt.toISOString(),
    updatedAt: room.updatedAt.toISOString(),
  };
}
