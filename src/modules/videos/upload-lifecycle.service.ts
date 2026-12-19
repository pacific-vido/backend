import { randomUUID } from 'node:crypto';
import {
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import {
  Prisma,
  VideoFileKind,
  VideoProcessingJobStatus,
  VideoProcessingStatus,
  VideoUploadSessionStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { lockRoomRow } from '../../database/locks/room-lock.js';
import { lockUserRow } from '../../database/locks/user-lock.js';
import {
  lockUploadSessionRow,
  lockVideoRow,
} from '../../database/locks/video-lock.js';
import { isUuid } from '../auth/auth-ids.js';
import { ROOM_NOT_FOUND_MESSAGE } from '../rooms/policies/room-access.policy.js';
import { roomRoleFrom } from '../rooms/policies/room-access.policy.js';
import { originalStorageKey } from '../storage/storage-key.factory.js';
import { StorageService } from '../storage/storage.service.js';
import { planUploadParts } from './domain/part-plan.js';
import { assessUploadQuota } from './domain/quota.js';
import {
  ownsVideo,
  placementDecision,
  processingAllowed,
} from './policies/video-access.policy.js';
import type { UploadSnapshot } from './upload-snapshot.js';
import {
  runBeforeUploadFinalize,
  StaleUploadFence,
} from './upload-test-hooks.js';
import { UPLOAD_OPERATION_LEASE_MS, UPLOAD_SESSION_TTL_MS } from './upload-timing.js';
import {
  VideoCode,
  videoConflict,
  videoHttp,
  videoNotFound,
  videoValidation,
} from './video-api.error.js';

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;

const ACTIVE_STATUSES = [
  VideoUploadSessionStatus.INITIALIZING,
  VideoUploadSessionStatus.OPEN,
  VideoUploadSessionStatus.COMPLETING,
  VideoUploadSessionStatus.ABORTING,
] as const;

export interface CreateUploadResult {
  replayed: boolean;
  snapshot: UploadSnapshot;
}

export type ClaimResult =
  | {
      type: 'ready';
      snapshot: UploadSnapshot;
      fence: number;
      operationId: string;
    }
  | { type: 'terminal'; snapshot: UploadSnapshot }
  | { type: 'initializing'; snapshot: UploadSnapshot }
  | { type: 'not-found' }
  | { type: 'unauthorized' }
  | { type: 'closed' }
  | { type: 'conflict' }
  | { type: 'in-progress' };

export interface LibraryVideoInput {
  title: string;
  description: string;
  declaredByteSize: bigint;
  mimeType: string;
  fileFingerprint: string;
  roomId: string | null;
  idempotencyKey: string;
  requestHash: string;
}

export interface FollowUpUploadInput {
  videoId: string;
  declaredByteSize: bigint;
  mimeType: string;
  fileFingerprint: string;
  idempotencyKey: string;
  requestHash: string;
}

interface SessionRow {
  id: string;
  videoId: string;
  initiatedById: string;
  status: VideoUploadSessionStatus;
  declaredByteSize: bigint;
  partSizeBytes: number;
  partCount: number;
  mimeType: string;
  fileFingerprint: string;
  expiresAt: Date;
  fence: number;
  operationId: string | null;
  leaseUntil: Date | null;
  errorCode: string | null;
  uploadId: string | null;
  storageKey: string;
  bucket: string;
  createdAt: Date;
  resolvedAt: Date | null;
  requestHash: string | null;
  video: {
    ownerId: string;
    title: string;
    description: string;
    visibility: UploadSnapshot['visibility'];
    processingStatus: UploadSnapshot['processingStatus'];
    moderationStatus: UploadSnapshot['moderationStatus'];
    deletedAt: Date | null;
    owner: { disabledAt: Date | null };
  };
}

const sessionInclude = {
  video: {
    select: {
      ownerId: true,
      title: true,
      description: true,
      visibility: true,
      processingStatus: true,
      moderationStatus: true,
      deletedAt: true,
      owner: { select: { disabledAt: true } },
    },
  },
} as const;

@Injectable()
export class UploadLifecycleService {
  private readonly logger = new Logger(UploadLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async createLibraryVideo(
    actorId: string,
    input: LibraryVideoInput,
    now: Date,
  ): Promise<CreateUploadResult> {
    const bucket = this.requireBucket();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await this.requireActiveUser(tx, actorId);
        const replay = await this.findReplay(
          tx,
          actorId,
          input.idempotencyKey,
          input.requestHash,
        );
        if (replay) {
          return replay;
        }
        if (input.roomId !== null) {
          await lockRoomRow(tx, input.roomId);
          await this.requirePlacement(tx, input.roomId, actorId);
        }
        await this.requireQuota(tx, actorId, input.declaredByteSize);
        const plan = planUploadParts(input.declaredByteSize);
        if (!plan) {
          throw videoValidation('declaredByteSize is invalid');
        }
        const videoId = randomUUID();
        const sessionId = randomUUID();
        await tx.video.create({
          data: {
            id: videoId,
            ownerId: actorId,
            title: input.title,
            description: input.description,
          },
        });
        await tx.videoUploadSession.create({
          data: this.sessionData({
            sessionId,
            videoId,
            actorId,
            bucket,
            declaredByteSize: input.declaredByteSize,
            plan,
            mimeType: input.mimeType,
            fileFingerprint: input.fileFingerprint,
            idempotencyKey: input.idempotencyKey,
            requestHash: input.requestHash,
            now,
          }),
        });
        if (input.roomId !== null) {
          await tx.roomVideo.create({
            data: {
              roomId: input.roomId,
              videoId,
              addedById: actorId,
            },
          });
        }
        const snapshot = await this.readSession(tx, sessionId);
        if (!snapshot) {
          throw new Error('Upload session was not readable after insert');
        }
        return { replayed: false, snapshot };
      }, TRANSACTION_OPTIONS);
    } catch (error: unknown) {
      return this.afterCreate(error, actorId, input.idempotencyKey, input.requestHash);
    }
  }

  async createFollowUpUpload(
    actorId: string,
    input: FollowUpUploadInput,
    now: Date,
  ): Promise<CreateUploadResult> {
    const bucket = this.requireBucket();
    if (!isUuid(input.videoId)) {
      throw videoNotFound();
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        await this.requireActiveUser(tx, actorId);
        const replay = await this.findReplay(
          tx,
          actorId,
          input.idempotencyKey,
          input.requestHash,
        );
        if (replay) {
          return replay;
        }
        await lockVideoRow(tx, input.videoId);
        const video = await tx.video.findUnique({
          where: { id: input.videoId },
          select: {
            ownerId: true,
            deletedAt: true,
            processingStatus: true,
          },
        });
        if (!video || video.deletedAt !== null || !ownsVideo(actorId, video.ownerId)) {
          throw videoNotFound();
        }
        const original = await tx.videoFile.findFirst({
          where: { videoId: input.videoId, kind: VideoFileKind.ORIGINAL },
          select: { id: true },
        });
        if (original) {
          throw videoHttp(
            409,
            VideoCode.RETRY_NOT_ALLOWED,
            'The original file cannot be replaced.',
          );
        }
        if (
          video.processingStatus !== VideoProcessingStatus.UPLOADING &&
          video.processingStatus !== VideoProcessingStatus.FAILED
        ) {
          throw videoHttp(
            409,
            VideoCode.RETRY_NOT_ALLOWED,
            'This video cannot start another upload.',
          );
        }
        const active = await tx.videoUploadSession.findFirst({
          where: {
            videoId: input.videoId,
            status: { in: [...ACTIVE_STATUSES] },
          },
          select: { id: true },
        });
        if (active) {
          throw videoHttp(
            409,
            VideoCode.CONFLICT,
            'An upload is already in progress for this video.',
          );
        }
        await this.requireQuota(tx, actorId, input.declaredByteSize);
        const plan = planUploadParts(input.declaredByteSize);
        if (!plan) {
          throw videoValidation('declaredByteSize is invalid');
        }
        const sessionId = randomUUID();
        await tx.videoUploadSession.create({
          data: this.sessionData({
            sessionId,
            videoId: input.videoId,
            actorId,
            bucket,
            declaredByteSize: input.declaredByteSize,
            plan,
            mimeType: input.mimeType,
            fileFingerprint: input.fileFingerprint,
            idempotencyKey: input.idempotencyKey,
            requestHash: input.requestHash,
            now,
          }),
        });
        const snapshot = await this.readSession(tx, sessionId);
        if (!snapshot) {
          throw new Error('Upload session was not readable after insert');
        }
        return { replayed: false, snapshot };
      }, TRANSACTION_OPTIONS);
    } catch (error: unknown) {
      return this.afterCreate(error, actorId, input.idempotencyKey, input.requestHash);
    }
  }

  async markOpen(sessionId: string, uploadId: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockUploadGraph(tx, sessionId);
      if (!locked) {
        return false;
      }
      const updated = await tx.videoUploadSession.updateMany({
        where: {
          id: sessionId,
          status: VideoUploadSessionStatus.INITIALIZING,
          uploadId: null,
        },
        data: {
          status: VideoUploadSessionStatus.OPEN,
          uploadId,
        },
      });
      return updated.count === 1;
    }, TRANSACTION_OPTIONS);
  }

  async failInitializing(sessionId: string, errorCode: string, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockUploadGraph(tx, sessionId);
      if (!locked) {
        return false;
      }
      const updated = await tx.videoUploadSession.updateMany({
        where: {
          id: sessionId,
          status: VideoUploadSessionStatus.INITIALIZING,
        },
        data: {
          status: VideoUploadSessionStatus.FAILED,
          errorCode,
          resolvedAt: now,
          operationId: null,
          leaseUntil: null,
        },
      });
      if (updated.count !== 1) {
        return false;
      }
      const snapshot = await this.readSession(tx, sessionId);
      if (!snapshot) {
        return false;
      }
      await tx.video.updateMany({
        where: {
          id: snapshot.videoId,
          processingStatus: VideoProcessingStatus.UPLOADING,
          deletedAt: null,
        },
        data: { processingStatus: VideoProcessingStatus.FAILED },
      });
      return true;
    }, TRANSACTION_OPTIONS);
  }

  async loadSnapshot(sessionId: string): Promise<UploadSnapshot | undefined> {
    return this.readSession(this.prisma, sessionId);
  }

  async claim(
    actorId: string,
    videoId: string,
    sessionId: string,
    kind: 'COMPLETE' | 'ABORT',
    now: Date,
    fileFingerprint?: string,
  ): Promise<ClaimResult> {
    if (!isUuid(videoId) || !isUuid(sessionId) || !isUuid(actorId)) {
      return { type: 'not-found' };
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actorId);
        const actor = await tx.user.findUnique({
          where: { id: actorId },
          select: { disabledAt: true },
        });
        if (!actor || actor.disabledAt !== null) {
          return { type: 'unauthorized' };
        }
        await lockVideoRow(tx, videoId);
        await lockUploadSessionRow(tx, sessionId);
        const snapshot = await this.readSession(tx, sessionId);
        if (
          !snapshot ||
          snapshot.videoId !== videoId ||
          !ownsVideo(actorId, snapshot.ownerId) ||
          snapshot.deletedAt !== null
        ) {
          return { type: 'not-found' };
        }
        return this.applyClaim(tx, snapshot, kind, now, fileFingerprint);
      }, TRANSACTION_OPTIONS);
    } catch (error: unknown) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(`Upload claim was not stored (${errorName(error)})`);
      throw new InternalServerErrorException('Upload claim could not be completed');
    }
  }

  /**
   * Sweeper recovery. Disabled owners and soft-deleted videos stay eligible
   * so a finished object can be registered without starting processing.
   */
  async reclaimExpired(
    sessionId: string,
    kind: 'COMPLETE' | 'ABORT',
    now: Date,
  ): Promise<ClaimResult> {
    if (!isUuid(sessionId)) {
      return { type: 'not-found' };
    }
    const preview = await this.prisma.videoUploadSession.findUnique({
      where: { id: sessionId },
      select: { initiatedById: true, videoId: true },
    });
    if (!preview) {
      return { type: 'not-found' };
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, preview.initiatedById);
        await lockVideoRow(tx, preview.videoId);
        await lockUploadSessionRow(tx, sessionId);
        const snapshot = await this.readSession(tx, sessionId);
        if (!snapshot) {
          return { type: 'not-found' };
        }
        const expected =
          kind === 'COMPLETE'
            ? VideoUploadSessionStatus.COMPLETING
            : VideoUploadSessionStatus.ABORTING;
        if (snapshot.status !== expected) {
          if (this.isTerminal(snapshot.status)) {
            return { type: 'terminal', snapshot };
          }
          return { type: 'conflict' };
        }
        if (snapshot.leaseUntil !== null && snapshot.leaseUntil > now) {
          return { type: 'in-progress' };
        }
        return this.writeClaim(tx, snapshot, expected, now);
      }, TRANSACTION_OPTIONS);
    } catch (error: unknown) {
      this.logger.error(`Upload reclaim was not stored (${errorName(error)})`);
      throw new InternalServerErrorException('Upload reclaim could not be completed');
    }
  }

  /** Used when an expired OPEN upload already has a confirmed object. */
  async claimOpenForRecovery(sessionId: string, now: Date): Promise<ClaimResult> {
    if (!isUuid(sessionId)) {
      return { type: 'not-found' };
    }
    const preview = await this.prisma.videoUploadSession.findUnique({
      where: { id: sessionId },
      select: { initiatedById: true, videoId: true },
    });
    if (!preview) {
      return { type: 'not-found' };
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockUserRow(tx, preview.initiatedById);
        await lockVideoRow(tx, preview.videoId);
        await lockUploadSessionRow(tx, sessionId);
        const snapshot = await this.readSession(tx, sessionId);
        if (!snapshot || snapshot.status !== VideoUploadSessionStatus.OPEN) {
          return snapshot && this.isTerminal(snapshot.status)
            ? { type: 'terminal', snapshot }
            : { type: 'conflict' };
        }
        if (snapshot.uploadId === null) {
          return { type: 'conflict' };
        }
        return this.writeClaim(
          tx,
          snapshot,
          VideoUploadSessionStatus.COMPLETING,
          now,
        );
      }, TRANSACTION_OPTIONS);
    } catch (error: unknown) {
      this.logger.error(`Upload recovery claim was not stored (${errorName(error)})`);
      throw new InternalServerErrorException('Upload recovery could not be completed');
    }
  }

  async releaseCompleteToOpen(
    sessionId: string,
    fence: number,
    operationId: string,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockUploadGraph(tx, sessionId);
      if (!locked) {
        return false;
      }
      const updated = await tx.videoUploadSession.updateMany({
        where: {
          id: sessionId,
          status: VideoUploadSessionStatus.COMPLETING,
          fence,
          operationId,
        },
        data: {
          status: VideoUploadSessionStatus.OPEN,
          operationId: null,
          leaseUntil: null,
          errorCode: null,
          resolvedAt: null,
        },
      });
      return updated.count === 1;
    }, TRANSACTION_OPTIONS);
  }

  async finalizeCompleted(input: {
    sessionId: string;
    fence: number;
    operationId: string;
    byteSize: bigint;
    now: Date;
  }): Promise<'applied' | 'stale'> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await runBeforeUploadFinalize();
        const locked = await this.lockUploadGraph(tx, input.sessionId);
        if (!locked) {
          throw new StaleUploadFence();
        }
        const updated = await tx.videoUploadSession.updateMany({
          where: {
            id: input.sessionId,
            status: VideoUploadSessionStatus.COMPLETING,
            fence: input.fence,
            operationId: input.operationId,
          },
          data: {
            status: VideoUploadSessionStatus.COMPLETED,
            operationId: null,
            leaseUntil: null,
            errorCode: null,
            resolvedAt: input.now,
          },
        });
        if (updated.count !== 1) {
          throw new StaleUploadFence();
        }
        const snapshot = await this.readSession(tx, input.sessionId);
        if (!snapshot) {
          throw new StaleUploadFence();
        }
        await this.registerOriginal(tx, snapshot, input.byteSize);
        await this.queueProcessing(tx, snapshot);
      }, TRANSACTION_OPTIONS);
      return 'applied';
    } catch (error: unknown) {
      if (error instanceof StaleUploadFence) {
        return 'stale';
      }
      throw error;
    }
  }

  async finalizeAborted(input: {
    sessionId: string;
    fence: number;
    operationId: string;
    now: Date;
  }): Promise<'applied' | 'stale'> {
    return this.finishTerminal({
      ...input,
      status: VideoUploadSessionStatus.ABORTED,
      errorCode: 'UPLOAD_ABORTED',
      registerOriginal: false,
      byteSize: 0n,
    });
  }

  async finalizeObjectRemains(input: {
    sessionId: string;
    fence: number;
    operationId: string;
    byteSize: bigint;
    now: Date;
  }): Promise<'applied' | 'stale'> {
    return this.finishTerminal({
      ...input,
      status: VideoUploadSessionStatus.FAILED,
      errorCode: 'ABORT_OBJECT_REMAINS',
      registerOriginal: true,
    });
  }

  async finalizeLost(input: {
    sessionId: string;
    fence: number;
    operationId: string;
    now: Date;
  }): Promise<'applied' | 'stale'> {
    return this.finishTerminal({
      ...input,
      status: VideoUploadSessionStatus.FAILED,
      errorCode: 'UPLOAD_LOST',
      registerOriginal: false,
      byteSize: 0n,
    });
  }

  async expireOpen(sessionId: string, now: Date): Promise<UploadSnapshot | undefined> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockUploadGraph(tx, sessionId);
      if (!locked) {
        return undefined;
      }
      const updated = await tx.videoUploadSession.updateMany({
        where: {
          id: sessionId,
          status: VideoUploadSessionStatus.OPEN,
          expiresAt: { lt: now },
        },
        data: {
          status: VideoUploadSessionStatus.EXPIRED,
          errorCode: 'UPLOAD_EXPIRED',
          resolvedAt: now,
          operationId: null,
          leaseUntil: null,
        },
      });
      if (updated.count !== 1) {
        return undefined;
      }
      const snapshot = await this.readSession(tx, sessionId);
      if (!snapshot) {
        return undefined;
      }
      await tx.video.updateMany({
        where: {
          id: snapshot.videoId,
          processingStatus: VideoProcessingStatus.UPLOADING,
          deletedAt: null,
        },
        data: { processingStatus: VideoProcessingStatus.FAILED },
      });
      return snapshot;
    }, TRANSACTION_OPTIONS);
  }

  private async finishTerminal(input: {
    sessionId: string;
    fence: number;
    operationId: string;
    now: Date;
    status: 'ABORTED' | 'FAILED';
    errorCode: string;
    registerOriginal: boolean;
    byteSize: bigint;
  }): Promise<'applied' | 'stale'> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await runBeforeUploadFinalize();
        const locked = await this.lockUploadGraph(tx, input.sessionId);
        if (!locked) {
          throw new StaleUploadFence();
        }
        const updated = await tx.videoUploadSession.updateMany({
          where: {
            id: input.sessionId,
            status: {
              in: [
                VideoUploadSessionStatus.COMPLETING,
                VideoUploadSessionStatus.ABORTING,
              ],
            },
            fence: input.fence,
            operationId: input.operationId,
          },
          data: {
            status: input.status,
            errorCode: input.errorCode,
            resolvedAt: input.now,
            operationId: null,
            leaseUntil: null,
          },
        });
        if (updated.count !== 1) {
          throw new StaleUploadFence();
        }
        const snapshot = await this.readSession(tx, input.sessionId);
        if (!snapshot) {
          throw new StaleUploadFence();
        }
        if (input.registerOriginal) {
          await this.registerOriginal(tx, snapshot, input.byteSize);
        }
        await tx.video.updateMany({
          where: {
            id: snapshot.videoId,
            deletedAt: null,
            processingStatus: {
              in: [
                VideoProcessingStatus.UPLOADING,
                VideoProcessingStatus.FAILED,
              ],
            },
          },
          data: { processingStatus: VideoProcessingStatus.FAILED },
        });
      }, TRANSACTION_OPTIONS);
      return 'applied';
    } catch (error: unknown) {
      if (error instanceof StaleUploadFence) {
        return 'stale';
      }
      throw error;
    }
  }

  /**
   * User, then video, then session. The room is not locked here because these
   * transactions do not write it. A room write locks the room after the user
   * and before the video. Database locks end when the transaction ends, so
   * callers must not invoke R2 inside the same transaction.
   */
  private async lockUploadGraph(
    tx: Prisma.TransactionClient,
    sessionId: string,
  ): Promise<boolean> {
    const preview = await tx.videoUploadSession.findUnique({
      where: { id: sessionId },
      select: { initiatedById: true, videoId: true },
    });
    if (!preview) {
      return false;
    }
    await lockUserRow(tx, preview.initiatedById);
    await lockVideoRow(tx, preview.videoId);
    await lockUploadSessionRow(tx, sessionId);
    return true;
  }

  private async registerOriginal(
    tx: Prisma.TransactionClient,
    snapshot: UploadSnapshot,
    byteSize: bigint,
  ): Promise<void> {
    const existing = await tx.videoFile.findFirst({
      where: { videoId: snapshot.videoId, kind: VideoFileKind.ORIGINAL },
      select: { id: true },
    });
    if (existing) {
      return;
    }
    await tx.videoFile.create({
      data: {
        videoId: snapshot.videoId,
        kind: VideoFileKind.ORIGINAL,
        bucket: snapshot.bucket,
        storageKey: snapshot.storageKey,
        byteSize,
        mimeType: snapshot.mimeType,
      },
    });
  }

  private async queueProcessing(
    tx: Prisma.TransactionClient,
    snapshot: UploadSnapshot,
  ): Promise<void> {
    const fresh = await this.readSession(tx, snapshot.sessionId);
    if (!fresh || !processingAllowed(fresh)) {
      return;
    }
    if (
      fresh.processingStatus !== VideoProcessingStatus.UPLOADING &&
      fresh.processingStatus !== VideoProcessingStatus.FAILED
    ) {
      return;
    }
    const activeJob = await tx.videoProcessingJob.findFirst({
      where: {
        videoId: fresh.videoId,
        status: {
          in: [
            VideoProcessingJobStatus.PENDING,
            VideoProcessingJobStatus.RUNNING,
          ],
        },
      },
      select: { id: true },
    });
    if (activeJob) {
      return;
    }
    const original = await tx.videoFile.findFirst({
      where: { videoId: fresh.videoId, kind: VideoFileKind.ORIGINAL },
      select: { id: true },
    });
    if (!original) {
      return;
    }
    await tx.videoProcessingJob.create({
      data: {
        videoId: fresh.videoId,
        sourceFileId: original.id,
        status: VideoProcessingJobStatus.PENDING,
      },
    });
    await tx.video.update({
      where: { id: fresh.videoId },
      data: { processingStatus: VideoProcessingStatus.PROCESSING },
    });
  }

  private isTerminal(status: VideoUploadSessionStatus): boolean {
    return (
      status === VideoUploadSessionStatus.COMPLETED ||
      status === VideoUploadSessionStatus.ABORTED ||
      status === VideoUploadSessionStatus.EXPIRED ||
      status === VideoUploadSessionStatus.FAILED
    );
  }

  private async applyClaim(
    tx: Prisma.TransactionClient,
    snapshot: UploadSnapshot,
    kind: 'COMPLETE' | 'ABORT',
    now: Date,
    fileFingerprint?: string,
  ): Promise<ClaimResult> {
    if (kind === 'COMPLETE') {
      if (snapshot.status === VideoUploadSessionStatus.COMPLETED) {
        return { type: 'terminal', snapshot };
      }
      if (
        snapshot.status === VideoUploadSessionStatus.ABORTED ||
        snapshot.status === VideoUploadSessionStatus.EXPIRED ||
        snapshot.status === VideoUploadSessionStatus.FAILED
      ) {
        return { type: 'closed' };
      }
      if (snapshot.status === VideoUploadSessionStatus.ABORTING) {
        return { type: 'conflict' };
      }
      if (snapshot.status === VideoUploadSessionStatus.INITIALIZING) {
        return { type: 'initializing', snapshot };
      }
      if (snapshot.status === VideoUploadSessionStatus.OPEN && snapshot.expiresAt <= now) {
        return { type: 'closed' };
      }
      if (
        snapshot.status === VideoUploadSessionStatus.COMPLETING &&
        snapshot.leaseUntil !== null &&
        snapshot.leaseUntil > now
      ) {
        return { type: 'in-progress' };
      }
      if (snapshot.uploadId === null) {
        return { type: 'conflict' };
      }
      if (
        fileFingerprint !== undefined &&
        fileFingerprint !== snapshot.fileFingerprint
      ) {
        throw videoConflict('The file fingerprint does not match this upload session.');
      }
      return this.writeClaim(tx, snapshot, VideoUploadSessionStatus.COMPLETING, now);
    }
    if (
      snapshot.status === VideoUploadSessionStatus.ABORTED ||
      snapshot.status === VideoUploadSessionStatus.EXPIRED ||
      snapshot.status === VideoUploadSessionStatus.FAILED
    ) {
      return { type: 'terminal', snapshot };
    }
    if (snapshot.status === VideoUploadSessionStatus.COMPLETED) {
      return { type: 'conflict' };
    }
    if (snapshot.status === VideoUploadSessionStatus.COMPLETING) {
      return { type: 'conflict' };
    }
    if (snapshot.status === VideoUploadSessionStatus.INITIALIZING) {
      return { type: 'initializing', snapshot };
    }
    if (
      snapshot.status === VideoUploadSessionStatus.ABORTING &&
      snapshot.leaseUntil !== null &&
      snapshot.leaseUntil > now
    ) {
      return { type: 'in-progress' };
    }
    return this.writeClaim(tx, snapshot, VideoUploadSessionStatus.ABORTING, now);
  }

  private async writeClaim(
    tx: Prisma.TransactionClient,
    snapshot: UploadSnapshot,
    status: 'COMPLETING' | 'ABORTING',
    now: Date,
  ): Promise<ClaimResult> {
    const operationId = randomUUID();
    const fence = snapshot.fence + 1;
    const leaseUntil = new Date(now.getTime() + UPLOAD_OPERATION_LEASE_MS);
    const updated = await tx.videoUploadSession.updateMany({
      where: {
        id: snapshot.sessionId,
        status: snapshot.status,
        fence: snapshot.fence,
      },
      data: {
        status,
        fence,
        operationId,
        leaseUntil,
        errorCode: null,
        resolvedAt: null,
      },
    });
    if (updated.count !== 1) {
      return { type: 'conflict' };
    }
    return {
      type: 'ready',
      fence,
      operationId,
      snapshot: {
        ...snapshot,
        status,
        fence,
        operationId,
        leaseUntil,
        errorCode: null,
        resolvedAt: null,
      },
    };
  }

  private sessionData(input: {
    sessionId: string;
    videoId: string;
    actorId: string;
    bucket: string;
    declaredByteSize: bigint;
    plan: { partSizeBytes: number; partCount: number };
    mimeType: string;
    fileFingerprint: string;
    idempotencyKey: string;
    requestHash: string;
    now: Date;
  }) {
    return {
      id: input.sessionId,
      videoId: input.videoId,
      initiatedById: input.actorId,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      status: VideoUploadSessionStatus.INITIALIZING,
      bucket: input.bucket,
      storageKey: originalStorageKey(input.videoId, input.sessionId),
      declaredByteSize: input.declaredByteSize,
      partSizeBytes: input.plan.partSizeBytes,
      partCount: input.plan.partCount,
      mimeType: input.mimeType,
      fileFingerprint: input.fileFingerprint,
      expiresAt: new Date(input.now.getTime() + UPLOAD_SESSION_TTL_MS),
      fence: 0,
    };
  }

  private async findReplay(
    tx: Prisma.TransactionClient,
    actorId: string,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<CreateUploadResult | undefined> {
    const existing = await tx.videoUploadSession.findFirst({
      where: { initiatedById: actorId, idempotencyKey },
      include: sessionInclude,
    });
    if (!existing) {
      return undefined;
    }
    if (existing.requestHash !== requestHash) {
      throw videoHttp(
        409,
        VideoCode.IDEMPOTENCY_CONFLICT,
        'Idempotency-Key was already used with a different request.',
      );
    }
    return { replayed: true, snapshot: toSnapshot(existing) };
  }

  private async afterCreate(
    error: unknown,
    actorId: string,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<CreateUploadResult> {
    if (error instanceof HttpException) {
      throw error;
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const existing = await this.prisma.videoUploadSession.findFirst({
        where: { initiatedById: actorId, idempotencyKey },
        include: sessionInclude,
      });
      if (existing && existing.requestHash === requestHash) {
        return { replayed: true, snapshot: toSnapshot(existing) };
      }
      if (existing) {
        throw videoHttp(
          409,
          VideoCode.IDEMPOTENCY_CONFLICT,
          'Idempotency-Key was already used with a different request.',
        );
      }
      throw videoHttp(
        409,
        VideoCode.CONFLICT,
        'An upload is already in progress for this video.',
      );
    }
    this.logger.error(`Upload session was not stored (${errorName(error)})`);
    throw new InternalServerErrorException('Upload session could not be created');
  }

  private async requireActiveUser(
    tx: Prisma.TransactionClient,
    actorId: string,
  ): Promise<void> {
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: { disabledAt: true },
    });
    if (!actor || actor.disabledAt !== null) {
      throw videoHttp(401, VideoCode.UNAUTHENTICATED, 'Authentication is required.');
    }
  }

  private async requirePlacement(
    tx: Prisma.TransactionClient,
    roomId: string,
    actorId: string,
  ): Promise<void> {
    const room = await tx.room.findUnique({
      where: { id: roomId },
      select: { ownerId: true },
    });
    if (!room) {
      throw videoNotFound(ROOM_NOT_FOUND_MESSAGE);
    }
    const member =
      room.ownerId === actorId
        ? null
        : await tx.roomMember.findUnique({
            where: { roomId_userId: { roomId, userId: actorId } },
            select: { role: true },
          });
    const decision = placementDecision(
      roomRoleFrom(room.ownerId, actorId, member?.role ?? null),
    );
    if (decision === 'missing') {
      throw videoNotFound(ROOM_NOT_FOUND_MESSAGE);
    }
    if (decision === 'forbidden') {
      throw videoHttp(
        403,
        VideoCode.FORBIDDEN,
        'Only the room owner or an editor can place a video in this room.',
      );
    }
  }

  private async requireQuota(
    tx: Prisma.TransactionClient,
    actorId: string,
    requestedBytes: bigint,
  ): Promise<void> {
    const stored = await tx.videoFile.aggregate({
      where: {
        kind: VideoFileKind.ORIGINAL,
        video: { ownerId: actorId },
      },
      _sum: { byteSize: true },
    });
    const active = await tx.videoUploadSession.findMany({
      where: {
        initiatedById: actorId,
        status: { in: [...ACTIVE_STATUSES] },
        video: { files: { none: { kind: VideoFileKind.ORIGINAL } } },
      },
      select: { declaredByteSize: true },
    });
    let reserved = 0n;
    for (const session of active) {
      reserved += session.declaredByteSize;
    }
    const decision = assessUploadQuota({
      storedOriginalBytes: stored._sum.byteSize ?? 0n,
      activeReservationBytes: reserved,
      activeSessionCount: active.length,
      requestedBytes,
    });
    if (decision === 'QUOTA_EXCEEDED') {
      throw videoHttp(
        409,
        VideoCode.QUOTA_EXCEEDED,
        'Original storage quota is exceeded.',
      );
    }
    if (decision === 'UPLOAD_LIMIT') {
      throw videoHttp(
        409,
        VideoCode.UPLOAD_LIMIT,
        'The active upload limit is reached.',
      );
    }
    if (decision === 'VALIDATION') {
      throw videoValidation('declaredByteSize is invalid');
    }
  }

  private requireBucket(): string {
    const bucket = this.storage.configuredBucket();
    if (bucket === null) {
      throw videoHttp(
        503,
        VideoCode.STORAGE_NOT_CONFIGURED,
        'Object storage is not configured.',
      );
    }
    return bucket;
  }

  private async readSession(
    db: PrismaService | Prisma.TransactionClient,
    sessionId: string,
  ): Promise<UploadSnapshot | undefined> {
    const row = await db.videoUploadSession.findUnique({
      where: { id: sessionId },
      include: sessionInclude,
    });
    return row ? toSnapshot(row) : undefined;
  }
}

function toSnapshot(row: SessionRow): UploadSnapshot {
  return {
    videoId: row.videoId,
    sessionId: row.id,
    ownerId: row.video.ownerId,
    status: row.status,
    processingStatus: row.video.processingStatus,
    moderationStatus: row.video.moderationStatus,
    visibility: row.video.visibility,
    title: row.video.title,
    description: row.video.description,
    deletedAt: row.video.deletedAt,
    disabledAt: row.video.owner.disabledAt,
    declaredByteSize: row.declaredByteSize,
    partSizeBytes: row.partSizeBytes,
    partCount: row.partCount,
    mimeType: row.mimeType,
    fileFingerprint: row.fileFingerprint,
    expiresAt: row.expiresAt,
    fence: row.fence,
    operationId: row.operationId,
    leaseUntil: row.leaseUntil,
    errorCode: row.errorCode,
    uploadId: row.uploadId,
    storageKey: row.storageKey,
    bucket: row.bucket,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
