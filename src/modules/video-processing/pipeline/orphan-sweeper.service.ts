import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { DEV_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import type { HeadObjectResult } from '../../storage/storage.types.js';
import { ORPHAN_BATCH_LIMIT } from '../worker.constants.js';
import type { OrphanJobSource } from '../queue/orphan-job.source.js';
import { delayWithSignal } from '../queue/processing-delay.js';
import {
  candidateKeys,
  lostAttemptNumbers,
  orphanObjectDecision,
  type OrphanJobRow,
} from './orphan-sweep.policy.js';

export interface OrphanSweepReport {
  overlapped: boolean;
  deleted: number;
  kept: number;
  absent: number;
  errors: number;
}

export interface OrphanObjectStore {
  headObject(input: { storageKey: string; abortSignal?: AbortSignal }): Promise<HeadObjectResult>;
  deleteObject(input: { storageKey: string; abortSignal?: AbortSignal }): Promise<{ deleted: true }>;
}

export interface OrphanSweeperOptions {
  bucket: string;
  graceMs: number;
  destructive?: boolean;
  now?: () => Date;
}

@Injectable()
export class OrphanSweeperService {
  private readonly logger = new Logger(OrphanSweeperService.name);
  private active = false;
  private afterId: string | null = null;

  constructor(
    private readonly jobs: OrphanJobSource,
    private readonly storage: OrphanObjectStore,
    private readonly options: OrphanSweeperOptions,
  ) {}

  async sweepOnce(input?: {
    destructive?: boolean;
    signal?: AbortSignal;
    now?: Date;
  }): Promise<OrphanSweepReport> {
    if (this.active) {
      return { overlapped: true, deleted: 0, kept: 0, absent: 0, errors: 0 };
    }
    this.active = true;
    const report: OrphanSweepReport = {
      overlapped: false,
      deleted: 0,
      kept: 0,
      absent: 0,
      errors: 0,
    };
    try {
      if (this.options.bucket !== DEV_VIDEO_BUCKET) {
        report.errors += 1;
        return report;
      }
      const now = input?.now ?? this.options.now?.() ?? new Date();
      const destructive = input?.destructive ?? this.options.destructive ?? false;
      const cutoff = new Date(now.getTime() - this.options.graceMs);
      let rows: OrphanJobRow[];
      try {
        rows = await this.jobs.list({
          cutoff,
          limit: ORPHAN_BATCH_LIMIT,
          afterId: this.afterId,
        });
      } catch (error: unknown) {
        this.logger.error(`Orphan sweep read failed (${errorName(error)})`);
        report.errors += 1;
        return report;
      }
      if (rows.length < ORPHAN_BATCH_LIMIT) {
        this.afterId = null;
      } else {
        this.afterId = rows[rows.length - 1]?.id ?? null;
      }
      for (const job of rows) {
        if (input?.signal?.aborted) {
          break;
        }
        await this.sweepJob(job, now, destructive, input?.signal, report);
      }
      return report;
    } finally {
      this.active = false;
    }
  }

  private async sweepJob(
    job: OrphanJobRow,
    now: Date,
    destructive: boolean,
    signal: AbortSignal | undefined,
    report: OrphanSweepReport,
  ): Promise<void> {
    const lost = lostAttemptNumbers(job, now, this.options.graceMs);
    if (!lost.ok) {
      report.kept += 1;
      return;
    }
    for (const attempt of lost.attempts) {
      let keys;
      try {
        keys = candidateKeys(job.videoId, job.id, attempt);
      } catch {
        report.kept += 1;
        continue;
      }
      for (const candidate of keys) {
        if (signal?.aborted) {
          return;
        }
        let head: HeadObjectResult | null = null;
        let headFailed = false;
        try {
          head = await this.storage.headObject({
            storageKey: candidate.key,
            abortSignal: signal,
          });
        } catch (error: unknown) {
          headFailed = true;
          this.logger.error(`Orphan head failed (${errorName(error)})`);
        }
        let fresh: OrphanJobRow | null;
        let registered = false;
        try {
          fresh = await this.jobs.reread(job.id);
          const found = await this.jobs.registeredKeys([candidate.key]);
          registered = found.has(candidate.key);
        } catch (error: unknown) {
          this.logger.error(`Orphan sweep reread failed (${errorName(error)})`);
          report.errors += 1;
          continue;
        }
        if (fresh === null) {
          report.kept += 1;
          continue;
        }
        const stillLost = lostAttemptNumbers(fresh, now, this.options.graceMs);
        if (!stillLost.ok || !stillLost.attempts.includes(candidate.attempt)) {
          report.kept += 1;
          continue;
        }
        const decision = orphanObjectDecision({
          candidate,
          job: fresh,
          registered,
          head,
          headFailed,
          destructive,
        });
        if (decision === 'absent') {
          report.absent += 1;
          continue;
        }
        if (decision !== 'delete') {
          if (decision === 'r2-error') {
            report.errors += 1;
          } else {
            report.kept += 1;
          }
          continue;
        }
        try {
          await this.storage.deleteObject({
            storageKey: candidate.key,
            abortSignal: signal,
          });
          report.deleted += 1;
        } catch (error: unknown) {
          this.logger.error(`Orphan delete failed (${errorName(error)})`);
          report.errors += 1;
        }
      }
    }
  }
}

@Injectable()
export class OrphanSweepRuntime implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly abort = new AbortController();
  private readonly intervalMs = 60_000;
  private loop: Promise<void> = Promise.resolve();
  private started = false;

  constructor(private readonly sweeper: OrphanSweeperService) {}

  onApplicationBootstrap(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.loop = this.run();
  }

  async onModuleDestroy(): Promise<void> {
    this.abort.abort();
    await this.loop;
  }

  private async run(): Promise<void> {
    while (!this.abort.signal.aborted) {
      await this.sweeper.sweepOnce({ destructive: true, signal: this.abort.signal });
      await delayWithSignal(this.intervalMs, this.abort.signal);
    }
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
