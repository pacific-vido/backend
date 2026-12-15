import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { Injectable, Logger } from '@nestjs/common';
import { Readable } from 'node:stream';
import {
  assertStorageKey,
  assertStoragePrefix,
} from './storage-key.factory.js';
import type { ObjectStorageClient } from './storage.client.js';
import {
  DERIVATIVE_ATTEMPT_METADATA_KEY,
  DERIVATIVE_FENCE_METADATA_KEY,
  DERIVATIVE_JOB_METADATA_KEY,
  DEV_VIDEO_BUCKET,
  ETAG_MAX_LENGTH,
  LIST_PAGE_SIZE,
  MAX_ATTEMPT_NUMBER,
  MAX_LIST_PAGES,
  MAX_PART_NUMBER,
  MIN_PART_NUMBER,
  PROD_VIDEO_BUCKET,
  READ_RETRY_BASE_DELAY_MS,
  S3_MAX_SINGLE_UPLOAD_BYTES,
  UPLOAD_ID_MAX_LENGTH,
  UPLOAD_SESSION_METADATA_KEY,
} from './storage.constants.js';
import type { StorageRuntimeOptions } from './storage.config.js';
import {
  StorageError,
  StorageErrorCode,
  classifyStorageFailure,
  isStorageError,
} from './storage.errors.js';
import type { DerivativeObjectMetadata } from './storage.types.js';
import type {
  AbortMultipartUploadInput,
  AbortMultipartUploadResult,
  CompleteMultipartUploadInput,
  CompleteMultipartUploadResult,
  CompletedPartInput,
  CreateMultipartUploadInput,
  CreateMultipartUploadResult,
  DeleteObjectInput,
  DeleteObjectResult,
  GetObjectInput,
  GetObjectResult,
  HeadObjectInput,
  HeadObjectResult,
  ListMultipartUploadsInput,
  ListMultipartUploadsResult,
  ListPartsInput,
  ListPartsResult,
  ListedMultipartUpload,
  ListedPart,
  PresignGetObjectInput,
  PresignUploadPartInput,
  PresignedGetObject,
  PresignedUploadPart,
  PutObjectInput,
  PutObjectResult,
} from './storage.types.js';

const MIME_TYPE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,127}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,127}$/;

const QUIET_CODES = new Set<StorageErrorCode>([
  StorageErrorCode.NOT_CONFIGURED,
  StorageErrorCode.INVALID_REQUEST,
  StorageErrorCode.CANCELLED,
]);

export interface StorageLogger {
  warn(message: string): void;
}

export interface StorageServiceDeps {
  sleep?: (ms: number) => Promise<void>;
  logger?: StorageLogger;
}

type FailureKind = 'read' | 'mutation';

@Injectable()
export class StorageService {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: StorageLogger;

