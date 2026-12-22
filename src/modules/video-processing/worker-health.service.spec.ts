import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../storage/storage.constants.js';
import { FfmpegCapabilities } from './ffmpeg/ffmpeg-capabilities.js';
import { QueueDatabase } from './queue/queue-database.js';
import { TemporaryStorage } from './temporary-storage/temporary-storage.js';
import { WorkerHealthController } from './worker-health.controller.js';
import { WorkerHealthService } from './worker-health.service.js';
import { PROCESSING_QUEUE_ENABLED } from './worker.constants.js';
import type { StorageService } from '../storage/storage.service.js';

const readyReport = {
  ffmpegAvailable: true,
  ffprobeAvailable: true,
  encoders: { libx264: true, aac: true, libwebp: true },
  muxers: { mp4: true },
  demuxers: { mov: true, webm: true },
  filters: { scale: true, fps: true, format: true },
  ffmpegVersion: 'ffmpeg version test',
  ffprobeVersion: 'ffprobe version test',
  ready: true,
};

describe('WorkerHealthService', () => {
  it('separates infrastructure readiness from processing readiness', async () => {
    const health = new WorkerHealthService(
      { detect: async () => readyReport } as unknown as FfmpegCapabilities,
      {
        assertRoot: async () => undefined,
        assertInfrastructureDisk: async () => undefined,
      } as unknown as TemporaryStorage,
    );
    const report = await health.readiness();
    expect(report.infrastructureReady).toBe(true);
    expect(report.processingReady).toBe(false);
    expect(PROCESSING_QUEUE_ENABLED).toBe(false);
    expect(report.checks).toEqual({
      ffmpeg: true,
      ffprobe: true,
      encoders: true,
      tempDir: true,
      disk: true,
      config: true,
    });
  });

  it('stays infrastructure-not-ready when disk space is short', async () => {
    const health = new WorkerHealthService(
      { detect: async () => readyReport } as unknown as FfmpegCapabilities,
      {
        assertRoot: async () => undefined,
        assertInfrastructureDisk: async () => {
          throw new Error('full');
        },
      } as unknown as TemporaryStorage,
    );
    const report = await health.readiness();
    expect(report.infrastructureReady).toBe(false);
    expect(report.processingReady).toBe(false);
    expect(report.checks.tempDir).toBe(true);
    expect(report.checks.disk).toBe(false);
  });

  it('stays not ready until postgres, storage, ffmpeg, and disk all answer', async () => {
    const storage = {
      isEnabled: () => true,
      configuredBucket: () => DEV_VIDEO_BUCKET,
      pingBucket: async () => true,
    };
    const ready = await healthWith(true, true, storage).readiness();
    expect(ready.infrastructureReady).toBe(true);
    expect(ready.processingReady).toBe(true);
    expect(JSON.stringify(ready)).not.toContain('://');
    expect(JSON.stringify(ready)).not.toContain('secret');

    const storageDown = await healthWith(true, false, storage).readiness();
    expect(storageDown.infrastructureReady).toBe(true);
    expect(storageDown.processingReady).toBe(false);

    const databaseDown = await healthWith(false, true, storage).readiness();
    expect(databaseDown.infrastructureReady).toBe(false);
    expect(databaseDown.processingReady).toBe(false);

    const productionStorage = {
      isEnabled: () => true,
      configuredBucket: () => PROD_VIDEO_BUCKET,
      pingBucket: async () => true,
    };
    const wrongBucket = await healthWith(true, true, productionStorage).readiness();
    expect(wrongBucket.processingReady).toBe(false);
    for (const scope of [
      { mode: 'canary', userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', videoId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', jobId: null } as const,
      { mode: 'all' } as const,
      { mode: 'isolated' } as const,
      undefined,
    ]) {
      const ping = vi.fn(async () => true);
      const production = new WorkerHealthService(
        { detect: async () => readyReport } as unknown as FfmpegCapabilities,
        {
          assertRoot: async () => undefined,
          assertInfrastructureDisk: async () => undefined,
        } as unknown as TemporaryStorage,
        { ping } as unknown as QueueDatabase,
        { enabled: true },
        productionStorage as unknown as StorageService,
        PROD_VIDEO_BUCKET,
        scope,
      );
      const productionReady = await production.readiness();
      const expected = scope?.mode === 'canary' || scope?.mode === 'all';
      expect(productionReady.processingReady).toBe(expected);
      expect(ping).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(JSON.stringify(productionReady)).not.toContain('secret');
      expect(JSON.stringify(productionReady)).not.toContain(PROD_VIDEO_BUCKET);
    }
  });
});

function healthWith(
  postgres: boolean,
  storageUp: boolean,
  storage: {
    isEnabled: () => boolean;
    configuredBucket: () => string;
    pingBucket: () => Promise<boolean>;
  },
): WorkerHealthService {
  return new WorkerHealthService(
    { detect: async () => readyReport } as unknown as FfmpegCapabilities,
    {
      assertRoot: async () => undefined,
      assertInfrastructureDisk: async () => undefined,
    } as unknown as TemporaryStorage,
    { ping: async () => postgres } as unknown as QueueDatabase,
    { enabled: true },
    {
      ...storage,
      pingBucket: async () => storageUp,
    } as unknown as StorageService,
    DEV_VIDEO_BUCKET,
    { mode: 'isolated' },
  );
}

describe('WorkerHealthController', () => {
  it('returns 503 while processing is disabled, without paths or config', async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      controllers: [WorkerHealthController],
      providers: [
        {
          provide: WorkerHealthService,
          useValue: {
            liveness: () => ({ live: true }),
            readiness: async () => ({
              infrastructureReady: true,
              processingReady: false,
              checks: {
                ffmpeg: true,
                ffprobe: true,
                encoders: true,
                tempDir: true,
                disk: true,
                config: true,
              },
            }),
          },
        },
      ],
    }).compile();
    const controller = moduleRef.get(WorkerHealthController);
    const response = { statusCode: 200, status(code: number) { this.statusCode = code; return this; } };
    const body = await controller.ready(response as unknown as Response);
    expect(response.statusCode).toBe(503);
    expect(body).toEqual({
      infrastructureReady: true,
      processingReady: false,
    });
    expect(JSON.stringify(body)).not.toContain('ffmpeg');
    expect(controller.live()).toEqual({ live: true });
  });

  it('returns 200 only when infrastructure and processing are both ready', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WorkerHealthController],
      providers: [
        {
          provide: WorkerHealthService,
          useValue: {
            liveness: () => ({ live: true }),
            readiness: async () => ({
              infrastructureReady: true,
              processingReady: true,
              checks: {
                ffmpeg: true,
                ffprobe: true,
                encoders: true,
                tempDir: true,
                disk: true,
                config: true,
                postgres: true,
                storage: true,
              },
            }),
          },
        },
      ],
    }).compile();
    const controller = moduleRef.get(WorkerHealthController);
    const response = { statusCode: 200, status(code: number) { this.statusCode = code; return this; } };
    const body = await controller.ready(response as unknown as Response);
    expect(response.statusCode).toBe(200);
    expect(body).toEqual({ infrastructureReady: true, processingReady: true });
    expect(Object.keys(body)).toEqual(['infrastructureReady', 'processingReady']);
    expect(JSON.stringify(body)).not.toContain('postgres');
  });
});
