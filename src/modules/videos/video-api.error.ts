import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Wire codes from the accepted upload contract in docs/video-upload-storage.md.
 * Assignment names such as VIDEO_QUOTA_EXCEEDED map onto these values.
 */
export const VideoCode = {
  VALIDATION: 'VALIDATION',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  UPLOAD_LIMIT: 'UPLOAD_LIMIT',
  SESSION_CLOSED: 'SESSION_CLOSED',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  RETRY_NOT_ALLOWED: 'RETRY_NOT_ALLOWED',
  NOT_READY: 'NOT_READY',
  RATE_LIMITED: 'RATE_LIMITED',
  STORAGE_NOT_CONFIGURED: 'STORAGE_NOT_CONFIGURED',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
} as const;

export type VideoCode = (typeof VideoCode)[keyof typeof VideoCode];

export function videoHttp(
  status: number,
  code: VideoCode,
  message: string,
): HttpException {
  return new HttpException({ statusCode: status, message, code }, status);
}

export function videoValidation(message: string): HttpException {
  return videoHttp(HttpStatus.BAD_REQUEST, VideoCode.VALIDATION, message);
}

export function videoNotFound(message = 'Video not found.'): HttpException {
  return videoHttp(HttpStatus.NOT_FOUND, VideoCode.NOT_FOUND, message);
}

export function videoConflict(message: string): HttpException {
  return videoHttp(HttpStatus.CONFLICT, VideoCode.CONFLICT, message);
}
