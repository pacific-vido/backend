import { MAX_ATTEMPT_NUMBER } from './storage.constants.js';
import { StorageError, StorageErrorCode } from './storage.errors.js';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Mirrors video_files_storage_key_chk and the stricter session check:
 * length 1–1024, no "..", no "://", no leading "/", and a videos/ prefix.
 * Also rejects backslashes, control characters, and empty path segments.
 */
const STORAGE_KEY =
  /^videos(?:\/[A-Za-z0-9._-]+)+$/;

const KEY_PREFIX = /^videos\/(?:[A-Za-z0-9._-]+\/)*$/;

export function originalStorageKey(videoId: string, sessionId: string): string {
  return joinKey([
    'videos',
    readUuid(videoId),
    'original',
    readUuid(sessionId),
  ]);
}

export function renditionStorageKey(
  videoId: string,
  jobId: string,
  attempt: number,
): string {
  return joinKey([
    'videos',
    readUuid(videoId),
    'renditions',
    readUuid(jobId),
    `attempt-${readAttempt(attempt)}.mp4`,
  ]);
}

export function thumbnailStorageKey(
  videoId: string,
  jobId: string,
  attempt: number,
): string {
  return joinKey([
    'videos',
    readUuid(videoId),
    'thumbnails',
    readUuid(jobId),
    `attempt-${readAttempt(attempt)}.webp`,
  ]);
}

export function posterStorageKey(
  videoId: string,
  jobId: string,
  attempt: number,
): string {
  return joinKey([
    'videos',
    readUuid(videoId),
    'posters',
    readUuid(jobId),
    `attempt-${readAttempt(attempt)}.webp`,
  ]);
}

export function assertStorageKey(value: string): string {
  if (!isSafeStorageKey(value)) {
    throw new StorageError(
      StorageErrorCode.INVALID_REQUEST,
      'assertStorageKey',
    );
  }
  return value;
}

export function assertStoragePrefix(value: string): string {
  if (
    value.length < 'videos/'.length ||
    value.length > 1024 ||
    !KEY_PREFIX.test(value) ||
    value.includes('..') ||
    value.includes('://') ||
    value.includes('\\') ||
    value.includes('//') ||
    hasControlCharacter(value)
  ) {
    throw new StorageError(
      StorageErrorCode.INVALID_REQUEST,
      'assertStoragePrefix',
    );
  }
  return value;
}

function joinKey(parts: readonly string[]): string {
  return assertStorageKey(parts.join('/'));
}

function readUuid(value: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new StorageError(
      StorageErrorCode.INVALID_REQUEST,
      'storageKeyUuid',
    );
  }
  return value.toLowerCase();
}

function readAttempt(value: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_ATTEMPT_NUMBER
  ) {
    throw new StorageError(
      StorageErrorCode.INVALID_REQUEST,
      'storageKeyAttempt',
    );
  }
  return value;
}

function isSafeStorageKey(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 1024 &&
    STORAGE_KEY.test(value) &&
    !value.includes('..') &&
    !value.includes('://') &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !hasControlCharacter(value)
  );
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
}
