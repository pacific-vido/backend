import { StorageError, StorageErrorCode } from '../../src/modules/storage/storage.errors.js';
import type {
  AbortMultipartUploadResult,
  CompleteMultipartUploadResult,
  CreateMultipartUploadResult,
  HeadObjectResult,
  ListMultipartUploadsResult,
  ListPartsResult,
  PresignedUploadPart,
} from '../../src/modules/storage/storage.types.js';

interface OpenUpload {
  createId: string;
  listId: string;
  sessionId: string | null;
  parts: Map<number, { size: number; etag: string }>;
}

/**
 * In-process stand-in for StorageService. List upload ids differ from create
 * ids on purpose. It never talks to a network or a production bucket.
 */
export class FakeObjectStorage {
  readonly bucket = 'pacificvido-dev-videos';
  enabled = true;
  createError: StorageError | null = null;
  completeError: StorageError | null = null;
  abortError: StorageError | null = null;
  headError: StorageError | null = null;
  createCalls = 0;
  completeCalls = 0;
  abortCalls = 0;
  presignGetCalls = 0;
  signedKeys: string[] = [];
  presignGetError: StorageError | null = null;
  private sequence = 0;
  private readonly uploads = new Map<string, OpenUpload>();
  beforeComplete: (() => Promise<void>) | null = null;
  afterAbort: ((storageKey: string) => void) | null = null;
  private readonly objects = new Map<
    string,
    {
      byteSize: number;
      mimeType: string | null;
      etag: string;
      sessionId: string | null;
    }
  >();

  isEnabled(): boolean {
    return this.enabled;
  }

  configuredBucket(): string | null {
    return this.enabled ? this.bucket : null;
  }

  async createMultipartUpload(input: {
    storageKey: string;
    mimeType: string;
    sessionId?: string;
  }): Promise<CreateMultipartUploadResult> {
    if (this.createError) {
      throw this.createError;
    }
    this.createCalls += 1;
    this.sequence += 1;
    const createId = `create-${this.sequence}`;
    this.uploads.set(input.storageKey, {
      createId,
      listId: `list-${this.sequence}`,
      sessionId: input.sessionId ?? null,
      parts: new Map(),
    });
    return { uploadId: createId };
  }

  plantObject(
    storageKey: string,
    byteSize: number,
    sessionId: string | null,
    etag = '"foreign"',
  ): void {
    this.objects.set(storageKey, {
      byteSize,
      mimeType: 'video/mp4',
      etag,
      sessionId,
    });
  }

  putPart(
    storageKey: string,
    partNumber: number,
    size: number,
    etag = `"etag-${partNumber}"`,
  ): void {
    const upload = this.uploads.get(storageKey);
    if (!upload) {
      throw new Error('fake upload is missing');
    }
    upload.parts.set(partNumber, { size, etag });
  }

  async presignUploadPart(input: {
    partNumber: number;
    contentLength: number;
    expiresInSeconds?: number;
  }): Promise<PresignedUploadPart> {
    return {
      url: `https://upload.test/part/${input.partNumber}?length=${input.contentLength}`,
      expiresInSeconds: input.expiresInSeconds ?? 900,
      contentLength: input.contentLength,
      partNumber: input.partNumber,
      signedHeaders: ['content-length'],
    };
  }

  async listParts(input: {
    storageKey: string;
    uploadId: string;
  }): Promise<ListPartsResult> {
    const upload = this.find(input.storageKey, input.uploadId);
    if (!upload) {
      throw new StorageError(StorageErrorCode.UPLOAD_NOT_FOUND, 'listParts');
    }
    return {
      parts: [...upload.parts.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([partNumber, part]) => ({
          partNumber,
          size: part.size,
          etag: part.etag,
        })),
    };
  }