  constructor(
    private readonly client: ObjectStorageClient | null,
    private readonly options: StorageRuntimeOptions,
    deps?: StorageServiceDeps,
  ) {
    if (
      client !== null &&
      options.bucket !== DEV_VIDEO_BUCKET &&
      options.bucket !== PROD_VIDEO_BUCKET
    ) {
      throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'storageBucket');
    }
    this.sleep = deps?.sleep ?? defaultSleep;
    this.logger = deps?.logger ?? new NestStorageLogger();
  }

  isEnabled(): boolean {
    return this.client !== null;
  }

  /** Bucket bound to this process, or null when storage is not configured. */
  configuredBucket(): string | null {
    if (this.client === null || this.options.bucket.length === 0) {
      return null;
    }
    return this.options.bucket;
  }

  /**
   * HeadBucket for readiness. Failures stay boolean: the error text can
   * contain an endpoint and is not logged.
   */
  async pingBucket(timeoutMs?: number): Promise<boolean> {
    if (this.client === null || this.options.bucket.length === 0) {
      return false;
    }
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.options.bucket }), {
        abortSignal: AbortSignal.timeout(timeoutMs ?? this.options.metadataTimeoutMs),
      });
      return true;
    } catch {
      return false;
    }
  }

  createMultipartUpload(
    input: CreateMultipartUploadInput,
  ): Promise<CreateMultipartUploadResult> {
    return this.perform('createMultipartUpload', 'mutation', async () => {
      const key = this.readKey(input.storageKey);
      const mimeType = this.readMimeType(input.mimeType);
      const sessionId = readSessionId(input.sessionId);
      this.throwIfAborted(input.abortSignal, 'createMultipartUpload');
      const output = await this.sendOnce(
        'createMultipartUpload',
        'mutation',
        this.options.metadataTimeoutMs,
        input.abortSignal,
        new CreateMultipartUploadCommand({
          Bucket: this.options.bucket,
          Key: key,
          ContentType: mimeType,
          Metadata: { [UPLOAD_SESSION_METADATA_KEY]: sessionId },
        }),
      );
      const record = asRecord(output, 'createMultipartUpload', 'mutation');
      assertHttpSuccess(record, 'createMultipartUpload', 'mutation');
      const uploadId = readString(record, 'UploadId');
      if (uploadId === undefined || !isOpaqueToken(uploadId, UPLOAD_ID_MAX_LENGTH)) {
        throw new StorageError(
          StorageErrorCode.OPERATION_UNCERTAIN,
          'createMultipartUpload',
        );
      }
      return { uploadId };
    });
  }

  presignUploadPart(input: PresignUploadPartInput): Promise<PresignedUploadPart> {
    return this.perform('presignUploadPart', 'read', async () => {
      const client = this.requireClient('presignUploadPart');
      const key = this.readKey(input.storageKey);
      const uploadId = this.readUploadId(input.uploadId);
      const partNumber = readPartNumber(input.partNumber);
      const contentLength = readByteCount(input.contentLength);
      const expiresInSeconds = this.readTtl(
        input.expiresInSeconds,
        this.options.uploadPartTtlSeconds,
      );
      this.throwIfAborted(input.abortSignal, 'presignUploadPart');
      const url = await client.presign(
        new UploadPartCommand({
          Bucket: this.options.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          ContentLength: contentLength,
        }),
        expiresInSeconds,
        true,
      );
      const signed = readPresignedUrl(url, {
        bucket: this.options.bucket,
        key,
        expiresInSeconds,
        partNumber,
        uploadId,
        requireContentLength: true,
      });
      return {
        url: signed.url,
        expiresInSeconds,
        contentLength,
        partNumber,
        signedHeaders: signed.signedHeaders,
      };
    });
  }

  listParts(input: ListPartsInput): Promise<ListPartsResult> {
    return this.perform('listParts', 'read', async () => {
      const key = this.readKey(input.storageKey);
      const uploadId = this.readUploadId(input.uploadId);
      const parts: ListedPart[] = [];
      let marker: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const record = await this.readPage(
          'listParts',
          input.abortSignal,
          new ListPartsCommand({
            Bucket: this.options.bucket,
            Key: key,
            UploadId: uploadId,
            MaxParts: LIST_PAGE_SIZE,
            PartNumberMarker: marker,
          }),
        );
        const pageParts = readArray(record, 'Parts', 'listParts');
        for (const part of pageParts) {
          parts.push(readListedPart(part));
        }
        if (record.IsTruncated !== true) {
          return { parts };
        }
        const next = readString(record, 'NextPartNumberMarker');
        if (
          next === undefined ||
          next.length === 0 ||
          next === marker ||
          seen.has(next)
        ) {
          throw new StorageError(
            StorageErrorCode.PAGINATION_INCOMPLETE,
            'listParts',
          );
        }
        seen.add(next);
        marker = next;
      }
      throw new StorageError(
        StorageErrorCode.PAGINATION_INCOMPLETE,
        'listParts',
      );
    });
  }

  completeMultipartUpload(
    input: CompleteMultipartUploadInput,
  ): Promise<CompleteMultipartUploadResult> {
    return this.perform('completeMultipartUpload', 'mutation', async () => {
      const key = this.readKey(input.storageKey);
      const uploadId = this.readUploadId(input.uploadId);
      const parts = readCompletedParts(input.parts);
      this.throwIfAborted(input.abortSignal, 'completeMultipartUpload');
      const output = await this.sendOnce(
        'completeMultipartUpload',
        'mutation',
        this.options.completeTimeoutMs,
        input.abortSignal,
        new CompleteMultipartUploadCommand({
          Bucket: this.options.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: parts.map((part) => ({
              PartNumber: part.partNumber,
              ETag: part.etag,
            })),
          },
          ...(input.ifNoneMatch === true ? { IfNoneMatch: '*' } : {}),
        }),
      );
      const record = asRecord(output, 'completeMultipartUpload', 'mutation');
      if (record.Error != null) {
        throw new StorageError(
          StorageErrorCode.OPERATION_UNCERTAIN,
          'completeMultipartUpload',
        );
      }
      assertHttpSuccess(record, 'completeMultipartUpload', 'mutation');
      const etag = readString(record, 'ETag');
      if (etag === undefined || !isOpaqueToken(etag, ETAG_MAX_LENGTH)) {
        throw new StorageError(
          StorageErrorCode.OPERATION_UNCERTAIN,
          'completeMultipartUpload',
        );
      }
      return { etag };
    });
  }

  abortMultipartUpload(
    input: AbortMultipartUploadInput,
  ): Promise<AbortMultipartUploadResult> {
    return this.perform('abortMultipartUpload', 'mutation', async () => {
      const key = this.readKey(input.storageKey);
      const uploadId = this.readUploadId(input.uploadId);
      this.throwIfAborted(input.abortSignal, 'abortMultipartUpload');
      try {
        const output = await this.sendOnce(
          'abortMultipartUpload',
          'mutation',
          this.options.metadataTimeoutMs,
          input.abortSignal,
          new AbortMultipartUploadCommand({
            Bucket: this.options.bucket,
            Key: key,
            UploadId: uploadId,
          }),
        );
        const record = asRecord(output, 'abortMultipartUpload', 'mutation');
        assertHttpSuccess(record, 'abortMultipartUpload', 'mutation');
        return { outcome: 'ABORTED' as const };
      } catch (error: unknown) {
        if (
          isStorageError(error) &&
          error.code === StorageErrorCode.UPLOAD_NOT_FOUND
        ) {
          return { outcome: 'UPLOAD_NOT_FOUND' as const };
        }
        throw error;
      }
    });
  }

  listMultipartUploads(
    input: ListMultipartUploadsInput,
  ): Promise<ListMultipartUploadsResult> {
    return this.perform('listMultipartUploads', 'read', async () => {
      const prefix = assertStoragePrefix(input.prefix);
      const uploads: ListedMultipartUpload[] = [];
      let keyMarker: string | undefined;
      let uploadIdMarker: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const record = await this.readPage(
          'listMultipartUploads',
          input.abortSignal,
          new ListMultipartUploadsCommand({
            Bucket: this.options.bucket,
            Prefix: prefix,
            MaxUploads: LIST_PAGE_SIZE,
            KeyMarker: keyMarker,
            UploadIdMarker: uploadIdMarker,
          }),
        );
        const pageUploads = readArray(record, 'Uploads', 'listMultipartUploads');
        for (const upload of pageUploads) {
          uploads.push(readListedUpload(upload));
        }
        if (record.IsTruncated !== true) {
          return { uploads };
        }
        const nextKey = readString(record, 'NextKeyMarker');
        const nextUploadId = readString(record, 'NextUploadIdMarker');
        const marker = `${nextKey ?? ''}\n${nextUploadId ?? ''}`;
        if (
          nextKey === undefined ||
          nextUploadId === undefined ||
          nextKey.length === 0 ||
          nextUploadId.length === 0 ||
          seen.has(marker)
        ) {
          throw new StorageError(
            StorageErrorCode.PAGINATION_INCOMPLETE,
            'listMultipartUploads',
          );
        }
        seen.add(marker);
        keyMarker = nextKey;
        uploadIdMarker = nextUploadId;
      }
      throw new StorageError(
        StorageErrorCode.PAGINATION_INCOMPLETE,
        'listMultipartUploads',
      );
    });
  }

  headObject(input: HeadObjectInput): Promise<HeadObjectResult> {
    return this.perform('headObject', 'read', async () => {
      const key = this.readKey(input.storageKey);
      this.throwIfAborted(input.abortSignal, 'headObject');
      try {
        const record = await this.readPage(
          'headObject',
          input.abortSignal,
          new HeadObjectCommand({
            Bucket: this.options.bucket,
            Key: key,
          }),
        );
        const byteSize = record.ContentLength;
        if (typeof byteSize !== 'number' || !Number.isInteger(byteSize) || byteSize < 0) {
          throw new StorageError(StorageErrorCode.UNAVAILABLE, 'headObject');
        }
        return {
          exists: true as const,
          byteSize,
          mimeType: optionalString(record, 'ContentType'),
          etag: optionalToken(record, 'ETag', ETAG_MAX_LENGTH),
          lastModified:
            record.LastModified instanceof Date ? record.LastModified : null,
          sessionId: readSessionMetadata(record),
          derivative: readDerivativeMetadata(record),
        };
      } catch (error: unknown) {
        if (
          isStorageError(error) &&
          error.code === StorageErrorCode.OBJECT_NOT_FOUND
        ) {
          return { exists: false as const };
        }
        throw error;
      }
    });
  }

  getObject(input: GetObjectInput): Promise<GetObjectResult> {
    return this.perform('getObject', 'read', async () => {
      const key = this.readKey(input.storageKey);
      this.throwIfAborted(input.abortSignal, 'getObject');
      const record = await this.readPage(
        'getObject',
        input.abortSignal,
        new GetObjectCommand({
          Bucket: this.options.bucket,
          Key: key,
        }),
        this.options.transferTimeoutMs,
      );
      const body = record.Body;
      if (!(body instanceof Readable)) {
        throw new StorageError(StorageErrorCode.UNAVAILABLE, 'getObject');
      }
      return {
        stream: this.bindStream(body, input.abortSignal),
        byteSize:
          typeof record.ContentLength === 'number' &&
          Number.isInteger(record.ContentLength) &&
          record.ContentLength >= 0
            ? record.ContentLength
            : null,
        mimeType: optionalString(record, 'ContentType'),
        etag: optionalToken(record, 'ETag', ETAG_MAX_LENGTH),
      };
    });
  }

  putObject(input: PutObjectInput): Promise<PutObjectResult> {
    return this.perform('putObject', 'mutation', async () => {
      const key = this.readKey(input.storageKey);
      const mimeType = this.readMimeType(input.mimeType);
      const contentLength = readByteCount(input.contentLength);
      assertPutBody(input.body, contentLength);
      const metadata = readDerivativeInput(input.derivative);
      this.throwIfAborted(input.abortSignal, 'putObject');
      const output = await this.sendOnce(
        'putObject',
        'mutation',
        this.options.transferTimeoutMs,
        input.abortSignal,
        new PutObjectCommand({
          Bucket: this.options.bucket,
          Key: key,
          Body: input.body,
          ContentType: mimeType,
          ContentLength: contentLength,
          ...(metadata === undefined ? {} : { Metadata: metadata }),
        }),
      );
      const record = asRecord(output, 'putObject', 'mutation');
      assertHttpSuccess(record, 'putObject', 'mutation');
      const etag = readString(record, 'ETag');
      if (etag === undefined || !isOpaqueToken(etag, ETAG_MAX_LENGTH)) {
        throw new StorageError(StorageErrorCode.OPERATION_UNCERTAIN, 'putObject');
      }
      return { etag };
    });
  }

  deleteObject(input: DeleteObjectInput): Promise<DeleteObjectResult> {
    return this.perform('deleteObject', 'mutation', async () => {
      const key = this.readKey(input.storageKey);
      this.throwIfAborted(input.abortSignal, 'deleteObject');
      const output = await this.sendOnce(
        'deleteObject',
        'mutation',
        this.options.metadataTimeoutMs,
        input.abortSignal,
        new DeleteObjectCommand({
          Bucket: this.options.bucket,
          Key: key,
        }),
      );
      const record = asRecord(output, 'deleteObject', 'mutation');
      assertHttpSuccess(record, 'deleteObject', 'mutation');
      return { deleted: true as const };
    });
  }

  presignGetObject(input: PresignGetObjectInput): Promise<PresignedGetObject> {
    return this.perform('presignGetObject', 'read', async () => {
      const client = this.requireClient('presignGetObject');
      const key = this.readKey(input.storageKey);
      const expiresInSeconds = this.readTtl(
        input.expiresInSeconds,
        this.options.playbackTtlSeconds,
      );
      this.throwIfAborted(input.abortSignal, 'presignGetObject');
      const url = await client.presign(
        new GetObjectCommand({
          Bucket: this.options.bucket,
          Key: key,
        }),
        expiresInSeconds,
        false,
      );
      const signed = readPresignedUrl(url, {
        bucket: this.options.bucket,
        key,
        expiresInSeconds,
        requireContentLength: false,
      });
      return { url: signed.url, expiresInSeconds };
    });
  }

  private async perform<T>(
    operation: string,
    kind: FailureKind,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      const storageError = isStorageError(error)
        ? error
        : new StorageError(
            kind === 'read'
              ? StorageErrorCode.UNAVAILABLE
              : StorageErrorCode.OPERATION_UNCERTAIN,
            operation,
          );
      if (!QUIET_CODES.has(storageError.code)) {
        this.logger.warn(`${operation} ${storageError.code}`);
      }
      throw storageError;
    }
  }

  private async readPage(
    operation: string,
    signal: AbortSignal | undefined,
    command: object,
    timeoutMs = this.options.metadataTimeoutMs,
  ): Promise<Record<string, unknown>> {
    const output = await this.withReadRetries(operation, signal, () =>
      this.sendOnce(operation, 'read', timeoutMs, signal, command),
    );
    const record = asRecord(output, operation, 'read');
    assertHttpSuccess(record, operation, 'read');
    return record;
  }

  private async withReadRetries<T>(
    operation: string,
    signal: AbortSignal | undefined,
    action: () => Promise<T>,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.options.readMaxAttempts; attempt += 1) {
      try {
        return await action();
      } catch (error: unknown) {
        lastError = error;
        const retry =
          isStorageError(error) &&
          error.code === StorageErrorCode.UNAVAILABLE &&
          signal?.aborted !== true &&
          attempt < this.options.readMaxAttempts;
        if (!retry) {
          throw error;
        }
        await this.sleep(READ_RETRY_BASE_DELAY_MS * attempt);
      }
    }
    throw lastError;
  }

  private async sendOnce(
    operation: string,
    kind: FailureKind,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    command: object,
  ): Promise<unknown> {
    const client = this.requireClient(operation);
    this.throwIfAborted(signal, operation);
    const timeout = new AbortController();
    const timer = setTimeout(() => {
      timeout.abort();
    }, timeoutMs);
    const combined =
      signal === undefined
        ? timeout.signal
        : AbortSignal.any([signal, timeout.signal]);
    try {
      return await client.send(command, { abortSignal: combined });
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw new StorageError(StorageErrorCode.CANCELLED, operation);
      }
      const failure = classifyStorageFailure(error, operation, kind);
      if (
        timeout.signal.aborted &&
        !isDefiniteFailure(failure.code)
      ) {
        throw new StorageError(
          kind === 'mutation'
            ? StorageErrorCode.OPERATION_UNCERTAIN
            : StorageErrorCode.UNAVAILABLE,
          operation,
        );
      }
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  private requireClient(operation: string): ObjectStorageClient {
    if (this.client === null) {
      throw new StorageError(StorageErrorCode.NOT_CONFIGURED, operation);
    }
    return this.client;
  }

  private readKey(value: string): string {
    return assertStorageKey(value);
  }

  private readUploadId(value: string): string {
    if (typeof value !== 'string' || !isOpaqueToken(value, UPLOAD_ID_MAX_LENGTH)) {
      throw new StorageError(
        StorageErrorCode.INVALID_REQUEST,
        'uploadId',
      );
    }
    return value;
  }

  private readMimeType(value: string): string {
    if (typeof value !== 'string' || !MIME_TYPE.test(value)) {
      throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'mimeType');
    }
    return value;
  }

  private readTtl(value: number | undefined, maximum: number): number {
    const ttl = value ?? maximum;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > maximum) {
      throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'expiresInSeconds');
    }
    return ttl;
  }

  private throwIfAborted(signal: AbortSignal | undefined, operation: string): void {
    if (signal?.aborted) {
      throw new StorageError(StorageErrorCode.CANCELLED, operation);
    }
  }

  private bindStream(stream: Readable, signal: AbortSignal | undefined): Readable {
    stream.on('error', () => undefined);
    if (signal === undefined) {
      return stream;
    }
    if (signal.aborted) {
      stream.destroy();
      throw new StorageError(StorageErrorCode.CANCELLED, 'getObject');
    }
    const onAbort = (): void => {
      stream.destroy(new StorageError(StorageErrorCode.CANCELLED, 'getObject'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    stream.once('close', () => {
      signal.removeEventListener('abort', onAbort);
    });
    return stream;
  }
}

class NestStorageLogger implements StorageLogger {
  private readonly logger = new Logger(StorageService.name);

  warn(message: string): void {
    this.logger.warn(message);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isDefiniteFailure(code: StorageErrorCode): boolean {
  return (
    code === StorageErrorCode.ACCESS_DENIED ||
    code === StorageErrorCode.OBJECT_NOT_FOUND ||
    code === StorageErrorCode.UPLOAD_NOT_FOUND ||
    code === StorageErrorCode.INVALID_REQUEST ||
    code === StorageErrorCode.PRECONDITION_FAILED ||
    code === StorageErrorCode.NOT_CONFIGURED
  );
}

function readPartNumber(value: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_PART_NUMBER ||
    value > MAX_PART_NUMBER
  ) {
    throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'partNumber');
  }
  return value;
}

function readByteCount(value: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > S3_MAX_SINGLE_UPLOAD_BYTES
  ) {
    throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'contentLength');
  }
  return value;
}

