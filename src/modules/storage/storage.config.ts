import {
  COMPLETE_TIMEOUT_MS,
  METADATA_TIMEOUT_MS,
  PLAYBACK_URL_TTL_SECONDS,
  READ_MAX_ATTEMPTS,
  TRANSFER_TIMEOUT_MS,
  UPLOAD_PART_URL_TTL_SECONDS,
} from './storage.constants.js';

export interface StorageRuntimeOptions {
  readonly bucket: string;
  readonly uploadPartTtlSeconds: number;
  readonly playbackTtlSeconds: number;
  readonly metadataTimeoutMs: number;
  readonly completeTimeoutMs: number;
  readonly transferTimeoutMs: number;
  readonly readMaxAttempts: number;
}

export function storageRuntimeOptions(bucket: string): StorageRuntimeOptions {
  return {
    bucket,
    uploadPartTtlSeconds: UPLOAD_PART_URL_TTL_SECONDS,
    playbackTtlSeconds: PLAYBACK_URL_TTL_SECONDS,
    metadataTimeoutMs: METADATA_TIMEOUT_MS,
    completeTimeoutMs: COMPLETE_TIMEOUT_MS,
    transferTimeoutMs: TRANSFER_TIMEOUT_MS,
    readMaxAttempts: READ_MAX_ATTEMPTS,
  };
}
