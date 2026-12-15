import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ProcessRunner } from './ffmpeg/process-runner.js';
import { TemporaryStorage } from './temporary-storage/temporary-storage.js';
import { ProcessingQueueRuntime } from './worker/processing-queue.runtime.js';

@Injectable()
export class WorkerShutdownService implements OnModuleDestroy {
  constructor(
    private readonly processes: ProcessRunner,
    private readonly storage: TemporaryStorage,
    private readonly queue: ProcessingQueueRuntime,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.queue.shutdown();
    await this.processes.stopAll();
    await this.storage.cleanupTracked();
  }
}