function readCompletedParts(
  parts: readonly CompletedPartInput[],
): CompletedPartInput[] {
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'completeParts');
  }
  const seen = new Set<number>();
  const copied: CompletedPartInput[] = [];
  for (const part of parts) {
    const partNumber = readPartNumber(part.partNumber);
    if (seen.has(partNumber)) {
      throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'completeParts');
    }
    seen.add(partNumber);
    if (typeof part.etag !== 'string' || !isOpaqueToken(part.etag, ETAG_MAX_LENGTH)) {
      throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'completeParts');
    }
    copied.push({ partNumber, etag: part.etag });
  }
  copied.sort((left, right) => left.partNumber - right.partNumber);
  return copied;
}

function assertPutBody(body: Buffer | Readable, contentLength: number): void {
  if (Buffer.isBuffer(body)) {
    if (body.length !== contentLength) {
      throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'putObject');
    }
    return;
  }
  if (!(body instanceof Readable)) {
    throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'putObject');
  }
}

function readListedPart(value: unknown): ListedPart {
  const record = asRecord(value, 'listParts', 'read');
  const partNumber = record.PartNumber;
  const size = record.Size;
  const etag = record.ETag;
  if (
    typeof partNumber !== 'number' ||
    !Number.isInteger(partNumber) ||
    partNumber < MIN_PART_NUMBER ||
    partNumber > MAX_PART_NUMBER ||
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < 0 ||
    typeof etag !== 'string' ||
    !isOpaqueToken(etag, ETAG_MAX_LENGTH)
  ) {
    throw new StorageError(StorageErrorCode.UNAVAILABLE, 'listParts');
  }
  return { partNumber, size, etag };
}

