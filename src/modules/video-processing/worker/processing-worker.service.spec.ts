import { describe, expect, it, vi } from 'vitest';
import type { WorkerSettings } from '../worker.config.js';
import type { DelayFn } from '../queue/processing-delay.js';
import type { ProcessingQueueService } from '../queue/processing-queue.service.js';
import type {
  ClaimedProcessingJob,
  HeartbeatResult,
  ProcessingJobProcessor,
} from '../queue/processing-queue.types.js';
import {
  DisabledProcessingQueue,
  ProcessingWorkerService,
  type MonotonicClock,
} from './processing-worker.service.js';

const settings = {
  env: {
    heartbeatSeconds: 20,
    pollIntervalMs: 1_000,
    shutdownTimeoutSeconds: 1,
    leaseSeconds: 60,
  },
} as WorkerSettings;

const job: ClaimedProcessingJob = {
  id: '6d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
  videoId: '7d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
  sourceFileId: '8d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
  attempts: 1,
  maxAttempts: 3,
  fence: 1,
  lockedBy: 'worker-a',
  leaseUntil: new Date(Date.now() + 60_000),
  permanent: false,
  lastErrorCode: null,
};

class ManualDelay {
  readonly requested: number[] = [];
  private pending: Array<{ resolve: () => void }> = [];

