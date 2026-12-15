import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap } from '@nestjs/common';
import { PIPELINE_AUTHORIZED } from '../pipeline/pipeline.config.js';
import { leaseTrustWindowMs } from '../pipeline/processing-pipeline.policy.js';
import { MAX_QUEUE_ERROR_BACKOFF_MS } from '../worker.constants.js';
import { WorkerSettings } from '../worker.config.js';
import { delayWithSignal, type DelayFn } from '../queue/processing-delay.js';
import { ProcessingQueueService } from '../queue/processing-queue.service.js';
import {
  PROCESSING_JOB_PROCESSOR,
  type ClaimedProcessingJob,
  type ProcessingJobProcessor,
  type ProcessorOutcome,
} from '../queue/processing-queue.types.js';
import { createWorkerId } from '../queue/worker-identity.js';
import { ProcessingQueueRuntime } from './processing-queue.runtime.js';

export const QUEUE_DELAY = Symbol('QUEUE_DELAY');
export const QUEUE_MONOTONIC = Symbol('QUEUE_MONOTONIC');

export interface MonotonicClock {
  now(): number;
}

const systemClock: MonotonicClock = {
  now: () => Number(process.hrtime.bigint() / 1_000_000n),
};

const APPLY_ATTEMPTS = 3;

interface ActiveJob {
  processorAbort: AbortController;
  heartbeatAbort: AbortController;
}

@Injectable()
export class DisabledProcessingQueue extends ProcessingQueueRuntime {
  start(): void {}

  async shutdown(): Promise<void> {}
}

@Injectable()
export class ProcessingWorkerService extends ProcessingQueueRuntime {
  private readonly logger = new Logger(ProcessingWorkerService.name);
  private readonly delay: DelayFn;
  readonly workerId = createWorkerId();
  private readonly heartbeatMs: number;
  private readonly leaseTrustMs: number;
  private readonly pollMs: number;
  private readonly shutdownMs: number;
  private readonly clock: MonotonicClock;
  private readonly pipelineAuthorized: boolean;
  private running = false;
  private started = false;
  private loops: Promise<void> = Promise.resolve();
  private readonly pollAbort = new AbortController();
  private readonly recoveryAbort = new AbortController();
  private active: ActiveJob | null = null;
  private currentRun: Promise<void> = Promise.resolve();
  private shutdownPromise: Promise<void> | null = null;
  private claimInFlight = false;

  constructor(
    private readonly queue: ProcessingQueueService,
    settings: WorkerSettings,
    @Inject(PROCESSING_JOB_PROCESSOR) private readonly processor: ProcessingJobProcessor,
    @Optional() @Inject(QUEUE_DELAY) delay?: DelayFn,
    @Optional() @Inject(PIPELINE_AUTHORIZED) pipelineAuthorized?: true,
    @Optional() @Inject(QUEUE_MONOTONIC) clock?: MonotonicClock,
  ) {
    super();
    this.delay = delay ?? delayWithSignal;
    this.clock = clock ?? systemClock;
    this.pipelineAuthorized = pipelineAuthorized === true;
    this.heartbeatMs = settings.env.heartbeatSeconds * 1_000;
    this.leaseTrustMs = leaseTrustWindowMs(
      settings.env.leaseSeconds,
      settings.env.heartbeatSeconds,
    );
    this.pollMs = settings.env.pollIntervalMs;
    this.shutdownMs = settings.env.shutdownTimeoutSeconds * 1_000;
  }

  start(): void {
    if (this.started) {
      return;
    }
    if (this.processor.realPipeline === true && !this.pipelineAuthorized) {
      return;
    }
    this.started = true;
    this.running = true;
    this.loops = Promise.all([this.pollLoop(), this.recoverLoop()]).then(
      () => undefined,
      (error: unknown) => {
        const name = error instanceof Error ? error.name : 'Error';
        this.logger.error(`Processing queue stopped (${name})`);
      },
    );
  }

  shutdown(): Promise<void> {
    this.shutdownPromise ??= this.stop();
    return this.shutdownPromise;
  }

  private async stop(): Promise<void> {
    this.running = false;
    this.pollAbort.abort();
    this.recoveryAbort.abort();
    this.active?.processorAbort.abort();
    await Promise.race([
      this.currentRun,
      delayWithSignal(this.shutdownMs, new AbortController().signal),
    ]);
    this.active?.heartbeatAbort.abort();
    await Promise.race([
      this.loops,
      delayWithSignal(1_000, new AbortController().signal),
    ]);
  }