function readListedUpload(value: unknown): ListedMultipartUpload {
  const record = asRecord(value, 'listMultipartUploads', 'read');
  const key = record.Key;
  const uploadId = record.UploadId;
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    hasControlCharacter(key) ||
    typeof uploadId !== 'string' ||
    !isOpaqueToken(uploadId, UPLOAD_ID_MAX_LENGTH)
  ) {
    throw new StorageError(StorageErrorCode.UNAVAILABLE, 'listMultipartUploads');
  }
  const initiated = record.Initiated;
  if (
    initiated !== undefined &&
    initiated !== null &&
    !(initiated instanceof Date)
  ) {
    throw new StorageError(StorageErrorCode.UNAVAILABLE, 'listMultipartUploads');
  }
  return {
    key,
    uploadId,
    initiatedAt: initiated instanceof Date ? initiated : null,
  };
}

function readArray(
  record: Record<string, unknown>,
  field: string,
  operation: string,
): unknown[] {
  const value = record[field];
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new StorageError(StorageErrorCode.UNAVAILABLE, operation);
  }
  return value;
}

function asRecord(
  value: unknown,
  operation: string,
  kind: FailureKind,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    throw new StorageError(
      kind === 'mutation'
        ? StorageErrorCode.OPERATION_UNCERTAIN
        : StorageErrorCode.UNAVAILABLE,
      operation,
    );
  }
  return value as Record<string, unknown>;
}

