import { lstat } from 'node:fs/promises';
import { Injectable } from '@nestjs/common';
import { DEFAULT_FFMPEG_THREADS, MAX_INPUT_BYTES } from '../worker.constants.js';
import { WorkerError, WorkerErrorCode } from '../worker.errors.js';
import { WorkerSettings } from '../worker.config.js';
import type { EncodePlan } from './encode-plan.js';
import {
  imageArguments,
  planEncode,
  probeArguments,
  renditionArguments,
} from './encode-plan.js';
import {
  inputRejection,
  parseProbeJson,
  type MediaInspection,
} from './media-probe.js';
import { ProcessRunner } from './process-runner.js';
import {
  TemporaryStorage,
  type AttemptPaths,
} from '../temporary-storage/temporary-storage.js';

export interface EncodeOutput {
  paths: AttemptPaths;
  media: MediaInspection;
  plan: EncodePlan;
}

/**
 * Runs the preliminary MVP profile against one server-owned attempt directory.
 * It does not claim a processing job and it does not publish files.
 */
@Injectable()
export class EncodeProfile {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly storage: TemporaryStorage,
    private readonly settings: WorkerSettings,
  ) {}

  async encode(jobId: string, attempt: number): Promise<EncodeOutput> {
    const paths = await this.storage.createAttempt(jobId, attempt);
    const media = await this.inspect(paths);
    const rejection = inputRejection(media);
    if (rejection !== null) {
      throw new WorkerError(rejection);
    }
    const plan = planEncode(media);
    const threads = this.settings.env.ffmpegThreads ?? DEFAULT_FFMPEG_THREADS;
    const timeoutMs = this.settings.env.encodeTimeoutSeconds * 1000;
    await this.runner.run({
      executable: 'ffmpeg',
      args: renditionArguments(plan, threads),
      cwd: paths.directory,
      timeoutMs,
    });
    await this.runner.run({
      executable: 'ffmpeg',
      args: imageArguments(plan, 'thumbnail', { threads }),
      cwd: paths.directory,
      timeoutMs,
    });
    await this.runner.run({
      executable: 'ffmpeg',
      args: imageArguments(plan, 'poster', { threads }),
      cwd: paths.directory,
      timeoutMs,
    });
    return { paths, media, plan };
  }

  private async inspect(paths: AttemptPaths): Promise<MediaInspection> {
    let stats;
    try {
      stats = await lstat(paths.input);
    } catch {
      throw new WorkerError(WorkerErrorCode.INPUT_INVALID);
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
    if (stats.size > Number(MAX_INPUT_BYTES)) {
      throw new WorkerError(WorkerErrorCode.INPUT_TOO_LARGE);
    }
    let stdout: string;
    try {
      const result = await this.runner.run({
        executable: 'ffprobe',
        args: probeArguments(),
        cwd: paths.directory,
        timeoutMs: this.settings.env.probeTimeoutSeconds * 1000,
      });
      stdout = result.stdout;
    } catch (error) {
      if (
        error instanceof WorkerError &&
        (error.code === WorkerErrorCode.PROCESS_TIMEOUT ||
          error.code === WorkerErrorCode.PROCESS_CANCELLED)
      ) {
        throw error;
      }
      throw new WorkerError(WorkerErrorCode.INPUT_INVALID);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(stdout) as unknown;
    } catch {
      throw new WorkerError(WorkerErrorCode.INPUT_INVALID);
    }
    const parsed = parseProbeJson(payload, stats.size);
    if (typeof parsed === 'string') {
      throw new WorkerError(parsed);
    }
    return parsed;
  }
}