  readonly delay: DelayFn = (ms, signal) => {
    this.requested.push(ms);
    if (signal.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const finish = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        this.pending = this.pending.filter((entry) => entry.resolve !== finish);
        finish();
      };
      this.pending.push({ resolve: finish });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  flush(): void {
    this.pending.shift()?.resolve();
  }

  flushReady(): void {
    const batch = this.pending.splice(0);
    for (const entry of batch) {
      entry.resolve();
    }
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('processing worker loop', () => {
  it('does not claim when the queue or the processor is absent', async () => {
    const claim = vi.fn();
    const disabled = new DisabledProcessingQueue();
    disabled.start();
    await disabled.shutdown();
    expect(claim).not.toHaveBeenCalled();

    const queue = { claim, recoverBatch: vi.fn(), heartbeat: vi.fn(), apply: vi.fn() };
    const idle = new ProcessingWorkerService(
      queue as unknown as ProcessingQueueService,
      settings,
      { realPipeline: true, process: vi.fn() } as unknown as ProcessingJobProcessor,
      new ManualDelay().delay,
    );
    idle.start();
    await settle();
    expect(claim).not.toHaveBeenCalled();
    await idle.shutdown();
  });

  it('waits on an empty queue and does not overlap poll cycles', async () => {
    const clock = new ManualDelay();
    const first = deferred<ClaimedProcessingJob | null>();
    const claim = vi.fn<() => Promise<ClaimedProcessingJob | null>>()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(null);
    const process = vi.fn();
    const queue = {
      claim,
      recoverBatch: vi.fn(async () => 0),
      heartbeat: vi.fn(),
      apply: vi.fn(),
    };
    const worker = new ProcessingWorkerService(
      queue as unknown as ProcessingQueueService,
      settings,
      { realPipeline: false, process },
      clock.delay,
    );
    worker.start();
    await settle();
    expect(claim).toHaveBeenCalledTimes(1);
    await settle();
    expect(claim).toHaveBeenCalledTimes(1);
    first.resolve(null);
    await settle();
    expect(process).not.toHaveBeenCalled();
    expect(clock.requested).toContain(1_000);
    clock.flushReady();
    await settle();
    expect(claim).toHaveBeenCalledTimes(2);
    await worker.shutdown();
  });

  it('backs off when PostgreSQL is unavailable and does not treat that as a lease', async () => {
    const clock = new ManualDelay();
    const claim = vi
      .fn<() => Promise<ClaimedProcessingJob | null>>()
      .mockRejectedValueOnce(new Error('database down'))
      .mockRejectedValueOnce(new Error('database down'))
      .mockResolvedValue(null);
    const process = vi.fn();
    const worker = new ProcessingWorkerService(
      {
        claim,
        recoverBatch: vi.fn(async () => 0),
        heartbeat: vi.fn(),
        apply: vi.fn(),
      } as unknown as ProcessingQueueService,
      settings,
      { realPipeline: false, process },
      clock.delay,
    );
    worker.start();
    await settle();
    expect(process).not.toHaveBeenCalled();
    expect(clock.requested).toContain(1_000);
    clock.flushReady();
    await settle();
    expect(clock.requested).toContain(2_000);
    await worker.shutdown();
  });

  it('does not overlap heartbeats and aborts the processor when ownership is lost', async () => {
    const clock = new ManualDelay();
    const beat = deferred<HeartbeatResult>();
    const running = deferred<never>();
    const heartbeat = vi.fn(() => beat.promise);
    const process = vi.fn((_job: ClaimedProcessingJob, signal: AbortSignal) => {
      signal.addEventListener('abort', () => running.reject(new Error('aborted')), {
        once: true,
      });
      return running.promise;
    });
    const worker = new ProcessingWorkerService(
      {
        claim: vi
          .fn<() => Promise<ClaimedProcessingJob | null>>()
          .mockResolvedValueOnce(job)
          .mockResolvedValue(null),
        recoverBatch: vi.fn(async () => 0),
        heartbeat,
        apply: vi.fn(),
      } as unknown as ProcessingQueueService,
      settings,
      { realPipeline: false, process },
      clock.delay,
    );
    worker.start();
    await settle();
    expect(process).toHaveBeenCalledTimes(1);
    clock.flush();
    await settle();
    expect(heartbeat).toHaveBeenCalledTimes(1);
    clock.flush();
    await settle();
    expect(heartbeat).toHaveBeenCalledTimes(1);
    beat.resolve({ ok: false });
    await settle();
    expect(process.mock.calls[0]?.[1].aborted).toBe(true);
    await worker.shutdown();
  });

  it('stops polling on shutdown and does not publish the active job', async () => {
    const clock = new ManualDelay();
    const apply = vi.fn();
    const process = vi.fn(
      (_job: ClaimedProcessingJob, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    const claim = vi.fn(async () => job);
    const worker = new ProcessingWorkerService(
      {
        claim,
        recoverBatch: vi.fn(async () => 0),
        heartbeat: vi.fn(async () => ({
          ok: true,
          leaseUntil: new Date(Date.now() + 60_000),
          attempts: 1,
          fence: 1,
        })),
        apply,
      } as unknown as ProcessingQueueService,
      settings,
      { realPipeline: false, process },
      clock.delay,
    );
    worker.start();
    await settle();
    expect(process).toHaveBeenCalledTimes(1);
    await worker.shutdown();
    expect(apply).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(worker.workerId).not.toBe(
      new ProcessingWorkerService(
        { claim, recoverBatch: vi.fn(), heartbeat: vi.fn(), apply } as unknown as ProcessingQueueService,
        settings,
        { realPipeline: false, process: vi.fn() },
        clock.delay,
      ).workerId,
    );
  });

  it('does not apply a published result', async () => {
    const clock = new ManualDelay();
    const apply = vi.fn();
    const process = vi.fn(async () => ({ kind: 'PUBLISHED' as const }));
    const worker = new ProcessingWorkerService(
      {
        claim: vi
          .fn<() => Promise<ClaimedProcessingJob | null>>()
          .mockResolvedValueOnce(job)
          .mockResolvedValue(null),
        recoverBatch: vi.fn(async () => 0),
        heartbeat: vi.fn(),
        apply,
      } as unknown as ProcessingQueueService,
      settings,
      { realPipeline: true, process },
      clock.delay,
      true,
    );
    worker.start();
    await settle();
    expect(process).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    await worker.shutdown();
  });

  it('aborts from the monotonic lease window without reading a future wall clock', async () => {
    const clock = new ManualDelay();
    let now = 0;
    const monotonic: MonotonicClock = { now: () => now };
    const running = deferred<never>();
    const heartbeat = vi.fn();
    const worker = new ProcessingWorkerService(
      {
        claim: vi
          .fn<() => Promise<ClaimedProcessingJob | null>>()
          .mockResolvedValueOnce(job)
          .mockResolvedValue(null),
        recoverBatch: vi.fn(async () => 0),
        heartbeat,
        apply: vi.fn(),
      } as unknown as ProcessingQueueService,
      settings,
      {
        realPipeline: false,
        process: (_claimed: ClaimedProcessingJob, signal: AbortSignal) => {
          signal.addEventListener('abort', () => running.reject(new Error('aborted')), {
            once: true,
          });
          return running.promise;
        },
      },
      clock.delay,
      undefined,
      monotonic,
    );
    worker.start();
    await settle();
    now = 55_000;
    clock.flushReady();
    await settle();
    await expect(running.promise).rejects.toThrow('aborted');
    expect(heartbeat).not.toHaveBeenCalled();
    await worker.shutdown();
  });
});
