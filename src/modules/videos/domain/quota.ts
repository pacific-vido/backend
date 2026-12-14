import {
  MAX_ACTIVE_UPLOADS,
  ORIGINAL_BYTE_LIMIT,
  USER_ORIGINAL_QUOTA_BYTES,
} from './limits.js';

export type QuotaDecision =
  | 'ok'
  | 'QUOTA_EXCEEDED'
  | 'UPLOAD_LIMIT'
  | 'VALIDATION';

/**
 * Byte quota covers stored originals, including soft-deleted originals still
 * in R2, plus declared sizes of active sessions. Derivative files are not an
 * input: the caller must leave them out.
 */
export function assessUploadQuota(input: {
  storedOriginalBytes: bigint;
  activeReservationBytes: bigint;
  activeSessionCount: number;
  requestedBytes: bigint;
}): QuotaDecision {
  if (
    input.storedOriginalBytes < 0n ||
    input.activeReservationBytes < 0n ||
    !Number.isInteger(input.activeSessionCount) ||
    input.activeSessionCount < 0 ||
    input.requestedBytes < 1n ||
    input.requestedBytes > ORIGINAL_BYTE_LIMIT
  ) {
    return 'VALIDATION';
  }
  if (input.activeSessionCount >= MAX_ACTIVE_UPLOADS) {
    return 'UPLOAD_LIMIT';
  }
  const next =
    input.storedOriginalBytes +
    input.activeReservationBytes +
    input.requestedBytes;
  if (next > USER_ORIGINAL_QUOTA_BYTES) {
    return 'QUOTA_EXCEEDED';
  }
  return 'ok';
}
