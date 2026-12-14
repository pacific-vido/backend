import type { RoomRole } from '../../rooms/types/room.types.js';

export const VIDEO_NOT_FOUND_MESSAGE = 'Video not found.';
export const VIDEO_TITLE_MAX = 200;
export const VIDEO_DESCRIPTION_MAX = 5000;

/**
 * Video ownership follows the user id from the access token.
 * Global role is not an input: SUPER_ADMIN and MODERATOR do not bypass it.
 */
export function ownsVideo(actorId: string, ownerId: string): boolean {
  return actorId === ownerId;
}

export type PlacementDecision = 'ok' | 'forbidden' | 'missing';

export function placementDecision(role: RoomRole | null): PlacementDecision {
  if (role === 'OWNER' || role === 'EDITOR') {
    return 'ok';
  }
  if (role === 'VIEWER') {
    return 'forbidden';
  }
  return 'missing';
}

/**
 * A stored original may still be registered after the external call.
 * Processing is refused when the video was deleted, the owner was disabled,
 * or playback is blocked.
 */
export function processingAllowed(input: {
  deletedAt: Date | null;
  disabledAt: Date | null;
  moderationStatus: string;
}): boolean {
  return (
    input.deletedAt === null &&
    input.disabledAt === null &&
    input.moderationStatus !== 'PLAYBACK_BLOCKED'
  );
}
