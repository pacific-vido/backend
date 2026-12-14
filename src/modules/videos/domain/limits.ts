/** Initial defaults from docs/video-upload-storage.md. The SQL migration repeats them. */
export const ORIGINAL_BYTE_LIMIT = 2_147_483_648n;
export const USER_ORIGINAL_QUOTA_BYTES = 21_474_836_480n;
export const MAX_ACTIVE_UPLOADS = 2;
export const MIN_MULTIPART_PART_BYTES = 5_242_880;
export const MAX_PART_BYTES = 16_777_216;
export const MAX_PART_COUNT = 10_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_JOB_ATTEMPTS = 10;

export const ACTIVE_UPLOAD_STATUSES = [
  'INITIALIZING',
  'OPEN',
  'COMPLETING',
  'ABORTING',
] as const;

export const TERMINAL_UPLOAD_STATUSES = [
  'COMPLETED',
  'ABORTED',
  'EXPIRED',
  'FAILED',
] as const;

export const UPLOAD_STATUSES_REQUIRING_UPLOAD_ID = [
  'OPEN',
  'COMPLETING',
  'COMPLETED',
] as const;

export const UPLOAD_OPERATION_STATUSES = ['COMPLETING', 'ABORTING'] as const;

export const UPLOAD_ERROR_STATUSES = ['ABORTED', 'EXPIRED', 'FAILED'] as const;

export const ACTIVE_JOB_STATUSES = ['PENDING', 'RUNNING'] as const;

export const TERMINAL_JOB_STATUSES = [
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
] as const;

export const VIDEO_PROCESSING_STATUSES = [
  'UPLOADING',
  'PROCESSING',
  'READY',
  'FAILED',
] as const;

const HEX_64 = /^[0-9a-f]{64}$/;
const ERROR_CODE = /^[A-Z0-9_]{1,64}$/;
const VIDEO_MIME = /^video\/[a-z0-9][a-z0-9.+-]{0,126}$/;

export function isSha256Hex(value: string): boolean {
  return HEX_64.test(value);
}

export function isErrorCode(value: string): boolean {
  return ERROR_CODE.test(value);
}

export function isDeclaredVideoMime(value: string): boolean {
  return VIDEO_MIME.test(value);
}

export function isUploadStorageKey(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 1024 &&
    !value.includes('..') &&
    !value.includes('://') &&
    !value.startsWith('/') &&
    value.startsWith('videos/')
  );
}
