import { Injectable } from '@nestjs/common';
import {
  imageArguments,
  stillFrameOffsetSeconds,
  type EncodePlan,
} from '../ffmpeg/encode-plan.js';
import { ProcessRunner } from '../ffmpeg/process-runner.js';
import { DEFAULT_FFMPEG_THREADS } from '../worker.constants.js';
import { isWorkerError, WorkerErrorCode } from '../worker.errors.js';
import { WorkerSettings } from '../worker.config.js';
import { PipelineError } from './processing-pipeline.errors.js';

@Injectable()
export class VideoImagesService {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly settings: WorkerSettings,
  ) {}

  async create(input: {
    directory: string;
    plan: EncodePlan;
    durationSeconds: number;
    signal: AbortSignal;
  }): Promise<number> {
    const started = Date.now();
    const seekSeconds = stillFrameOffsetSeconds(input.durationSeconds);
    await this.still(input, 'thumbnail', seekSeconds);
    await this.still(input, 'poster', seekSeconds);
    return Date.now() - started;
  }

  private async still(
    input: {
      directory: string;
      plan: EncodePlan;
      signal: AbortSignal;
    },
    kind: 'thumbnail' | 'poster',
    seekSeconds: number,
  ): Promise<void> {
    try {
      await this.runner.run({
        executable: 'ffmpeg',
        args: imageArguments(input.plan, kind, {
          source: 'rendition.mp4',
          seekSeconds,
          threads: this.settings.env.ffmpegThreads ?? DEFAULT_FFMPEG_THREADS,
        }),
        cwd: input.directory,
        timeoutMs: this.settings.env.probeTimeoutSeconds * 1000,
        signal: input.signal,
      });
    } catch (error: unknown) {
      if (isWorkerError(error) && error.code === WorkerErrorCode.PROCESS_CANCELLED) {
        throw new PipelineError('lost', 'WORKER_LOST');
      }
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
  }
}
