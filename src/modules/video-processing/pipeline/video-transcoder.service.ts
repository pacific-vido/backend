import { stat } from 'node:fs/promises';
import { Injectable } from '@nestjs/common';
import { renditionArguments, type EncodePlan } from '../ffmpeg/encode-plan.js';
import { DEFAULT_FFMPEG_THREADS } from '../worker.constants.js';
import { ProcessRunner } from '../ffmpeg/process-runner.js';
import { TemporaryStorage } from '../temporary-storage/temporary-storage.js';
import { isWorkerError, WorkerErrorCode } from '../worker.errors.js';
import { WorkerSettings } from '../worker.config.js';
import { PipelineError } from './processing-pipeline.errors.js';
import {
  encodeFreeFloorBytes,
  outputHardCapBytes,
} from './processing-pipeline.policy.js';

@Injectable()
export class VideoTranscoderService {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly temporary: TemporaryStorage,
    private readonly settings: WorkerSettings,
  ) {}

  async transcode(input: {
    directory: string;
    renditionPath: string;
    plan: EncodePlan;
    durationSeconds: number;
    signal: AbortSignal;
  }): Promise<number> {
    const started = Date.now();
    const cap = outputHardCapBytes(input.durationSeconds);
    const local = new AbortController();
    let stop: 'disk' | 'cap' | 'abort' | null = null;
    const onAbort = (): void => {
      stop = stop ?? 'abort';
      local.abort();
    };
    if (input.signal.aborted) {
      onAbort();
    } else {
      input.signal.addEventListener('abort', onAbort, { once: true });
    }
    const stopWatch = repeatEvery(2_000, () => {
      void this.watch(input.renditionPath, cap, local, (reason) => {
        stop = reason;
      });
    });
    try {
      await this.runner.run({
        executable: 'ffmpeg',
        args: renditionArguments(
          input.plan,
          this.settings.env.ffmpegThreads ?? DEFAULT_FFMPEG_THREADS,
        ),
        cwd: input.directory,
        timeoutMs: this.settings.env.encodeTimeoutSeconds * 1000,
        signal: local.signal,
      });
    } catch (error: unknown) {
      if (stop === 'cap') {
        throw new PipelineError('permanent', 'MEDIA_TOO_COMPLEX');
      }
      if (stop === 'disk') {
        throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
      }
      if (stop === 'abort' || (isWorkerError(error) && error.code === WorkerErrorCode.PROCESS_CANCELLED)) {
        throw new PipelineError('lost', 'WORKER_LOST');
      }
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    } finally {
      stopWatch();
      input.signal.removeEventListener('abort', onAbort);
    }
    return Date.now() - started;
  }

  private async watch(
    renditionPath: string,
    cap: number,
    local: AbortController,
    mark: (reason: 'disk' | 'cap') => void,
  ): Promise<void> {
    let free: number | null = null;
    try {
      free = await this.temporary.availableBytes();
    } catch {
      free = null;
    }
    const size = await fileSize(renditionPath);
    if (free !== null && free < encodeFreeFloorBytes(cap, size)) {
      mark('disk');
      local.abort();
      return;
    }
    if (size > cap) {
      mark('cap');
      local.abort();
    }
  }
}

async function fileSize(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
}

function repeatEvery(periodMs: number, tick: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const arm = (): void => {
    timer = setTimeout(() => {
      if (stopped) {
        return;
      }
      tick();
      arm();
    }, periodMs);
  };
  arm();
  return () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  };
}
