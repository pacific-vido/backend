import { HttpException, Injectable, Logger } from '@nestjs/common';
import { originalStorageKey } from '../storage/storage-key.factory.js';
import { StorageErrorCode, isStorageError } from '../storage/storage.errors.js';
import type { HeadObjectResult } from '../storage/storage.types.js';
import { StorageService } from '../storage/storage.service.js';
import {
  classifyStoredObject,
  type StoredObjectView,
} from './domain/object-identity.js';
import { checkListedParts, type ClientUploadPart } from './domain/upload-parts.js';
import { planUploadParts } from './domain/part-plan.js';
import { UploadLifecycleService } from './upload-lifecycle.service.js';
import type { UploadSnapshot } from './upload-snapshot.js';
import { UploadFinalizeInterrupted } from './upload-test-hooks.js';
import { INITIALIZING_GRACE_MS } from './upload-timing.js';

export type UploadFinish =
  | { type: 'done' }
  | { type: 'incomplete' }
  | { type: 'mismatch' }
  | { type: 'unresolved' }
  | { type: 'conflict' };

const OBSERVATION_CAP = 1_000;

@Injectable()
export class UploadReconciliationService {
  private readonly logger = new Logger(UploadReconciliationService.name);
  private readonly emptyObservations = new Map<string, number>();

  constructor(
    private readonly lifecycle: UploadLifecycleService,
    private readonly storage: StorageService,
  ) {}

  async recoverInitializing(
    sessionId: string,
    now: Date,
  ): Promise<'open' | 'failed' | 'absent' | 'ambiguous' | 'unresolved'> {
    const snapshot = await this.lifecycle.loadSnapshot(sessionId);
    if (!snapshot) {
      return 'unresolved';
    }
    if (snapshot.status === 'OPEN' || snapshot.status === 'COMPLETED') {
      this.emptyObservations.delete(sessionId);
      return 'open';
    }
    if (snapshot.status !== 'INITIALIZING') {
      return 'failed';
    }
    if (!this.storage.isEnabled() || !this.sameTarget(snapshot)) {
      return 'unresolved';
    }
    let matches: { uploadId: string; key: string }[];
    try {
      const listed = await this.storage.listMultipartUploads({
        prefix: `videos/${snapshot.videoId}/original/`,
      });
      matches = listed.uploads.filter(
        (upload) => upload.key === snapshot.storageKey && upload.uploadId.length > 0,
      );
    } catch (error: unknown) {
      this.noteStorage(error);
      return 'unresolved';
    }
    if (matches.length > 1) {
      this.emptyObservations.delete(sessionId);
      return 'ambiguous';
    }
    if (matches.length === 1) {
      const opened = await this.lifecycle.markOpen(
        snapshot.sessionId,
        matches[0].uploadId,
      );
      this.emptyObservations.delete(sessionId);
      if (opened) {
        return 'open';
      }
      const fresh = await this.lifecycle.loadSnapshot(sessionId);
      return fresh?.status === 'OPEN' ? 'open' : 'unresolved';
    }
    const seen = this.emptyObservations.get(sessionId) ?? 0;
    this.rememberEmpty(sessionId, seen + 1);
    const aged =
      snapshot.createdAt.getTime() + INITIALIZING_GRACE_MS < now.getTime();
    if (seen >= 1 && aged) {
      const failed = await this.lifecycle.failInitializing(
        sessionId,
        'UPLOAD_CREATE_REJECTED',
        now,
      );
      if (failed) {
        this.emptyObservations.delete(sessionId);
        return 'failed';
      }
    }
    return 'absent';
  }

