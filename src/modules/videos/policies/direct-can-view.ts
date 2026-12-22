export type DirectPlaybackDecision = 'allow' | 'not_ready' | 'deny';

export interface DirectViewVideo {
  ownerId: string;
  deletedAt: Date | null;
  moderationStatus: string;
  processingStatus: string;
  visibility: string;
}

/**
 * Direct-link canView from database-design.md. Global role is not an input.
 * Playback URLs still require READY: an owner of a non-READY video is
 * not_ready, and every other denial stays deny so hidden state is not shown.
 */
export function decideDirectPlayback(input: {
  actorId: string | null;
  video: DirectViewVideo;
  roomGrant: boolean;
}): DirectPlaybackDecision {
  const { actorId, video, roomGrant } = input;
  if (video.deletedAt !== null) {
    return 'deny';
  }
  if (video.moderationStatus === 'PLAYBACK_BLOCKED') {
    return 'deny';
  }
  const owner = actorId !== null && actorId === video.ownerId;
  if (owner) {
    return video.processingStatus === 'READY' ? 'allow' : 'not_ready';
  }
  if (video.processingStatus !== 'READY') {
    return 'deny';
  }
  if (video.visibility === 'PUBLIC' || video.visibility === 'UNLISTED') {
    return 'allow';
  }
  if (actorId !== null && roomGrant) {
    return 'allow';
  }
  return 'deny';
}
