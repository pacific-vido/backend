const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Required only for VIDEO_UPLOADS=enabled. Canary does not use this token. */
export const VIDEO_UPLOADS_CONFIRM = 'pacificvido-video-uploads';

/** Required before the production API sweeper touches any session. */
export const UPLOAD_SWEEPER_CONFIRM = 'pacificvido-upload-sweeper';

export type VideoUploadAccess =
  | { mode: 'open' }
  | { mode: 'off' }
  | { mode: 'canary'; userId: string }
  | { mode: 'enabled' };

export type UploadSweeperScope =
  | { allowed: false }
  | { allowed: true; ownerId: string | null };

/**
 * Production uploads stay closed unless VIDEO_UPLOADS is set.
 * Development and test keep the previous behavior so storage can be exercised.
 * A bad production value fails closed and does not stop the API.
 */
export function resolveVideoUploads(env: NodeJS.ProcessEnv): VideoUploadAccess {
  if (env.NODE_ENV !== 'production') {
    return env.VIDEO_UPLOADS === 'off' ? { mode: 'off' } : { mode: 'open' };
  }
  if (env.VIDEO_UPLOADS === 'canary') {
    const userId = readUuid(env.VIDEO_UPLOAD_CANARY_USER_ID);
    return userId === undefined ? { mode: 'off' } : { mode: 'canary', userId };
  }
  if (
    env.VIDEO_UPLOADS === 'enabled' &&
    env.VIDEO_UPLOADS_CONFIRM === VIDEO_UPLOADS_CONFIRM
  ) {
    return { mode: 'enabled' };
  }
  return { mode: 'off' };
}

export function uploadActorAllowed(
  access: VideoUploadAccess,
  actorId: string,
  action: 'continue' | 'abort',
): boolean {
  if (action === 'abort') {
    return true;
  }
  if (access.mode === 'open' || access.mode === 'enabled') {
    return true;
  }
  if (access.mode === 'canary') {
    return actorId.toLowerCase() === access.userId;
  }
  return false;
}

/**
 * Production does not start the sweeper just because R2 is configured.
 * Canary reconciliation stays on that user's videos. Global sweep runs
 * only after VIDEO_UPLOADS=enabled and its confirm. Off without a canary
 * user does not sweep.
 */
export function uploadSweeperScope(env: NodeJS.ProcessEnv): UploadSweeperScope {
  if (env.NODE_ENV !== 'production') {
    return { allowed: true, ownerId: null };
  }
  if (env.UPLOAD_SWEEPER !== 'on' || env.UPLOAD_SWEEPER_CONFIRM !== UPLOAD_SWEEPER_CONFIRM) {
    return { allowed: false };
  }
  const uploads = resolveVideoUploads(env);
  if (uploads.mode === 'enabled') {
    return { allowed: true, ownerId: null };
  }
  if (uploads.mode === 'canary') {
    return { allowed: true, ownerId: uploads.userId };
  }
  const userId = readUuid(env.VIDEO_UPLOAD_CANARY_USER_ID);
  if (userId === undefined) {
    return { allowed: false };
  }
  return { allowed: true, ownerId: userId };
}

function readUuid(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    return undefined;
  }
  return value.toLowerCase();
}