function assertHttpSuccess(
  record: Record<string, unknown>,
  operation: string,
  kind: FailureKind,
): void {
  const metadata = record.$metadata;
  const status =
    typeof metadata === 'object' &&
    metadata !== null &&
    typeof (metadata as { httpStatusCode?: unknown }).httpStatusCode === 'number'
      ? (metadata as { httpStatusCode: number }).httpStatusCode
      : undefined;
  if (status === undefined || status < 200 || status >= 300) {
    throw new StorageError(
      kind === 'mutation'
        ? StorageErrorCode.OPERATION_UNCERTAIN
        : StorageErrorCode.UNAVAILABLE,
      operation,
    );
  }
}

function readString(
  record: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = record[field];
  return typeof value === 'string' ? value : undefined;
}

function optionalString(
  record: Record<string, unknown>,
  field: string,
): string | null {
  const value = readString(record, field);
  return value === undefined ? null : value;
}

function optionalToken(
  record: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | null {
  const value = readString(record, field);
  if (value === undefined) {
    return null;
  }
  if (!isOpaqueToken(value, maxLength)) {
    throw new StorageError(StorageErrorCode.UNAVAILABLE, 'etag');
  }
  return value;
}

const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readSessionId(value: string): string {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) {
    throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'sessionId');
  }
  return value.toLowerCase();
}

