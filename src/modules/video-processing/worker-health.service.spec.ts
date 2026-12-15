import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { FfmpegCapabilities } from './ffmpeg/ffmpeg-capabilities.js';
import { TemporaryStorage } from './temporary-storage/temporary-storage.js';
import { WorkerHealthController } from './worker-health.controller.js';
import { WorkerHealthService } from './worker-health.service.js';
import { PROCESSING_QUEUE_ENABLED } from './worker.constants.js';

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
});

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
});
