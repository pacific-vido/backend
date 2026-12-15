import { open } from 'node:fs/promises';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { isWebp, mp4FastStart, type FastStartState } from '../ffmpeg/container-markers.js';
import { probeArguments, type EncodePlan } from '../ffmpeg/encode-plan.js';
import {
  inputRejection,
  parseProbeJson,
  type MediaInspection,
} from '../ffmpeg/media-probe.js';
import { ProcessRunner } from '../ffmpeg/process-runner.js';
import { WorkerErrorCode, isWorkerError } from '../worker.errors.js';
import { WorkerSettings } from '../worker.config.js';
import { PipelineError } from './processing-pipeline.errors.js';
import { imageViolations, renditionViolations } from './processing-pipeline.policy.js';

const FAST_START_READ_BYTES = 8 * 1024 * 1024;

@Injectable()
export class MediaValidationService {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly settings: WorkerSettings,
  ) {}

  async inspectInput(
    directory: string,
    byteSize: number,
    signal: AbortSignal,
  ): Promise<{ media: MediaInspection; probeMs: number }> {
    const started = Date.now();
    const payload = await this.probe(directory, 'original.input', signal, true);
    const parsed = parseProbeJson(payload, byteSize);
    if (typeof parsed === 'string') {
      throw mediaError(parsed);
    }
    const rejection = inputRejection(parsed);
    if (rejection !== null) {
      throw mediaError(rejection);
    }
    return { media: parsed, probeMs: Date.now() - started };
  }

  async inspectRendition(input: {
    directory: string;
    byteSize: number;
    plan: EncodePlan;
    source: MediaInspection;
    signal: AbortSignal;
  }): Promise<void> {
    const payload = await this.probe(input.directory, 'rendition.mp4', input.signal, false);
    const parsed = parseProbeJson(payload, input.byteSize);
    if (typeof parsed === 'string') {
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
    const fastStart = await readFastStart(path.join(input.directory, 'rendition.mp4'));
    const violations = renditionViolations({
      fastStart,
      media: parsed,
      plan: input.plan,
      sourceDurationSeconds: input.source.durationSeconds,
      sourceFrameRate: input.source.frameRate,
      byteSize: input.byteSize,
    });
    if (violations.length > 0) {
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
  }

  async inspectImage(input: {
    directory: string;
    filename: 'thumbnail.webp' | 'poster.webp';
    expectedWidth: number;
    expectedHeight: number;
    byteSize: number;
    signal: AbortSignal;
  }): Promise<void> {
    const header = await readPrefix(path.join(input.directory, input.filename), 16);
    const payload = await this.probe(input.directory, input.filename, input.signal, false);
    const size = imageSize(payload);
    const violations = imageViolations({
      byteSize: input.byteSize,
      webp: isWebp(header),
      width: size?.width ?? 0,
      height: size?.height ?? 0,
      expectedWidth: input.expectedWidth,
      expectedHeight: input.expectedHeight,
    });
    if (violations.length > 0) {
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
  }

  private async probe(
    directory: string,
    filename: string,
    signal: AbortSignal,
    source: boolean,
  ): Promise<unknown> {
    let stdout = '';
    try {
      const result = await this.runner.run({
        executable: 'ffprobe',
        args: probeArguments(filename),
        cwd: directory,
        timeoutMs: this.settings.env.probeTimeoutSeconds * 1000,
        signal,
      });
      stdout = result.stdout;
    } catch (error: unknown) {
      if (!isWorkerError(error)) {
        throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
      }
      if (error.code === WorkerErrorCode.PROCESS_CANCELLED) {
        throw new PipelineError('lost', 'WORKER_LOST');
      }
      if (error.code === WorkerErrorCode.PROCESS_FAILED && source) {
        throw new PipelineError('permanent', 'MEDIA_UNREADABLE');
      }
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
    try {
      return JSON.parse(stdout) as unknown;
    } catch {
      throw source
        ? new PipelineError('permanent', 'MEDIA_UNREADABLE')
        : new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
  }
}

function mediaError(code: WorkerErrorCode): PipelineError {
  if (code === WorkerErrorCode.INPUT_TOO_LONG) {
    return new PipelineError('permanent', 'MEDIA_DURATION_EXCEEDED');
  }
  if (code === WorkerErrorCode.INPUT_RESOLUTION) {
    return new PipelineError('permanent', 'MEDIA_RESOLUTION_EXCEEDED');
  }
  if (code === WorkerErrorCode.INPUT_TOO_LARGE) {
    return new PipelineError('permanent', 'MEDIA_UNREADABLE');
  }
  if (code === WorkerErrorCode.INPUT_PROTOCOL || code === WorkerErrorCode.INPUT_INVALID) {
    return new PipelineError('permanent', 'MEDIA_UNREADABLE');
  }
  return new PipelineError('retryable', 'PROCESSING_TEMPORARY');
}

export async function readFastStart(file: string): Promise<FastStartState> {
  const header = await readPrefix(file, FAST_START_READ_BYTES);
  return mp4FastStart(header);
}

async function readPrefix(file: string, length: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const bytes = Math.min(size, length);
    const buffer = Buffer.alloc(bytes);
    if (bytes > 0) {
      await handle.read(buffer, 0, bytes, 0);
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

function imageSize(payload: unknown): { width: number; height: number } | null {
  if (typeof payload !== 'object' || payload === null || !('streams' in payload)) {
    return null;
  }
  const streams = (payload as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) {
    return null;
  }
  const video = streams.find(
    (stream) =>
      typeof stream === 'object' &&
      stream !== null &&
      (stream as { codec_type?: string }).codec_type === 'video',
  ) as { width?: number; height?: number } | undefined;
  if (
    video === undefined ||
    typeof video.width !== 'number' ||
    typeof video.height !== 'number'
  ) {
    return null;
  }
  return { width: video.width, height: video.height };
}