function readDerivativeInput(
  value: PutObjectInput['derivative'],
): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!SESSION_ID.test(value.jobId)) {
    throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'putObject');
  }
  if (
    !Number.isInteger(value.attempt) ||
    value.attempt < 1 ||
    value.attempt > MAX_ATTEMPT_NUMBER ||
    !Number.isInteger(value.fence) ||
    value.fence < 0 ||
    value.fence > 1_000_000
  ) {
    throw new StorageError(StorageErrorCode.INVALID_REQUEST, 'putObject');
  }
  return {
    [DERIVATIVE_JOB_METADATA_KEY]: value.jobId.toLowerCase(),
    [DERIVATIVE_ATTEMPT_METADATA_KEY]: String(value.attempt),
    [DERIVATIVE_FENCE_METADATA_KEY]: String(value.fence),
  };
}

function readDerivativeMetadata(
  record: Record<string, unknown>,
): DerivativeObjectMetadata | null {
  const metadata = record.Metadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return null;
  }
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(metadata)) {
    if (typeof value === 'string') {
      values.set(key.toLowerCase(), value.trim());
    }
  }
  const jobId = values.get(DERIVATIVE_JOB_METADATA_KEY) ?? '';
  const attempt = Number(values.get(DERIVATIVE_ATTEMPT_METADATA_KEY));
  const fence = Number(values.get(DERIVATIVE_FENCE_METADATA_KEY));
  if (!SESSION_ID.test(jobId)) {
    return null;
  }
  if (
    !Number.isInteger(attempt) ||
    attempt < 1 ||
    attempt > MAX_ATTEMPT_NUMBER ||
    !Number.isInteger(fence) ||
    fence < 0
  ) {
    return null;
  }
  return { jobId: jobId.toLowerCase(), attempt, fence };
}