  private async pollLoop(): Promise<void> {
    let backoff = this.pollMs;
    while (this.running) {
      if (this.claimInFlight) {
        await this.delay(this.pollMs, this.pollAbort.signal);
        continue;
      }
      try {
        this.claimInFlight = true;
        const job = await this.queue.claim(this.workerId);
        this.claimInFlight = false;
        backoff = this.pollMs;
        if (!this.running) {
          return;
        }
        if (job === null) {
          await this.delay(this.pollMs, this.pollAbort.signal);
          continue;
        }
        this.currentRun = this.runClaimed(job);
        await this.currentRun;
      } catch (error: unknown) {
        this.claimInFlight = false;
        if (!this.running) {
          return;
        }
        const name = error instanceof Error ? error.name : 'Error';
        this.logger.warn(`Processing poll failed (${name})`);
        await this.delay(backoff, this.pollAbort.signal);
        backoff = Math.min(backoff * 2, MAX_QUEUE_ERROR_BACKOFF_MS);
      }
    }
  }

  private async recoverLoop(): Promise<void> {
    let backoff = this.pollMs;
    while (this.running) {
      try {
        await this.queue.recoverBatch();
        backoff = this.pollMs;
        await this.delay(this.pollMs, this.recoveryAbort.signal);
      } catch (error: unknown) {
        if (!this.running) {
          return;
        }
        const name = error instanceof Error ? error.name : 'Error';
        this.logger.warn(`Processing recovery failed (${name})`);
        await this.delay(backoff, this.recoveryAbort.signal);
        backoff = Math.min(backoff * 2, MAX_QUEUE_ERROR_BACKOFF_MS);
      }
    }
  }

  private async runClaimed(job: ClaimedProcessingJob): Promise<void> {
    const processorAbort = new AbortController();
    const heartbeatAbort = new AbortController();
    this.active = { processorAbort, heartbeatAbort };
    const heartbeats = this.pumpHeartbeats(job, heartbeatAbort.signal, processorAbort);
    try {
      const outcome = await this.processor.process(job, processorAbort.signal);
      if (processorAbort.signal.aborted || !this.running) {
        return;
      }
      if (
        outcome.kind === 'PUBLISHED' ||
        outcome.kind === 'LOST' ||
        outcome.kind === 'UNCERTAIN'
      ) {
        return;
      }
      await this.applyUntilConfirmed(job, outcome, heartbeatAbort.signal);
    } catch (error: unknown) {
      if (processorAbort.signal.aborted || !this.running) {
        return;
      }
      const name = error instanceof Error ? error.name : 'Error';
      this.logger.warn(`Processing job stopped (${name})`);
      await this.applyUntilConfirmed(
        job,
        { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' },
        heartbeatAbort.signal,
      );
    } finally {
      heartbeatAbort.abort();
      await heartbeats.catch(() => undefined);
      if (this.active?.processorAbort === processorAbort) {
        this.active = null;
      }
    }
  }

  private async applyUntilConfirmed(
    job: ClaimedProcessingJob,
    outcome: ProcessorOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    for (let attempt = 1; attempt <= APPLY_ATTEMPTS; attempt += 1) {
      try {
        const result = await this.queue.apply(job, outcome);
        if (result === 'lost') {
          return;
        }
        return;
      } catch (error: unknown) {
        if (attempt === APPLY_ATTEMPTS) {
          const name = error instanceof Error ? error.name : 'Error';
          this.logger.warn(`Processing finalize failed (${name})`);
          return;
        }
        try {
          const beat = await this.queue.heartbeat(job);
          if (!beat.ok) {
            return;
          }
        } catch {
          return;
        }
        await this.delay(this.pollMs, signal);
      }
    }
  }

  private async pumpHeartbeats(
    job: ClaimedProcessingJob,
    signal: AbortSignal,
    processorAbort: AbortController,
  ): Promise<void> {
    let confirmedAt = this.clock.now();
    while (!signal.aborted) {
      await this.delay(this.heartbeatMs, signal);
      if (signal.aborted) {
        return;
      }
      if (this.clock.now() - confirmedAt >= this.leaseTrustMs) {
        processorAbort.abort();
        return;
      }
      try {
        const beat = await this.queue.heartbeat(job);
        if (!beat.ok) {
          processorAbort.abort();
          return;
        }
        confirmedAt = this.clock.now();
      } catch {
        if (this.clock.now() - confirmedAt >= this.leaseTrustMs) {
          processorAbort.abort();
          return;
        }
      }
    }
  }
}

@Injectable()
export class ProcessingQueueBootstrap implements OnApplicationBootstrap {
  constructor(private readonly runtime: ProcessingQueueRuntime) {}

  onApplicationBootstrap(): void {
    this.runtime.start();
  }
}
