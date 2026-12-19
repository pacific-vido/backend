import { createReadStream } from 'node:fs';
import { readdir, readFile, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { StorageService } from '../../storage/storage.service.js';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../../storage/storage-key.factory.js';
import { isStorageError, StorageErrorCode } from '../../storage/storage.errors.js';
import type {
  DerivativeObjectMetadata,
  HeadObjectResult,
} from '../../storage/storage.types.js';
import { planEncode } from '../ffmpeg/encode-plan.js';
import type { MediaInspection } from '../ffmpeg/media-probe.js';
import type {
  ClaimedProcessingJob,
  ProcessingJobProcessor,
  ProcessorOutcome,
} from '../queue/processing-queue.types.js';
import { TemporaryStorage } from '../temporary-storage/temporary-storage.js';
import { AttemptCleanupService } from './attempt-cleanup.service.js';
import { JobValidationService } from './job-validation.service.js';
import { MediaValidationService } from './media-validation.service.js';
import { OriginalDownloadService } from './original-download.service.js';
import { runPipelinePause, runUploadFault } from './pipeline-hooks.js';
import { ProcessingPublicationService } from './processing-publication.service.js';
import {
  classifyProcessingError,
  PipelineError,
} from './processing-pipeline.errors.js';
import {
  classifyDerivativeHead,
  requiredFreeBytes,
} from './processing-pipeline.policy.js';
import type { DerivativeRecord, PipelineTimings } from './processing-pipeline.types.js';
import { VideoImagesService } from './video-images.service.js';
import { VideoTranscoderService } from './video-transcoder.service.js';

interface UploadedObject {
  key: string;
  bytes: number;
  mimeType: string;
}

@Injectable()
export class VideoProcessor implements ProcessingJobProcessor {
  readonly realPipeline = true;
  lastReport: PipelineTimings | null = null;
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    private readonly jobs: JobValidationService,
    private readonly downloads: OriginalDownloadService,
    private readonly media: MediaValidationService,
    private readonly transcoder: VideoTranscoderService,
    private readonly images: VideoImagesService,
    private readonly publication: ProcessingPublicationService,
    private readonly cleanup: AttemptCleanupService,
    private readonly storage: StorageService,
    private readonly temporary: TemporaryStorage,
  ) {}

  async process(job: ClaimedProcessingJob, signal: AbortSignal): Promise<ProcessorOutcome> {
    const started = Date.now();
    let peakRss = process.memoryUsage().rss;
    const sampleRss = (): void => {
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    };
    const uploaded: UploadedObject[] = [];
    let publication: 'published' | 'definite-failure' | 'uncertain' | 'cancelled' = 'definite-failure';
    let paths: Awaited<ReturnType<TemporaryStorage['createAttempt']>> | null = null;
    const identity: DerivativeObjectMetadata = {
      jobId: job.id,
      attempt: job.attempts,
      fence: job.fence,
    };
    try {
      const guard = await this.jobs.guard(job);
      if (guard.type === 'cancel') {
        publication = 'cancelled';
        return { kind: 'CANCEL' };
      }
      if (guard.type === 'lost') {
        return { kind: 'LOST' };
      }
      if (guard.type === 'retry') {
        return { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' };
      }
      paths = await this.temporary.createAttempt(job.id, job.attempts);
      await this.temporary.assertFreeBytes(
        requiredFreeBytes({
          stage: 'before-download',
          originalBytes: Number(guard.byteSize),
          durationSeconds: null,
        }),
      );
      const downloaded = await this.downloads.download({
        bucket: guard.bucket,
        storageKey: guard.storageKey,
        byteSize: guard.byteSize,
        destination: paths.input,
        signal,
      });
      await runPipelinePause(signal);
      if (signal.aborted) {
        throw new PipelineError('lost', 'WORKER_LOST');
      }
      const inspected = await this.media.inspectInput(paths.directory, downloaded.bytes, signal);
      await this.temporary.assertFreeBytes(
        requiredFreeBytes({
          stage: 'before-encode',
          originalBytes: downloaded.bytes,
          durationSeconds: inspected.media.durationSeconds,
        }),
      );
      const plan = planEncode(inspected.media);
      const encodeMs = await this.transcoder.transcode({
        directory: paths.directory,
        renditionPath: paths.rendition,
        plan,
        durationSeconds: inspected.media.durationSeconds,
        signal,
      });
      sampleRss();
      await this.temporary.assertFreeBytes(
        requiredFreeBytes({
          stage: 'before-images',
          originalBytes: downloaded.bytes,
          durationSeconds: inspected.media.durationSeconds,
        }),
      );
      const imageMs = await this.images.create({
        directory: paths.directory,
        plan,
        durationSeconds: inspected.media.durationSeconds,
        signal,
      });
      const renditionSize = await fileSize(paths.rendition);
      const thumbnailSize = await fileSize(paths.thumbnail);
      const posterSize = await fileSize(paths.poster);
      await this.media.inspectRendition({
        directory: paths.directory,
        byteSize: renditionSize,
        plan,
        source: inspected.media,
        signal,
      });
      await this.media.inspectImage({
        directory: paths.directory,
        filename: 'thumbnail.webp',
        expectedWidth: plan.thumbnail.width,
        expectedHeight: plan.thumbnail.height,
        byteSize: thumbnailSize,
        signal,
      });
      await this.media.inspectImage({
        directory: paths.directory,
        filename: 'poster.webp',
        expectedWidth: plan.poster.width,
        expectedHeight: plan.poster.height,
        byteSize: posterSize,
        signal,
      });
      await this.ensureCurrent(job, signal);
      const uploadStarted = Date.now();
      const renditionKey = renditionStorageKey(job.videoId, job.id, job.attempts);
      const thumbnailKey = thumbnailStorageKey(job.videoId, job.id, job.attempts);
      const posterKey = posterStorageKey(job.videoId, job.id, job.attempts);
      await this.putDerivative({
        filePath: paths.rendition,
        storageKey: renditionKey,
        mimeType: 'video/mp4',
        identity,
        signal,
        stream: true,
        uploaded,
      });
      await this.ensureCurrent(job, signal);
      await this.putDerivative({
        filePath: paths.thumbnail,
        storageKey: thumbnailKey,
        mimeType: 'image/webp',
        identity,
        signal,
        stream: false,
        uploaded,
      });
      await this.ensureCurrent(job, signal);
      await this.putDerivative({
        filePath: paths.poster,
        storageKey: posterKey,
        mimeType: 'image/webp',
        identity,
        signal,
        stream: false,
        uploaded,
      });
      const uploadMs = Date.now() - uploadStarted;
      const result = await this.publication.publish({
        job,
        rendition: record(guard.bucket, renditionKey, renditionSize, 'video/mp4', plan.outputWidth, plan.outputHeight, 'h264', Math.round(inspected.media.durationSeconds * 1000), identity),
        thumbnail: record(guard.bucket, thumbnailKey, thumbnailSize, 'image/webp', plan.thumbnail.width, plan.thumbnail.height, null, null, identity),
        poster: record(guard.bucket, posterKey, posterSize, 'image/webp', plan.poster.width, plan.poster.height, null, null, identity),
      });
      const report = await this.report({
        media: inspected.media,
        originalBytes: downloaded.bytes,
        renditionSize,
        thumbnailSize,
        posterSize,
        downloadMs: downloaded.downloadMs,
        probeMs: inspected.probeMs,
        encodeMs,
        imageMs,
        uploadMs,
        totalMs: Date.now() - started,
        directory: paths.directory,
        rss: peakRss,
      });
      this.lastReport = report;
      this.logger.log(
        `pipeline original=${report.originalBytes} rendition=${report.renditionBytes} thumbnail=${report.thumbnailBytes} poster=${report.posterBytes} downloadMs=${report.downloadMs} probeMs=${report.probeMs} encodeMs=${report.encodeMs} imageMs=${report.imageMs} uploadMs=${report.uploadMs} totalMs=${report.totalMs} peakTempBytes=${report.peakTempBytes}`,
      );
      if (result.type === 'published') {
        publication = 'published';
        return { kind: 'PUBLISHED' };
      }
      if (result.type === 'cancelled') {
        publication = 'cancelled';
        return { kind: 'CANCEL' };
      }
      if (result.type === 'uncertain') {
        publication = 'uncertain';
        return { kind: 'UNCERTAIN' };
      }
      publication = 'definite-failure';
      return result.type === 'lost'
        ? { kind: 'LOST' }
        : { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' };
    } catch (error: unknown) {
      const outcome = classifyProcessingError(error, signal.aborted);
      publication = publicationState(outcome);
      return outcome;
    } finally {
      if (uploaded.length > 0) {
        await this.cleanup.cleanup({
          keys: uploaded,
          identity,
          publication,
          signal,
        }).catch(() => undefined);
      }
      if (paths !== null) {
        await this.temporary.cleanupAttempt(job.id, job.attempts).catch(() => undefined);
        await rmdir(path.dirname(paths.directory)).catch(() => undefined);
      }
    }
  }

  private async ensureCurrent(job: ClaimedProcessingJob, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new PipelineError('lost', 'WORKER_LOST');
    }
    const guard = await this.jobs.guard(job);
    if (guard.type === 'cancel') {
      throw new PipelineError('cancel', 'PROCESSING_CANCELLED');
    }
    if (guard.type === 'retry') {
      throw new PipelineError('retryable', 'PROCESSING_TEMPORARY');
    }
    if (guard.type !== 'ready') {
      throw new PipelineError('lost', 'WORKER_LOST');
    }
  }

  private async putDerivative(input: {
    filePath: string;
    storageKey: string;
    mimeType: string;
    identity: DerivativeObjectMetadata;
    signal: AbortSignal;
    stream: boolean;
    uploaded: UploadedObject[];
  }): Promise<void> {
    runUploadFault(input.storageKey);
    const bytes = await fileSize(input.filePath);
    await uploadVerifiedDerivative({
      storage: this.storage,
      filePath: input.filePath,
      storageKey: input.storageKey,
      mimeType: input.mimeType,
      identity: input.identity,
      signal: input.signal,
      stream: input.stream,
      uploaded: input.uploaded,
      bytes,
    });
  }

  private async report(input: {
    media: MediaInspection;
    originalBytes: number;
    renditionSize: number;
    thumbnailSize: number;
    posterSize: number;
    downloadMs: number;
    probeMs: number;
    encodeMs: number;
    imageMs: number;
    uploadMs: number;
    totalMs: number;
    directory: string;
    rss: number;
  }): Promise<PipelineTimings> {
    return {
      originalBytes: input.originalBytes,
      durationSeconds: input.media.durationSeconds,
      width: input.media.displayWidth,
      height: input.media.displayHeight,
      sourceCodec: input.media.videoCodec,
      renditionBytes: input.renditionSize,
      thumbnailBytes: input.thumbnailSize,
      posterBytes: input.posterSize,
      downloadMs: input.downloadMs,
      probeMs: input.probeMs,
      encodeMs: input.encodeMs,
      imageMs: input.imageMs,
      uploadMs: input.uploadMs,
      totalMs: input.totalMs,
      peakTempBytes: await directoryBytes(input.directory),
      workerRssBytes: input.rss,
    };
  }
}

function record(
  bucket: string,
  storageKey: string,
  bytes: number,
  mimeType: string,
  width: number,
  height: number,
  codec: string | null,
  durationMs: number | null,
  identity: DerivativeObjectMetadata,
): DerivativeRecord {
  return {
    bucket,
    storageKey,
    byteSize: BigInt(bytes),
    mimeType,
    widthPx: width,
    heightPx: height,
    codec,
    durationMs,
    identity,
  };
}

function publicationState(
  outcome: ProcessorOutcome,
): 'published' | 'definite-failure' | 'uncertain' | 'cancelled' {
  if (outcome.kind === 'UNCERTAIN') {
    return 'uncertain';
  }
  if (outcome.kind === 'CANCEL') {
    return 'cancelled';
  }
  if (outcome.kind === 'PUBLISHED') {
    return 'published';
  }
  return 'definite-failure';
}

export async function uploadVerifiedDerivative(input: {
  storage: Pick<StorageService, 'headObject' | 'putObject'>;
  filePath: string;
  storageKey: string;
  mimeType: string;
  identity: DerivativeObjectMetadata;
  signal: AbortSignal;
  stream: boolean;
  uploaded: Array<{ key: string; bytes: number; mimeType: string }>;
  bytes: number;
}): Promise<void> {
  const existing = await input.storage.headObject({
    storageKey: input.storageKey,
    abortSignal: input.signal,
  });
  if (derivativeHeadMatches(existing, input)) {
    input.uploaded.push({
      key: input.storageKey,
      bytes: input.bytes,
      mimeType: input.mimeType,
    });
    return;
  }
  if (existing.exists) {
    throw new PipelineError('uncertain', 'STORAGE_OPERATION_UNCERTAIN');
  }
  const body = input.stream ? createReadStream(input.filePath) : await readFile(input.filePath);
  let etag: string;
  try {
    const put = await input.storage.putObject({
      storageKey: input.storageKey,
      body,
      mimeType: input.mimeType,
      contentLength: input.bytes,
      derivative: input.identity,
      abortSignal: input.signal,
    });
    etag = put.etag;
  } catch (error: unknown) {
    if (isStorageError(error) && error.code === StorageErrorCode.OPERATION_UNCERTAIN) {
      const again = await input.storage.headObject({
        storageKey: input.storageKey,
        abortSignal: input.signal,
      });
      if (derivativeHeadMatches(again, input)) {
        input.uploaded.push({
          key: input.storageKey,
          bytes: input.bytes,
          mimeType: input.mimeType,
        });
        return;
      }
      throw new PipelineError('uncertain', 'STORAGE_OPERATION_UNCERTAIN');
    }
    throw error;
  }
  const confirmed = await input.storage.headObject({
    storageKey: input.storageKey,
    abortSignal: input.signal,
  });
  if (!derivativeHeadMatches(confirmed, input, etag)) {
    throw new PipelineError('uncertain', 'STORAGE_OPERATION_UNCERTAIN');
  }
  input.uploaded.push({
    key: input.storageKey,
    bytes: input.bytes,
    mimeType: input.mimeType,
  });
}

function derivativeHeadMatches(
  head: HeadObjectResult,
  input: {
    bytes: number;
    mimeType: string;
    identity: DerivativeObjectMetadata;
  },
  putEtag?: string,
): boolean {
  return (
    classifyDerivativeHead({
      expected: input.identity,
      expectedBytes: input.bytes,
      expectedMime: input.mimeType,
      head,
      putEtag,
    }) === 'match'
  );
}

async function fileSize(file: string): Promise<number> {
  return (await stat(file)).size;
}

async function directoryBytes(directory: string): Promise<number> {
  const entries = await readdir(directory);
  let total = 0;
  for (const entry of entries) {
    total += (await stat(path.join(directory, entry))).size;
  }
  return total;
}