  async finishComplete(
    snapshot: UploadSnapshot,
    fence: number,
    operationId: string,
    clientParts: readonly ClientUploadPart[] | undefined,
    now: Date,
  ): Promise<UploadFinish> {
    if (!this.storage.isEnabled() || !this.sameTarget(snapshot) || snapshot.uploadId === null) {
      return { type: 'unresolved' };
    }
    const plan = planUploadParts(snapshot.declaredByteSize);
    if (
      !plan ||
      plan.partCount !== snapshot.partCount ||
      plan.partSizeBytes !== snapshot.partSizeBytes
    ) {
      return { type: 'conflict' };
    }
    const located = await this.readHead(snapshot);
    if (located.type !== 'absent') {
      if (located.type === 'match') {
        return this.completed(snapshot, fence, operationId, located.byteSize, now);
      }
      return { type: 'unresolved' };
    }
    let listed;
    try {
      listed = await this.storage.listParts({
        storageKey: snapshot.storageKey,
        uploadId: snapshot.uploadId,
      });
    } catch (error: unknown) {
      if (this.code(error) === StorageErrorCode.UPLOAD_NOT_FOUND) {
        return this.lost(snapshot, fence, operationId, now);
      }
      this.noteStorage(error);
      return { type: 'unresolved' };
    }
    const check = checkListedParts({
      plan,
      declaredByteSize: snapshot.declaredByteSize,
      listed: listed.parts,
      clientParts,
    });
    if (check !== 'ok') {
      const released = await this.lifecycle.releaseCompleteToOpen(
        snapshot.sessionId,
        fence,
        operationId,
      );
      if (!released) {
        return { type: 'conflict' };
      }
      return { type: check === 'INCOMPLETE' ? 'incomplete' : 'mismatch' };
    }
    let completedUpload: { etag: string };
    try {
      completedUpload = await this.storage.completeMultipartUpload({
        storageKey: snapshot.storageKey,
        uploadId: snapshot.uploadId,
        ifNoneMatch: true,
        parts: listed.parts.map((part) => ({
          partNumber: part.partNumber,
          etag: part.etag,
        })),
      });
    } catch (error: unknown) {
      this.noteStorage(error);
      const after = await this.readHead(snapshot);
      if (after.type === 'match') {
        return this.completed(snapshot, fence, operationId, after.byteSize, now);
      }
      return { type: 'unresolved' };
    }
    const confirmed = await this.readHead(snapshot, completedUpload.etag);
    if (confirmed.type !== 'match') {
      return { type: 'unresolved' };
    }
    return this.completed(snapshot, fence, operationId, confirmed.byteSize, now);
  }

  async finishAbort(
    snapshot: UploadSnapshot,
    fence: number,
    operationId: string,
    now: Date,
  ): Promise<UploadFinish> {
    if (!this.storage.isEnabled() || !this.sameTarget(snapshot)) {
      return { type: 'unresolved' };
    }
    const located = await this.readHead(snapshot);
    if (located.type === 'uncertain' || located.type === 'mismatch') {
      return { type: 'unresolved' };
    }
    if (located.type === 'match') {
      return this.objectRemains(snapshot, fence, operationId, located.byteSize, now);
    }
    if (snapshot.uploadId !== null) {
      try {
        await this.storage.abortMultipartUpload({
          storageKey: snapshot.storageKey,
          uploadId: snapshot.uploadId,
        });
      } catch (error: unknown) {
        this.noteStorage(error);
        return { type: 'unresolved' };
      }
    }
    const after = await this.readHead(snapshot);
    if (after.type === 'match') {
      return this.objectRemains(snapshot, fence, operationId, after.byteSize, now);
    }
    if (after.type !== 'absent') {
      return { type: 'unresolved' };
    }
    try {
      const applied = await this.lifecycle.finalizeAborted({
        sessionId: snapshot.sessionId,
        fence,
        operationId,
        now,
      });
      return applied === 'applied' ? { type: 'done' } : { type: 'conflict' };
    } catch (error: unknown) {
      return this.finishError(error);
    }
  }

  async recoverCompleting(sessionId: string, now: Date): Promise<UploadFinish> {
    const claimed = await this.lifecycle.reclaimExpired(sessionId, 'COMPLETE', now);
    if (claimed.type === 'terminal') {
      return { type: 'done' };
    }
    if (claimed.type !== 'ready') {
      return { type: claimed.type === 'in-progress' ? 'unresolved' : 'conflict' };
    }
    return this.finishComplete(
      claimed.snapshot,
      claimed.fence,
      claimed.operationId,
      undefined,
      now,
    );
  }

