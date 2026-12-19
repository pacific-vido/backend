import { Readable } from 'node:stream';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../../storage/storage-key.factory.js';
import { stillFrameOffsetSeconds } from '../ffmpeg/encode-plan.js';
import type { MediaInspection } from '../ffmpeg/media-probe.js';
import { estimateAttemptDisk } from '../ffmpeg/disk-estimate.js';
import { WorkerModule } from '../video-processing.module.js';
import {
  assertDevelopmentPipeline,
  resolvePipelineStartup,
} from './pipeline.config.js';
import { classifyProcessingError, PipelineError } from './processing-pipeline.errors.js';
import {
  attemptObjectCleanup,
  classifyDerivativeHead,
  guardLoadedJob,
  imageViolations,
  leaseTrustWindowMs,
  outputHardCapBytes,
  renditionViolations,
  requiredFreeBytes,
  type LoadedJobRow,
} from './processing-pipeline.policy.js';
import { PIPELINE_CONFIRM_VALUE } from './processing-pipeline.types.js';
import { writeBoundedFile } from './original-download.service.js';

const JOB = '6d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const VIDEO = '7d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const FILE = '8d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a';

function row(overrides: Partial<LoadedJobRow> = {}): LoadedJobRow {
  return {
    jobStatus: 'RUNNING',
    lockedBy: 'w-worker',
    fence: 2,
    attempts: 1,
    leaseActive: true,
    videoStatus: 'PROCESSING',
    deletedAt: null,
    moderationStatus: 'CLEAR',
    disabledAt: null,
    sourceFileId: FILE,
    sourceVideoId: VIDEO,
    sourceKind: 'ORIGINAL',
    bucket: DEV_VIDEO_BUCKET,
    storageKey: `videos/${VIDEO}/original/${FILE}`,
    byteSize: 1000n,
    ...overrides,
  };
}

const expected = {
  jobId: JOB,
  videoId: VIDEO,
  sourceFileId: FILE,
  workerId: 'w-worker',
  fence: 2,
  attempts: 1,
  bucket: DEV_VIDEO_BUCKET,
};

function media(overrides: Partial<MediaInspection> = {}): MediaInspection {
  return {
    byteSize: 1000,
    durationSeconds: 5,
    formatName: 'mov,mp4',
    videoCodec: 'h264',
    videoStreamIndex: 0,
    codedWidth: 1280,
    codedHeight: 720,
    displayWidth: 1280,
    displayHeight: 720,
    rotationDegrees: 0,
    frameRate: 30,
    pixelFormat: 'yuv420p',
    hasAudio: true,
    audioCodec: 'aac',
    audioStreamIndex: 1,
    videoStreams: 1,
    audioStreams: 1,
    otherStreams: 0,
    ...overrides,
  };
}

describe('processing job guard', () => {
  it('accepts an owned running original in the worker bucket', () => {
    expect(guardLoadedJob(row(), expected)).toMatchObject({ type: 'ready', byteSize: 1000n });
  });

  it('rejects a different bucket without treating the file as unreadable', () => {
    expect(guardLoadedJob(row({ bucket: 'other-bucket' }), expected).type).toBe('retry');
    expect(guardLoadedJob(row({ bucket: PROD_VIDEO_BUCKET }), expected).type).toBe('retry');
  });

  it('cancels deleted, blocked, and disabled owners and loses a stale fence', () => {
    expect(guardLoadedJob(row({ deletedAt: new Date() }), expected).type).toBe('cancel');
    expect(guardLoadedJob(row({ moderationStatus: 'PLAYBACK_BLOCKED' }), expected).type).toBe('cancel');
    expect(guardLoadedJob(row({ disabledAt: new Date() }), expected).type).toBe('cancel');
    expect(guardLoadedJob(row({ fence: 1 }), expected).type).toBe('lost');
    expect(guardLoadedJob(row({ leaseActive: false }), expected).type).toBe('lost');
    expect(guardLoadedJob(row({ sourceKind: 'RENDITION' }), expected).type).toBe('lost');
  });
});