/**
 * Reads only a UUID session id. Any other metadata value is ignored so a
 * client fingerprint or an unexpected string cannot identify the object.
 */
function readSessionMetadata(record: Record<string, unknown>): string | null {
  const metadata = record.Metadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return null;
  }
  let raw: unknown;
  for (const [key, value] of Object.entries(metadata)) {
    if (key.toLowerCase() === UPLOAD_SESSION_METADATA_KEY) {
      raw = value;
      break;
    }
  }
  if (typeof raw !== 'string' || !SESSION_ID.test(raw.trim())) {
    return null;
  }
  return raw.trim().toLowerCase();
}

function isOpaqueToken(value: string, maxLength: number): boolean {
  return (
    value.length >= 1 &&
    value.length <= maxLength &&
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

function readPresignedUrl(
  url: string,
  expected: {
    bucket: string;
    key: string;
    expiresInSeconds: number;
    partNumber?: number;
    uploadId?: string;
    requireContentLength: boolean;
  },
): { url: string; signedHeaders: readonly string[] } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new StorageError(StorageErrorCode.UNAVAILABLE, 'presign');
  }
  const signedHeaderValue = parsed.searchParams.get('X-Amz-SignedHeaders') ?? '';
  const signedHeaders = signedHeaderValue
    .split(';')
    .filter((header) => header.length > 0);
  const expires = parsed.searchParams.get('X-Amz-Expires');
  const partMatches =
    expected.partNumber === undefined ||
    parsed.searchParams.get('partNumber') === String(expected.partNumber);
  const uploadMatches =
    expected.uploadId === undefined ||
    parsed.searchParams.get('uploadId') === expected.uploadId;
  const contentLengthSigned =
    !expected.requireContentLength || signedHeaders.includes('content-length');
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== `/${expected.key}` ||
    !parsed.hostname.startsWith(`${expected.bucket}.`) ||
    expires !== String(expected.expiresInSeconds) ||
    !partMatches ||
    !uploadMatches ||
    !contentLengthSigned
  ) {
    throw new StorageError(StorageErrorCode.UNAVAILABLE, 'presign');
  }
  return { url, signedHeaders };
}