  async recoverAborting(sessionId: string, now: Date): Promise<UploadFinish> {
    const claimed = await this.lifecycle.reclaimExpired(sessionId, 'ABORT', now);
    if (claimed.type === 'terminal') {
      return { type: 'done' };
    }
    if (claimed.type !== 'ready') {
      return { type: claimed.type === 'in-progress' ? 'unresolved' : 'conflict' };
    }
    return this.finishAbort(
      claimed.snapshot,
      claimed.fence,
      claimed.operationId,
      now,
    );
  }

  private async completed(
    snapshot: UploadSnapshot,
    fence: number,
    operationId: string,
    byteSize: bigint,
    now: Date,
  ): Promise<UploadFinish> {
    try {
      const applied = await this.lifecycle.finalizeCompleted({
        sessionId: snapshot.sessionId,
        fence,
        operationId,
        byteSize,
        now,
      });
      return applied === 'applied' ? { type: 'done' } : { type: 'conflict' };
    } catch (error: unknown) {
      return this.finishError(error);
    }
  }

  private async objectRemains(
    snapshot: UploadSnapshot,
    fence: number,
    operationId: string,
    byteSize: bigint,
    now: Date,
  ): Promise<UploadFinish> {
    try {
      const applied = await this.lifecycle.finalizeObjectRemains({
        sessionId: snapshot.sessionId,
        fence,
        operationId,
        byteSize,
        now,
      });
      return applied === 'applied' ? { type: 'done' } : { type: 'conflict' };
    } catch (error: unknown) {
      return this.finishError(error);
    }
  }

  private async lost(
    snapshot: UploadSnapshot,
    fence: number,
    operationId: string,
    now: Date,
  ): Promise<UploadFinish> {
    const head = await this.readHead(snapshot);
    if (head.type === 'match') {
      return this.completed(snapshot, fence, operationId, head.byteSize, now);
    }
    if (head.type !== 'absent') {
      return { type: 'unresolved' };
    }
    try {
      const applied = await this.lifecycle.finalizeLost({
        sessionId: snapshot.sessionId,
        fence,
        operationId,
        now,
      });
      return applied === 'applied' ? { type: 'done' } : { type: 'conflict' };
    } catch (error: unknown) {
      return this.finishError(error);
    }
  }

  /**
   * Storage observation used by the sweeper. Errors stay uncertain so a
   * reservation is not released from an unknown head.
   */
  async inspectObject(snapshot: UploadSnapshot): Promise<StoredObjectView> {
    if (!this.storage.isEnabled() || !this.sameTarget(snapshot)) {
      return { type: 'uncertain' };
    }
    return this.readHead(snapshot);
  }

  private async readHead(
    snapshot: UploadSnapshot,
    expectedEtag?: string,
  ): Promise<StoredObjectView> {
    let head: HeadObjectResult;
    try {
      head = await this.storage.headObject({ storageKey: snapshot.storageKey });
    } catch (error: unknown) {
      this.noteStorage(error);
      return { type: 'uncertain' };
    }
    return classifyStoredObject({
      sessionId: snapshot.sessionId,
      declaredByteSize: snapshot.declaredByteSize,
      head,
      expectedEtag,
    });
  }

  private sameTarget(snapshot: UploadSnapshot): boolean {
    if (this.storage.configuredBucket() !== snapshot.bucket) {
      return false;
    }
    try {
      return (
        snapshot.storageKey ===
        originalStorageKey(snapshot.videoId, snapshot.sessionId)
      );
    } catch {
      return false;
    }
  }

  private finishError(error: unknown): UploadFinish {
    if (error instanceof UploadFinalizeInterrupted) {
      return { type: 'unresolved' };
    }
    if (error instanceof HttpException) {
      throw error;
    }
    this.logger.error(`Upload finalization was not stored (${errorName(error)})`);
    return { type: 'unresolved' };
  }

  private rememberEmpty(sessionId: string, count: number): void {
    if (this.emptyObservations.size >= OBSERVATION_CAP) {
      const oldest = this.emptyObservations.keys().next().value;
      if (oldest !== undefined) {
        this.emptyObservations.delete(oldest);
      }
    }
    this.emptyObservations.set(sessionId, count);
  }

  private noteStorage(error: unknown): void {
    const code = this.code(error) ?? 'Error';
    this.logger.warn(`Upload storage observation ${code}`);
  }

  private code(error: unknown): string | undefined {
    return isStorageError(error) ? error.code : undefined;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
