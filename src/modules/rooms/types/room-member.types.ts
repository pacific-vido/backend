import type { RoomRole } from './room.types.js';

export interface RoomMemberResponse {
  userId: string;
  displayName: string;
  role: RoomRole;
  joinedAt: string;
}

export interface RoomMemberListResponse {
  items: RoomMemberResponse[];
}
