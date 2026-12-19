import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  VideoUploadSessionStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { uploadSweeperScope } from './upload-access.js';
import { UploadLifecycleService } from './upload-lifecycle.service.js';
import { UploadReconciliationService } from './upload-reconciliation.service.js';
import type { UploadSnapshot } from './upload-snapshot.js';
import {
  INITIALIZING_GRACE_MS,
  SWEEP_BATCH,
  SWEEP_CONCURRENCY,
  SWEEP_INTERVAL_MS,
} from './upload-timing.js';

type SweepKind = 'initializing' | 'expired' | 'completing' | 'aborting';

interface SweepItem {
  id: string;
  kind: SweepKind;
}

/**
 * One sweeper cycle per process. It does not start in tests, when storage is
 * off, or when UPLOAD_SWEEPER=off. Production also stays idle until
 * UPLOAD_SWEEPER=on and UPLOAD_SWEEPER_CONFIRM are set, and then only the
 * canary owner's sessions are collected unless uploads are explicitly enabled
 * for everyone. Database locks are not held across R2 calls.
 */
@Injectable()
export class UploadSweeperService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UploadSweeperService.name);
  private running = false;
  private ownerId: string | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: UploadLifecycleService,
    private readonly reconciliation: UploadReconciliationService,
    private readonly storage: StorageService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.UPLOAD_SWEEPER === 'off') {
      return;
    }
    if (!this.storage.isEnabled() || !uploadSweeperScope(process.env).allowed) {
      return;
    }
    this.timer = setInterval(() => {
      void this.sweep().catch(() => {
        this.logger.error('Upload sweeper failed');
      });
    }, SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async sweep(now = new Date()): Promise<number> {
    if (!this.storage.isEnabled() || this.running) {
      return 0;
    }
    const scope = uploadSweeperScope(process.env);
    if (!scope.allowed) {
      return 0;
    }
    this.ownerId = scope.ownerId;
    this.running = true;
    try {
      const items = await this.collect(now);
      await mapPool(items, SWEEP_CONCURRENCY, async (item) => {
        await this.handle(item, now);
      });
      return items.length;
    } finally {
      this.running = false;
    }
  }

  private async collect(now: Date): Promise<SweepItem[]> {
    const grace = new Date(now.getTime() - INITIALIZING_GRACE_MS);
    const [initializing, expired, stuck] = await Promise.all([
      this.prisma.videoUploadSession.findMany({
        where: {
          ...this.ownerFilter(),
          status: VideoUploadSessionStatus.INITIALIZING,
          updatedAt: { lt: grace },
        },
        orderBy: { updatedAt: 'asc' },
        take: SWEEP_BATCH,
        select: { id: true },
      }),
      this.prisma.videoUploadSession.findMany({
        where: {
          ...this.ownerFilter(),
          status: VideoUploadSessionStatus.OPEN,
          expiresAt: { lt: now },
        },
        orderBy: { expiresAt: 'asc' },
        take: SWEEP_BATCH,
        select: { id: true },
      }),
      this.prisma.videoUploadSession.findMany({
        where: {
          ...this.ownerFilter(),
          status: {
            in: [
              VideoUploadSessionStatus.COMPLETING,
              VideoUploadSessionStatus.ABORTING,
            ],
          },
          OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
        },
        orderBy: { leaseUntil: 'asc' },
        take: SWEEP_BATCH,
        select: { id: true, status: true },
      }),
    ]);
    return [
      ...initializing.map((row) => ({ id: row.id, kind: 'initializing' as const })),
      ...expired.map((row) => ({ id: row.id, kind: 'expired' as const })),
      ...stuck.map((row) => ({
        id: row.id,
        kind:
          row.status === VideoUploadSessionStatus.ABORTING
            ? ('aborting' as const)
            : ('completing' as const),
      })),
    ];
  }

  private ownerFilter(): { video: { ownerId: string } } | Record<string, never> {
    return this.ownerId === null ? {} : { video: { ownerId: this.ownerId } };
  }

  private async handle(item: SweepItem, now: Date): Promise<void> {
    try {
      if (item.kind === 'initializing') {
        await this.reconciliation.recoverInitializing(item.id, now);
        return;
      }
      if (item.kind === 'expired') {
        await this.expire(item.id, now);
        return;
      }
      if (item.kind === 'completing') {
        await this.reconciliation.recoverCompleting(item.id, now);
        return;
      }
      await this.reconciliation.recoverAborting(item.id, now);
    } catch (error: unknown) {
      this.logger.error(
        `Upload sweeper item failed (${error instanceof Error ? error.name : 'Error'})`,
      );
    }
  }

  /**
   * Head and abort run before the database expiry. An unconfirmed abort or a
   * late object keeps the session open, so the quota reservation stays.
   */
  private async expire(sessionId: string, now: Date): Promise<void> {
    const snapshot = await this.lifecycle.loadSnapshot(sessionId);
    if (!snapshot || snapshot.status !== 'OPEN' || snapshot.expiresAt >= now) {
      return;
    }
    const seen = await this.reconciliation.inspectObject(snapshot);
    if (seen.type === 'match') {
      await this.recoverExpiredObject(snapshot);
      return;
    }
    if (seen.type !== 'absent') {
      return;
    }
    if (snapshot.uploadId !== null) {
      try {
        await this.storage.abortMultipartUpload({
          storageKey: snapshot.storageKey,
          uploadId: snapshot.uploadId,
        });
      } catch (error: unknown) {
        this.logger.warn(
          `Expired upload abort was not confirmed (${error instanceof Error ? error.name : 'Error'})`,
        );
        return;
      }
      const after = await this.reconciliation.inspectObject(snapshot);
      if (after.type === 'match') {
        await this.recoverExpiredObject(snapshot);
        return;
      }
      if (after.type !== 'absent') {
        return;
      }
    }
    await this.lifecycle.expireOpen(sessionId, now);
  }

  private async recoverExpiredObject(snapshot: UploadSnapshot): Promise<void> {
    const claimed = await this.lifecycle.claimOpenForRecovery(
      snapshot.sessionId,
      new Date(),
    );
    if (claimed.type !== 'ready') {
      return;
    }
    await this.reconciliation.finishComplete(
      claimed.snapshot,
      claimed.fence,
      claimed.operationId,
      undefined,
      new Date(),
    );
  }
}

async function mapPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  let index = 0;
  const lanes = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (;;) {
        const current = index;
        index += 1;
        if (current >= items.length) {
          return;
        }
        await worker(items[current]);
      }
    }),
  );
}
