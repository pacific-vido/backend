import { UPLOAD_PART_URL_TTL_SECONDS } from '../storage/storage.constants.js';

/**
 * Configurable initial defaults from VIDEO-022. They are not Accepted limits.
 * One API instance may run the sweeper. The part-url limit is process-local.
 */
export const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const UPLOAD_OPERATION_LEASE_MS = 3 * 60 * 1000;
export const INITIALIZING_GRACE_MS = 2 * 60 * 1000;
export const UPLOAD_PART_URL_CAP_SECONDS = UPLOAD_PART_URL_TTL_SECONDS;
export const UPLOAD_PART_RATE_MAX = 30;
export const UPLOAD_PART_RATE_WINDOW_MS = 60 * 1000;
export const SWEEP_BATCH = 10;
export const SWEEP_CONCURRENCY = 2;
export const SWEEP_INTERVAL_MS = 60 * 1000;

export const CLIENT_VIDEO_MIME_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/webm',
] as const;

export type ClientVideoMime = (typeof CLIENT_VIDEO_MIME_TYPES)[number];

export function isClientVideoMime(value: string): value is ClientVideoMime {
  return (CLIENT_VIDEO_MIME_TYPES as readonly string[]).includes(value);
}

export function uploadPartTtlSeconds(
  expiresAt: Date,
  now: Date,
  cap: number = UPLOAD_PART_URL_CAP_SECONDS,
): number | undefined {
  const remaining = Math.floor((expiresAt.getTime() - now.getTime()) / 1000);
  if (!Number.isFinite(remaining) || remaining < 1) {
    return undefined;
  }
  return Math.min(cap, remaining);
}