  async completeMultipartUpload(input: {
    storageKey: string;
    uploadId: string;
    parts: readonly { partNumber: number; etag: string }[];
    ifNoneMatch?: boolean;
  }): Promise<CompleteMultipartUploadResult> {
    if (this.beforeComplete) {
      await this.beforeComplete();
    }
    this.completeCalls += 1;
    if (this.completeError) {
      throw this.completeError;
    }
    if (this.objects.has(input.storageKey) && input.ifNoneMatch === true) {
      throw new StorageError(
        StorageErrorCode.PRECONDITION_FAILED,
        'completeMultipartUpload',
      );
    }
    const upload = this.find(input.storageKey, input.uploadId);
    if (!upload) {
      throw new StorageError(
        StorageErrorCode.UPLOAD_NOT_FOUND,
        'completeMultipartUpload',
      );
    }
    const byteSize = input.parts.reduce((sum, part) => {
      return sum + (upload.parts.get(part.partNumber)?.size ?? 0);
    }, 0);
    this.objects.set(input.storageKey, {
      byteSize,
      mimeType: 'video/mp4',
      etag: '"object"',
      sessionId: upload.sessionId,
    });
    this.uploads.delete(input.storageKey);
    return { etag: '"object"' };
  }

  async abortMultipartUpload(input: {
    storageKey: string;
    uploadId: string;
  }): Promise<AbortMultipartUploadResult> {
    this.abortCalls += 1;
    if (this.abortError) {
      throw this.abortError;
    }
    const upload = this.find(input.storageKey, input.uploadId);
    if (!upload) {
      this.afterAbort?.(input.storageKey);
      return { outcome: 'UPLOAD_NOT_FOUND' };
    }
    this.uploads.delete(input.storageKey);
    this.afterAbort?.(input.storageKey);
    return { outcome: 'ABORTED' };
  }

  async presignGetObject(input: {
    storageKey: string;
    expiresInSeconds?: number;
  }): Promise<{ url: string; expiresInSeconds: number }> {
    this.presignGetCalls += 1;
    this.signedKeys.push(input.storageKey);
    if (this.presignGetError) {
      throw this.presignGetError;
    }
    const expiresInSeconds = input.expiresInSeconds ?? 300;
    return {
      url: `https://playback.test/${input.storageKey}?exp=${expiresInSeconds}`,
      expiresInSeconds,
    };
  }

  async headObject(input: { storageKey: string }): Promise<HeadObjectResult> {
    if (this.headError) {
      throw this.headError;
    }
    const object = this.objects.get(input.storageKey);
    if (!object) {
      return { exists: false };
    }
    return {
      exists: true,
      byteSize: object.byteSize,
      mimeType: object.mimeType,
      etag: object.etag,
      lastModified: new Date('2026-12-14T12:00:00.000Z'),
      sessionId: object.sessionId,
      derivative: null,
    };
  }

  async listMultipartUploads(input: {
    prefix: string;
  }): Promise<ListMultipartUploadsResult> {
    const uploads = [];
    for (const [key, upload] of this.uploads) {
      if (key.startsWith(input.prefix)) {
        uploads.push({
          key,
          uploadId: upload.listId,
          initiatedAt: new Date('2026-12-14T12:00:00.000Z'),
        });
      }
    }
    return { uploads };
  }

  reset(): void {
    this.createCalls = 0;
    this.completeCalls = 0;
    this.abortCalls = 0;
    this.presignGetCalls = 0;
    this.signedKeys = [];
    this.createError = null;
    this.completeError = null;
    this.abortError = null;
    this.headError = null;
    this.presignGetError = null;
    this.beforeComplete = null;
    this.afterAbort = null;
    this.uploads.clear();
    this.objects.clear();
  }

  private find(storageKey: string, uploadId: string): OpenUpload | undefined {
    const upload = this.uploads.get(storageKey);
    if (!upload) {
      return undefined;
    }
    if (upload.createId !== uploadId && upload.listId !== uploadId) {
      return undefined;
    }
    return upload;
  }
}
