import { RoomMemberRole } from '../../../generated/prisma/client.js';
import type { RoomRole } from '../types/room.types.js';

export const ROOM_NOT_FOUND_MESSAGE = 'Room not found.';

export const ROOM_FORBIDDEN_MESSAGE =
  'Only the room owner can perform this action.';

export const ROOM_TITLE_MIN = 1;
export const ROOM_TITLE_MAX = 80;
export const ROOM_DESCRIPTION_MAX = 400;

/**
 * Local room role. `globalRole` is intentionally not an argument:
 * USER, MODERATOR, and SUPER_ADMIN follow the same membership rules.
 * The owner is `rooms.owner_id` and is not a `room_members` row.
 */
export function roomRoleFrom(
  ownerId: string,
  actorId: string,
  memberRole: string | null | undefined,
): RoomRole | null {
  if (ownerId === actorId) {
    return 'OWNER';
  }
  if (memberRole === RoomMemberRole.EDITOR) {
    return 'EDITOR';
  }
  if (memberRole === RoomMemberRole.VIEWER) {
    return 'VIEWER';
  }
  return null;
}

export function normalizeRoomText(value: string): string {
  return value.trim();
}

export function isValidRoomTitle(value: string): boolean {
  return value.length >= ROOM_TITLE_MIN && value.length <= ROOM_TITLE_MAX;
}

export function isValidRoomDescription(value: string): boolean {
  return value.length <= ROOM_DESCRIPTION_MAX;
}

/**
 * Prisma `contains` becomes ILIKE. Escape LIKE metacharacters so a search
 * is a literal substring. PostgreSQL's default LIKE escape is backslash.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}
