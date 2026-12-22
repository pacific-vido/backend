import {
  Injectable,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { isUuid } from '../auth/auth-ids.js';
import { StorageErrorCode, isStorageError } from '../storage/storage.errors.js';
import { StorageService } from '../storage/storage.service.js';
import { isSha256Hex } from './domain/limits.js';
import { confirmedByteSize, partContentLength, planUploadParts } from './domain/part-plan.js';
import {
  uploadCreateRequestHash,
  videoCreateRequestHash,
} from './domain/request-hash.js';
import type { ClientUploadPart } from './domain/upload-parts.js';
import { resolveVideoUploads, uploadActorAllowed } from './upload-access.js';
import { ownsVideo } from './policies/video-access.policy.js';
import { UploadLifecycleService } from './upload-lifecycle.service.js';
import { UploadRateLimitService } from './upload-rate-limit.service.js';
import { UploadReconciliationService } from './upload-reconciliation.service.js';
import type { UploadFinish } from './upload-reconciliation.service.js';
import {
  decimal,
  progressRatio,
  type UploadCreatedBody,
  type UploadPartUrl,
  type UploadSessionBody,
  type UploadSnapshot,
  type UploadTerminalBody,
} from './upload-snapshot.js';
import {
  isClientVideoMime,
  uploadPartTtlSeconds,
} from './upload-timing.js';
import {
  VideoCode,
  videoConflict,
  videoHttp,
  videoNotFound,
  videoValidation,
} from './video-api.error.js';

const DEFINITE_CREATE = new Set<string>([
  StorageErrorCode.ACCESS_DENIED,
  StorageErrorCode.INVALID_REQUEST,
  StorageErrorCode.NOT_CONFIGURED,
  StorageErrorCode.OBJECT_NOT_FOUND,
  StorageErrorCode.PRECONDITION_FAILED,
  StorageErrorCode.UPLOAD_NOT_FOUND,
]);

export interface CreatedUpload {
  statusCode: 200 | 201;
  body: UploadCreatedBody;
}

@Injectable()
export class UploadSessionsService {
  private readonly logger = new Logger(UploadSessionsService.name);

  constructor(
    private readonly lifecycle: UploadLifecycleService,
    private readonly reconciliation: UploadReconciliationService,
    private readonly storage: StorageService,
    private readonly rateLimit: UploadRateLimitService,
  ) {}

  async createVideo(
    actorId: string,
    input: {
      title: string;
      description?: string;
      declaredByteSize: string;
      mimeType: string;
      fileFingerprint: string;
      roomId?: string;
    },
    idempotencyKey: string | undefined,
    now = new Date(),
  ): Promise<CreatedUpload> {
    this.assertProductionUpload(actorId);
    const parsed = this.parseCreate(input);
    const key = this.readIdempotencyKey(idempotencyKey);
    const requestHash = videoCreateRequestHash({
      title: parsed.title,
      description: parsed.description,
      declaredByteSize: parsed.declaredByteSize,
      mimeType: parsed.mimeType,
      fileFingerprint: parsed.fileFingerprint,
      roomId: parsed.roomId,
    });
    const created = await this.lifecycle.createLibraryVideo(
      actorId,
      { ...parsed, idempotencyKey: key, requestHash },
      now,
    );
    const snapshot = await this.ensureMultipart(created.snapshot, created.replayed, now);
    return {
      statusCode: created.replayed ? 200 : 201,
      body: await this.createdBody(snapshot),
    };
  }

  async createUpload(
    actorId: string,
    videoId: string,
    input: {
      declaredByteSize: string;
      mimeType: string;
      fileFingerprint: string;
    },
    idempotencyKey: string | undefined,
    now = new Date(),
  ): Promise<CreatedUpload> {
    this.assertProductionUpload(actorId);
    const declaredByteSize = this.parseByteSize(input.declaredByteSize);
    const mimeType = this.parseMime(input.mimeType);
    const fileFingerprint = this.parseFingerprint(input.fileFingerprint);
    const key = this.readIdempotencyKey(idempotencyKey);
    if (!isUuid(videoId)) {
      throw videoNotFound();
    }
    const requestHash = uploadCreateRequestHash({
      videoId,
      declaredByteSize,
      mimeType,
      fileFingerprint,
    });
    const created = await this.lifecycle.createFollowUpUpload(
      actorId,
      {
        videoId,
        declaredByteSize,
        mimeType,
        fileFingerprint,
        idempotencyKey: key,
        requestHash,
      },
      now,
    );
    const snapshot = await this.ensureMultipart(created.snapshot, created.replayed, now);
    return {
      statusCode: created.replayed ? 200 : 201,
      body: await this.createdBody(snapshot),
    };
  }

  async getSession(
    actorId: string,
    videoId: string,
    sessionId: string,
    fileFingerprint: string | undefined,
    now = new Date(),
  ): Promise<UploadSessionBody> {
    this.assertProductionUpload(actorId);
    const snapshot = await this.requireOwnerSession(actorId, videoId, sessionId);
    const fingerprintMatches = this.fingerprintAllows(snapshot, fileFingerprint);
    const confirmed = fingerprintMatches
      ? await this.confirmedParts(snapshot)
      : [];
    const confirmedBytes = confirmedByteSize(
      { partSizeBytes: snapshot.partSizeBytes, partCount: snapshot.partCount },
      snapshot.declaredByteSize,
      confirmed.map((part) => part.partNumber),
    );
    return {
      sessionId: snapshot.sessionId,
      videoId: snapshot.videoId,
      status: snapshot.status,
      processingStatus: snapshot.processingStatus,
      declaredByteSize: decimal(snapshot.declaredByteSize),
      partSize: decimal(snapshot.partSizeBytes),
      partCount: snapshot.partCount,
      expiresAt: snapshot.expiresAt.toISOString(),
      resumable: fingerprintMatches && this.resumable(snapshot, now),
      confirmedParts: confirmed,
      confirmedByteSize: decimal(confirmedBytes),
      progress: progressRatio(confirmedBytes, snapshot.declaredByteSize),
      failureCode: snapshot.errorCode,
    };
  }

  async issueParts(
    actorId: string,
    videoId: string,
    sessionId: string,
    partNumbers: readonly number[],
    fileFingerprint: string | undefined,
    now = new Date(),
  ): Promise<{ parts: UploadPartUrl[] }> {
    this.assertProductionUpload(actorId);
    const snapshot = await this.requireOwnerSession(actorId, videoId, sessionId);
    this.assertFingerprint(snapshot, fileFingerprint);
    if (!this.resumable(snapshot, now)) {
      throw videoHttp(
        HttpStatus.CONFLICT,
        VideoCode.SESSION_CLOSED,
        'This upload session is closed.',
      );
    }
    if (!this.rateLimit.tryConsume(actorId, now)) {
      throw videoHttp(
        HttpStatus.TOO_MANY_REQUESTS,
        VideoCode.RATE_LIMITED,
        'Too many part URL requests. Try again later.',
      );
    }
    const unique = this.readPartNumbers(snapshot, partNumbers);
    return { parts: await this.presign(snapshot, unique, now) };
  }

  async complete(
    actorId: string,
    videoId: string,
    sessionId: string,
    clientParts: readonly ClientUploadPart[],
    fileFingerprint: string | undefined,
    now = new Date(),
  ): Promise<UploadTerminalBody> {
    this.assertProductionUpload(actorId);
    this.assertClientParts(clientParts);
    if (fileFingerprint !== undefined && !isSha256Hex(fileFingerprint)) {
      throw videoValidation('fileFingerprint is invalid');
    }
    const claimed = await this.lifecycle.claim(
      actorId,
      videoId,
      sessionId,
      'COMPLETE',
      now,
      fileFingerprint,
    );
    if (claimed.type === 'terminal') {
      this.assertFingerprint(claimed.snapshot, fileFingerprint);
      return terminalBody(claimed.snapshot);
    }
    if (claimed.type === 'ready') {
      this.assertFingerprint(claimed.snapshot, fileFingerprint);
      const finish = await this.reconciliation.finishComplete(
        claimed.snapshot,
        claimed.fence,
        claimed.operationId,
        clientParts,
        now,
      );
      this.throwFinish(finish);
      return this.terminalFrom(claimed.snapshot.sessionId);
    }
    this.throwClaim(claimed.type);
  }

  async abort(
    actorId: string,
    videoId: string,
    sessionId: string,
    now = new Date(),
  ): Promise<UploadTerminalBody> {
    let claimed = await this.lifecycle.claim(actorId, videoId, sessionId, 'ABORT', now);
    if (claimed.type === 'initializing') {
      const recovered = await this.reconciliation.recoverInitializing(sessionId, now);
      if (recovered === 'absent') {
        await this.lifecycle.failInitializing(sessionId, 'UPLOAD_ABORTED', now);
        return this.terminalFrom(sessionId);
      }
      if (recovered === 'failed') {
        return this.terminalFrom(sessionId);
      }
      if (recovered !== 'open') {
        throw videoHttp(
          HttpStatus.SERVICE_UNAVAILABLE,
          VideoCode.CONFLICT,
          'Upload cancellation is not confirmed yet. Retry later.',
        );
      }
      claimed = await this.lifecycle.claim(actorId, videoId, sessionId, 'ABORT', now);
    }
    if (claimed.type === 'terminal') {
      return terminalBody(claimed.snapshot);
    }
    if (claimed.type === 'ready') {
      const finish = await this.reconciliation.finishAbort(
        claimed.snapshot,
        claimed.fence,
        claimed.operationId,
        now,
      );
      this.throwFinish(finish);
      return this.terminalFrom(claimed.snapshot.sessionId);
    }
    this.throwClaim(claimed.type);
  }

  private async ensureMultipart(
    snapshot: UploadSnapshot,
    replayed: boolean,
    now: Date,
  ): Promise<UploadSnapshot> {
    if (snapshot.status !== 'INITIALIZING') {
      return (await this.lifecycle.loadSnapshot(snapshot.sessionId)) ?? snapshot;
    }
    if (replayed) {
      await this.reconciliation.recoverInitializing(snapshot.sessionId, now);
      return (await this.lifecycle.loadSnapshot(snapshot.sessionId)) ?? snapshot;
    }
    try {
      const created = await this.storage.createMultipartUpload({
        storageKey: snapshot.storageKey,
        mimeType: snapshot.mimeType,
        sessionId: snapshot.sessionId,
      });
      await this.lifecycle.markOpen(snapshot.sessionId, created.uploadId);
    } catch (error: unknown) {
      if (this.definiteCreateFailure(error)) {
        await this.lifecycle.failInitializing(
          snapshot.sessionId,
          'UPLOAD_CREATE_REJECTED',
          now,
        );
        throw videoHttp(
          HttpStatus.SERVICE_UNAVAILABLE,
          VideoCode.CONFLICT,
          'Upload initialization was rejected.',
        );
      }
      this.logger.warn(
        `Upload initialization is unconfirmed (${isStorageError(error) ? error.code : 'Error'})`,
      );
      throw videoHttp(
        HttpStatus.SERVICE_UNAVAILABLE,
        VideoCode.CONFLICT,
        'Upload initialization is not confirmed. Retry with the same Idempotency-Key.',
      );
    }
    return (await this.lifecycle.loadSnapshot(snapshot.sessionId)) ?? snapshot;
  }

  private async createdBody(snapshot: UploadSnapshot): Promise<UploadCreatedBody> {
    const parts =
      snapshot.status === 'OPEN' && snapshot.uploadId !== null
        ? await this.presign(
            snapshot,
            Array.from({ length: snapshot.partCount }, (_, index) => index + 1),
            new Date(),
          )
        : [];
    return {
      videoId: snapshot.videoId,
      sessionId: snapshot.sessionId,
      status: snapshot.status,
      processingStatus: snapshot.processingStatus,
      partSize: decimal(snapshot.partSizeBytes),
      partCount: snapshot.partCount,
      expiresAt: snapshot.expiresAt.toISOString(),
      failureCode: snapshot.errorCode,
      parts,
    };
  }

  private async presign(
    snapshot: UploadSnapshot,
    partNumbers: readonly number[],
    now: Date,
  ): Promise<UploadPartUrl[]> {
    if (snapshot.uploadId === null) {
      throw videoHttp(
        HttpStatus.CONFLICT,
        VideoCode.SESSION_CLOSED,
        'This upload session is closed.',
      );
    }
    const ttl = uploadPartTtlSeconds(snapshot.expiresAt, now);
    if (ttl === undefined) {
      throw videoHttp(
        HttpStatus.CONFLICT,
        VideoCode.SESSION_CLOSED,
        'This upload session is closed.',
      );
    }
    const plan = {
      partSizeBytes: snapshot.partSizeBytes,
      partCount: snapshot.partCount,
    };
    const parts: UploadPartUrl[] = [];
    for (const partNumber of partNumbers) {
      const contentLength = partContentLength(
        plan,
        snapshot.declaredByteSize,
        partNumber,
      );
      if (contentLength === undefined) {
        throw videoValidation('partNumbers are invalid');
      }
      const signed = await this.storage.presignUploadPart({
        storageKey: snapshot.storageKey,
        uploadId: snapshot.uploadId,
        partNumber,
        contentLength,
        expiresInSeconds: ttl,
      });
      parts.push({
        partNumber,
        url: signed.url,
        contentLength: decimal(contentLength),
      });
    }
    return parts;
  }

  private async confirmedParts(
    snapshot: UploadSnapshot,
  ): Promise<{ partNumber: number; etag: string; size: string }[]> {
    if (
      snapshot.uploadId === null ||
      (snapshot.status !== 'OPEN' && snapshot.status !== 'COMPLETING')
    ) {
      return [];
    }
    try {
      const listed = await this.storage.listParts({
        storageKey: snapshot.storageKey,
        uploadId: snapshot.uploadId,
      });
      return listed.parts.map((part) => ({
        partNumber: part.partNumber,
        etag: part.etag,
        size: decimal(part.size),
      }));
    } catch (error: unknown) {
      this.logger.warn(
        `Upload part list was not read (${isStorageError(error) ? error.code : 'Error'})`,
      );
      throw videoHttp(
        HttpStatus.SERVICE_UNAVAILABLE,
        VideoCode.CONFLICT,
        'Upload progress is not confirmed yet. Retry later.',
      );
    }
  }

  private async requireOwnerSession(
    actorId: string,
    videoId: string,
    sessionId: string,
  ): Promise<UploadSnapshot> {
    if (!isUuid(videoId) || !isUuid(sessionId)) {
      throw videoNotFound();
    }
    const snapshot = await this.lifecycle.loadSnapshot(sessionId);
    if (!snapshot || snapshot.videoId !== videoId || !ownsVideo(actorId, snapshot.ownerId)) {
      throw videoNotFound();
    }
    if (snapshot.disabledAt !== null) {
      throw videoHttp(401, VideoCode.UNAUTHENTICATED, 'Authentication is required.');
    }
    if (snapshot.deletedAt !== null) {
      throw videoNotFound();
    }
    return snapshot;
  }

  private async terminalFrom(sessionId: string): Promise<UploadTerminalBody> {
    const snapshot = await this.lifecycle.loadSnapshot(sessionId);
    if (!snapshot) {
      throw videoNotFound();
    }
    return terminalBody(snapshot);
  }

  private throwFinish(finish: UploadFinish): void {
    if (finish.type === 'done') {
      return;
    }
    if (finish.type === 'incomplete') {
      throw videoConflict('Upload parts are incomplete.');
    }
    if (finish.type === 'mismatch') {
      throw videoConflict('Upload parts do not match the declared object.');
    }
    if (finish.type === 'conflict') {
      throw videoConflict('This upload conflicts with another operation.');
    }
    throw videoHttp(
      HttpStatus.SERVICE_UNAVAILABLE,
      VideoCode.CONFLICT,
      'The storage result is not confirmed. Retry later.',
    );
  }

  private throwClaim(type: string): never {
    if (type === 'unauthorized') {
      throw videoHttp(401, VideoCode.UNAUTHENTICATED, 'Authentication is required.');
    }
    if (type === 'not-found') {
      throw videoNotFound();
    }
    if (type === 'closed') {
      throw videoHttp(
        HttpStatus.CONFLICT,
        VideoCode.SESSION_CLOSED,
        'This upload session is closed.',
      );
    }
    if (type === 'in-progress') {
      throw videoConflict('Another upload operation is in progress.');
    }
    if (type === 'initializing') {
      throw videoConflict('This upload is not open yet.');
    }
    throw videoConflict('This upload conflicts with another operation.');
  }

  private parseCreate(input: {
    title: string;
    description?: string;
    declaredByteSize: string;
    mimeType: string;
    fileFingerprint: string;
    roomId?: string;
  }): {
    title: string;
    description: string;
    declaredByteSize: bigint;
    mimeType: string;
    fileFingerprint: string;
    roomId: string | null;
  } {
    const title = input.title.trim();
    const description = (input.description ?? '').trim();
    if (title.length < 1 || title.length > 200) {
      throw videoValidation('title is invalid');
    }
    if (description.length > 5000) {
      throw videoValidation('description is invalid');
    }
    if (input.roomId !== undefined && !isUuid(input.roomId)) {
      throw videoValidation('roomId must be a UUID');
    }
    return {
      title,
      description,
      declaredByteSize: this.parseByteSize(input.declaredByteSize),
      mimeType: this.parseMime(input.mimeType),
      fileFingerprint: this.parseFingerprint(input.fileFingerprint),
      roomId: input.roomId ?? null,
    };
  }

  private parseByteSize(value: string): bigint {
    if (!/^[1-9]\d{0,10}$/.test(value)) {
      throw videoValidation('declaredByteSize is invalid');
    }
    const parsed = BigInt(value);
    if (planUploadParts(parsed) === undefined) {
      throw videoValidation('declaredByteSize is invalid');
    }
    return parsed;
  }

  private parseMime(value: string): string {
    if (!isClientVideoMime(value)) {
      throw videoValidation('mimeType is invalid');
    }
    return value;
  }

  private parseFingerprint(value: string): string {
    if (!isSha256Hex(value)) {
      throw videoValidation('fileFingerprint is invalid');
    }
    return value;
  }

  private readIdempotencyKey(value: string | undefined): string {
    if (value === undefined || value.trim().length === 0) {
      throw videoHttp(
        HttpStatus.BAD_REQUEST,
        VideoCode.IDEMPOTENCY_KEY_REQUIRED,
        'Idempotency-Key is required.',
      );
    }
    const key = value.trim();
    if (!isUuid(key)) {
      throw videoValidation('Idempotency-Key must be a UUID');
    }
    return key.toLowerCase();
  }

  private fingerprintAllows(
    snapshot: UploadSnapshot,
    fileFingerprint: string | undefined,
  ): boolean {
    if (fileFingerprint === undefined) {
      return true;
    }
    if (!isSha256Hex(fileFingerprint)) {
      throw videoValidation('fileFingerprint is invalid');
    }
    return fileFingerprint === snapshot.fileFingerprint;
  }

  private assertFingerprint(
    snapshot: UploadSnapshot,
    fileFingerprint: string | undefined,
  ): void {
    if (!this.fingerprintAllows(snapshot, fileFingerprint)) {
      throw videoConflict('The file fingerprint does not match this upload session.');
    }
  }

  private resumable(snapshot: UploadSnapshot, now: Date): boolean {
    return snapshot.status === 'OPEN' && snapshot.expiresAt > now && snapshot.uploadId !== null;
  }

  private readPartNumbers(
    snapshot: UploadSnapshot,
    partNumbers: readonly number[],
  ): number[] {
    const unique = new Set<number>();
    for (const partNumber of partNumbers) {
      if (
        !Number.isInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > snapshot.partCount ||
        unique.has(partNumber)
      ) {
        throw videoValidation('partNumbers are invalid');
      }
      unique.add(partNumber);
    }
    return [...unique];
  }

  private assertClientParts(parts: readonly ClientUploadPart[]): void {
    const seen = new Set<number>();
    for (const part of parts) {
      if (
        !Number.isInteger(part.partNumber) ||
        part.partNumber < 1 ||
        part.etag.trim().length < 1 ||
        seen.has(part.partNumber)
      ) {
        throw videoValidation('parts are invalid');
      }
      seen.add(part.partNumber);
    }
  }

  private definiteCreateFailure(error: unknown): boolean {
    return isStorageError(error) && DEFINITE_CREATE.has(error.code);
  }

  /**
   * Production new uploads and continuation stay on the server allowlist.
   * Abort is not checked here, so the owner can still cancel their session.
   */
  private assertProductionUpload(actorId: string): void {
    if (uploadActorAllowed(resolveVideoUploads(process.env), actorId, 'continue')) {
      return;
    }
    throw videoHttp(
      HttpStatus.FORBIDDEN,
      VideoCode.FORBIDDEN,
      'Video uploads are disabled.',
    );
  }
}

function terminalBody(snapshot: UploadSnapshot): UploadTerminalBody {
  return {
    videoId: snapshot.videoId,
    sessionId: snapshot.sessionId,
    status: snapshot.status,
    processingStatus: snapshot.processingStatus,
    failureCode: snapshot.errorCode,
  };
}
