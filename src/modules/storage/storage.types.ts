import type { Readable } from 'node:stream';

export interface AbortSignalInput {
  abortSignal?: AbortSignal;
}

export interface StorageKeyInput {
  storageKey: string;
}

export interface CreateMultipartUploadInput extends StorageKeyInput {
  mimeType: string;
  /** Server upload session id. Stored as object metadata, not chosen by the client. */
  sessionId: string;
  abortSignal?: AbortSignal;
}

export interface CreateMultipartUploadResult {
  /** Opaque R2 upload id. Callers store and send this exact string. */
  readonly uploadId: string;
}

export interface PresignUploadPartInput extends StorageKeyInput {
  uploadId: string;
  partNumber: number;
  contentLength: number;
  expiresInSeconds?: number;
  abortSignal?: AbortSignal;
}

export interface PresignedUploadPart {
  readonly url: string;
  readonly expiresInSeconds: number;
  readonly contentLength: number;
  readonly partNumber: number;
  readonly signedHeaders: readonly string[];
}

export interface ListPartsInput extends StorageKeyInput {
  uploadId: string;
  abortSignal?: AbortSignal;
}

export interface ListedPart {
  readonly partNumber: number;
  readonly size: number;
  /** Preserved exactly as R2 returned it, including quotation marks. */
  readonly etag: string;
}

export interface ListPartsResult {
  readonly parts: readonly ListedPart[];
}

export interface CompletedPartInput {
  partNumber: number;
  etag: string;
}

export interface CompleteMultipartUploadInput extends StorageKeyInput {
  uploadId: string;
  parts: readonly CompletedPartInput[];
  /**
   * When true, send If-None-Match: *. Default is false.
   * Enable it only after the development R2 probe has confirmed it.
   */
  ifNoneMatch?: boolean;
  abortSignal?: AbortSignal;
}

export interface CompleteMultipartUploadResult {
  readonly etag: string;
}

export type AbortMultipartUploadOutcome = 'ABORTED' | 'UPLOAD_NOT_FOUND';

export interface AbortMultipartUploadInput extends StorageKeyInput {
  uploadId: string;
  abortSignal?: AbortSignal;
}

/**
 * Neither outcome proves the assembled object is absent.
 * ABORTED means R2 accepted the abort. UPLOAD_NOT_FOUND means this id is no
 * longer an open upload, which is also how a completed upload answers.
 */
export interface AbortMultipartUploadResult {
  readonly outcome: AbortMultipartUploadOutcome;
}

export interface ListMultipartUploadsInput extends AbortSignalInput {
  /**
   * Prefix scan under videos/. A result key that starts with this prefix is
   * not an exact object-key match.
   */
  prefix: string;
}

export interface ListedMultipartUpload {
  readonly key: string;
  /** Opaque string from this list response. Do not compare it to a create id. */
  readonly uploadId: string;
  readonly initiatedAt: Date | null;
}

export interface ListMultipartUploadsResult {
  readonly uploads: readonly ListedMultipartUpload[];
}

export interface DerivativeObjectMetadata {
  readonly jobId: string;
  readonly attempt: number;
  readonly fence: number;
}

export interface HeadObjectInput extends StorageKeyInput, AbortSignalInput {}

export type HeadObjectResult =
  | {
      readonly exists: true;
      readonly byteSize: number;
      readonly mimeType: string | null;
      readonly etag: string | null;
      readonly lastModified: Date | null;
      /** Session id from object metadata, or null when it is absent or not a UUID. */
      readonly sessionId: string | null;
      /** Processing attempt identity, or null when the metadata is absent or invalid. */
      readonly derivative: DerivativeObjectMetadata | null;
    }
  | {
      readonly exists: false;
    };

export interface GetObjectInput extends StorageKeyInput, AbortSignalInput {}

export interface GetObjectResult {
  readonly stream: Readable;
  readonly byteSize: number | null;
  readonly mimeType: string | null;
  readonly etag: string | null;
}

export interface PutObjectInput extends StorageKeyInput, AbortSignalInput {
  body: Buffer | Readable;
  mimeType: string;
  contentLength: number;
  /** Server job id, attempt, and fence. User strings are not accepted here. */
  derivative?: DerivativeObjectMetadata;
}

export interface PutObjectResult {
  readonly etag: string;
}

export interface DeleteObjectInput extends StorageKeyInput, AbortSignalInput {}

export interface DeleteObjectResult {
  readonly deleted: true;
}

export interface PresignGetObjectInput extends StorageKeyInput {
  expiresInSeconds?: number;
  abortSignal?: AbortSignal;
}

export interface PresignedGetObject {
  readonly url: string;
  readonly expiresInSeconds: number;
}
