import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Inject, Injectable } from '@nestjs/common';
import { StorageService } from '../../storage/storage.service.js';
import {
  DEV_VIDEO_BUCKET,
  PROD_VIDEO_BUCKET,
} from '../../storage/storage.constants.js';
import { PipelineError } from './processing-pipeline.errors.js';
import { DOWNLOAD_STALL_MS } from './processing-pipeline.policy.js';
import { PIPELINE_BUCKET } from './pipeline.config.js';

@Injectable()
export class OriginalDownloadService {
  constructor(
    private readonly storage: StorageService,
    @Inject(PIPELINE_BUCKET) private readonly pipelineBucket: string,
  ) {}

  async download(input: {
    bucket: string;
    storageKey: string;
    byteSize: bigint;
    destination: string;
    signal: AbortSignal;
  }): Promise<{ bytes: number; downloadMs: number }> {
    if (
      !originalDownloadAllowed(
        input.bucket,
        this.pipelineBucket,
        this.storage.configuredBucket(),
      )
    ) {
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
    if (!Number.isSafeInteger(Number(input.byteSize)) || input.byteSize < 1n) {
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
    const expected = Number(input.byteSize);
    const started = Date.now();
    const head = await this.storage.headObject({
      storageKey: input.storageKey,
      abortSignal: input.signal,
    });
    if (!head.exists || head.byteSize !== expected) {
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
    const object = await this.storage.getObject({
      storageKey: input.storageKey,
      abortSignal: input.signal,
    });
    await writeBoundedFile({
      stream: object.stream,
      destination: input.destination,
      expectedBytes: expected,
      signal: input.signal,
    });
    return { bytes: expected, downloadMs: Date.now() - started };
  }
}

export async function writeBoundedFile(input: {
  stream: Readable;
  destination: string;
  expectedBytes: number;
  signal: AbortSignal;
  stallMs?: number;
}): Promise<void> {
  const stallMs = input.stallMs ?? DOWNLOAD_STALL_MS;
  let received = 0;
  let lastProgress = monotonicMs();
  const limited = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buffer.length;
      lastProgress = monotonicMs();
      if (received > input.expectedBytes) {
        callback(new PipelineError('retryable', 'PROCESSING_TEMPORARY'));
        return;
      }
      callback(null, buffer);
    },
  });
  const stopStallWatch = repeatEvery(1_000, () => {
    if (monotonicMs() - lastProgress >= stallMs) {
      input.stream.destroy(new PipelineError('retryable', 'PROCESSING_TEMPORARY'));
    }
  });
  const onAbort = (): void => {
    input.stream.destroy(new PipelineError('lost', 'WORKER_LOST'));
  };
  if (input.signal.aborted) {
    onAbort();
  } else {
    input.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    await pipeline(input.stream, limited, createWriteStream(input.destination));
  } catch (error: unknown) {
    if (input.signal.aborted) {
      throw new PipelineError('lost', 'WORKER_LOST');
    }
    if (error instanceof PipelineError) {
      throw error;
    }
    throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
  } finally {
    stopStallWatch();
    input.signal.removeEventListener('abort', onAbort);
  }
  const size = (await stat(input.destination)).size;
  if (size !== input.expectedBytes) {
    throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
  }
}

export function originalDownloadAllowed(
  originalBucket: string,
  pipelineBucket: string,
  configuredBucket: string | null,
): boolean {
  if (originalBucket !== DEV_VIDEO_BUCKET && originalBucket !== PROD_VIDEO_BUCKET) {
    return false;
  }
  return originalBucket === pipelineBucket && configuredBucket === originalBucket;
}

function monotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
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