describe('bounded download', () => {
  it('writes the stream and stops when more bytes arrive than expected', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pv-download-'));
    const destination = path.join(directory, 'original.input');
    try {
      await writeBoundedFile({
        stream: Readable.from([Buffer.from('abcd')]),
        destination,
        expectedBytes: 4,
        signal: new AbortController().signal,
        stallMs: 5_000,
      });
      expect((await stat(destination)).size).toBe(4);
      await expect(
        writeBoundedFile({
          stream: Readable.from([Buffer.from('abcdef')]),
          destination,
          expectedBytes: 4,
          signal: new AbortController().signal,
          stallMs: 5_000,
        }),
      ).rejects.toBeInstanceOf(PipelineError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('disk budget', () => {
  it('reserves the worst-case peak before the duration is known and less after probe', () => {
    const worst = requiredFreeBytes({
      stage: 'before-download',
      originalBytes: 2_000_000,
      durationSeconds: null,
    });
    const probed = requiredFreeBytes({
      stage: 'before-encode',
      originalBytes: 2_000_000,
      durationSeconds: 5,
    });
    expect(worst).toBe(estimateAttemptDisk(2_000_000).peakBytes);
    expect(probed).toBeLessThan(worst);
    expect(outputHardCapBytes(5)).toBe(estimateAttemptDisk(0, 5).maxOutputBytes);
  });
});

describe('derivative checks', () => {
  it('accepts the planned rendition and rejects a partial image', () => {
    const source = media();
    const plan = {
      outputWidth: 1280,
      outputHeight: 720,
      frameRateCap: null as number | null,
      includeAudio: true,
      videoMap: '0:0',
      audioMap: '0:1',
      videoFilter: 'scale=1280:720',
      thumbnail: { width: 320, height: 180 },
      poster: { width: 1280, height: 720 },
    };
    expect(
      renditionViolations({
        fastStart: 'yes',
        media: source,
        plan,
        sourceDurationSeconds: 5,
        sourceFrameRate: 30,
        byteSize: 1000,
      }),
    ).toEqual([]);
    expect(
      renditionViolations({
        fastStart: 'no',
        media: source,
        plan,
        sourceDurationSeconds: 5,
        sourceFrameRate: 30,
        byteSize: 1000,
      }),
    ).toContain('FAST_START');
    expect(
      imageViolations({
        byteSize: 10,
        webp: true,
        width: 320,
        height: 180,
        expectedWidth: 320,
        expectedHeight: 180,
      }),
    ).toEqual([]);
    expect(stillFrameOffsetSeconds(0.1)).toBe(0);
    expect(stillFrameOffsetSeconds(10)).toBeCloseTo(1);
  });
});

describe('object identity and cleanup', () => {
  it('does not treat equal size as ownership and keeps uncertain objects', () => {
    const identity = { jobId: JOB, attempt: 1, fence: 2 };
    expect(
      classifyDerivativeHead({
        expected: identity,
        expectedBytes: 10,
        expectedMime: 'video/mp4',
        head: {
          exists: true,
          byteSize: 10,
          mimeType: 'video/mp4',
          etag: '"a"',
          lastModified: null,
          sessionId: null,
          derivative: null,
        },
      }),
    ).toBe('uncertain');
    expect(
      classifyDerivativeHead({
        expected: identity,
        expectedBytes: 10,
        expectedMime: 'video/mp4',
        head: {
          exists: true,
          byteSize: 10,
          mimeType: 'video/mp4',
          etag: '"a"',
          lastModified: null,
          sessionId: null,
          derivative: { jobId: JOB, attempt: 1, fence: 1 },
        },
      }),
    ).toBe('conflict');
    expect(
      classifyDerivativeHead({
        expected: identity,
        expectedBytes: 10,
        expectedMime: 'video/mp4',
        head: {
          exists: true,
          byteSize: 10,
          mimeType: 'video/mp4',
          etag: '"a"',
          lastModified: null,
          sessionId: null,
          derivative: identity,
        },
        putEtag: '"a"',
      }),
    ).toBe('match');
    expect(
      classifyDerivativeHead({
        expected: identity,
        expectedBytes: 10,
        expectedMime: 'video/mp4',
        head: {
          exists: true,
          byteSize: 10,
          mimeType: 'text/plain',
          etag: '"a"',
          lastModified: null,
          sessionId: null,
          derivative: identity,
        },
      }),
    ).toBe('conflict');
    expect(
      classifyDerivativeHead({
        expected: identity,
        expectedBytes: 10,
        expectedMime: 'video/mp4',
        head: {
          exists: true,
          byteSize: 10,
          mimeType: 'video/mp4',
          etag: '"other"',
          lastModified: null,
          sessionId: null,
          derivative: identity,
        },
        putEtag: '"a"',
      }),
    ).toBe('conflict');
    const key = renditionStorageKey(VIDEO, JOB, 1);
    expect(thumbnailStorageKey(VIDEO, JOB, 1)).not.toBe(key);
    expect(posterStorageKey(VIDEO, JOB, 2)).not.toBe(posterStorageKey(VIDEO, JOB, 1));
    expect(
      attemptObjectCleanup({
        key,
        expectedKey: key,
        verdict: 'match',
        registered: false,
        publication: 'uncertain',
        original: false,
      }),
    ).toBe('keep');
    expect(
      attemptObjectCleanup({
        key,
        expectedKey: key,
        verdict: 'match',
        registered: false,
        publication: 'definite-failure',
        original: false,
      }),
    ).toBe('delete');
    expect(
      attemptObjectCleanup({
        key: `videos/${VIDEO}/original/${FILE}`,
        expectedKey: `videos/${VIDEO}/original/${FILE}`,
        verdict: 'match',
        registered: true,
        publication: 'definite-failure',
        original: true,
      }),
    ).toBe('keep');
  });
});

describe('lease trust and errors', () => {
  it('keeps a monotonic window inside the lease and does not use a permanent code for disk loss', () => {
    const trust = leaseTrustWindowMs(60, 20);
    expect(trust).toBeGreaterThan(20_000);
    expect(trust).toBeLessThan(60_000);
    expect(
      classifyProcessingError(new PipelineError('retryable', 'PROCESSING_TEMPORARY'), false),
    ).toEqual({ kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' });
    expect(
      classifyProcessingError(new PipelineError('permanent', 'MEDIA_UNREADABLE'), false).kind,
    ).toBe('PERMANENT_FAILURE');
    expect(classifyProcessingError(new PipelineError('uncertain', 'STORAGE_OPERATION_UNCERTAIN'), false).kind).toBe(
      'UNCERTAIN',
    );
    expect(classifyProcessingError(new PipelineError('lost', 'WORKER_LOST'), true).kind).toBe('LOST');
  });
});

describe('development pipeline gate', () => {
  const account = '0123456789abcdef0123456789abcdef';
  const env = {
    NODE_ENV: 'test',
    WORKER_PIPELINE: 'on',
    WORKER_PIPELINE_CONFIRM: PIPELINE_CONFIRM_VALUE,
    R2_BUCKET: DEV_VIDEO_BUCKET,
    R2_ACCOUNT_ID: account,
    R2_ACCESS_KEY_ID: 'A'.repeat(16),
    R2_SECRET_ACCESS_KEY: 'B'.repeat(32),
    R2_ENDPOINT: `https://${account}.r2.cloudflarestorage.com`,
  };

  it('stays off by default and refuses production', () => {
    expect(resolvePipelineStartup({})).toEqual({ mode: 'off' });
    expect(() =>
      assertDevelopmentPipeline({ ...env, NODE_ENV: 'production' }, DEV_VIDEO_BUCKET),
    ).toThrow(/production/);
    expect(() =>
      assertDevelopmentPipeline({ ...env, R2_BUCKET: PROD_VIDEO_BUCKET }, PROD_VIDEO_BUCKET),
    ).toThrow(/pacificvido-dev-videos/);
    expect(() =>
      assertDevelopmentPipeline({ ...env, WORKER_PIPELINE_CONFIRM: 'no' }, DEV_VIDEO_BUCKET),
    ).toThrow(/confirmation/);
    expect(resolvePipelineStartup(env).mode).toBe('on');
    let refused = '';
    try {
      WorkerModule.forPipeline({
        databaseUrl: 'postgresql://user:secret@db.example:5432/pacificvido_test',
        env: {
          ...env,
          WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
          DATABASE_URL: 'postgresql://user:secret@127.0.0.1:5432/pacificvido_app',
        },
        r2: {
          R2_ACCOUNT_ID: account,
          R2_ACCESS_KEY_ID: 'A'.repeat(16),
          R2_SECRET_ACCESS_KEY: 'B'.repeat(32),
          R2_BUCKET: DEV_VIDEO_BUCKET,
          R2_ENDPOINT: `https://${account}.r2.cloudflarestorage.com`,
        },
      });
    } catch (error: unknown) {
      refused = error instanceof Error ? error.message : '';
    }
    expect(refused).toMatch(/host must be local/);
    expect(refused).not.toContain('secret');
  });
});
