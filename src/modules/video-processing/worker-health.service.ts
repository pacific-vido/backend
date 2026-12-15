import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap } from '@nestjs/common';
import { DEV_VIDEO_BUCKET } from '../storage/storage.constants.js';
import { StorageService } from '../storage/storage.service.js';
import { FfmpegCapabilities } from './ffmpeg/ffmpeg-capabilities.js';
import { PROCESSING_PIPELINE_MODE } from './pipeline/pipeline.config.js';
import { QueueDatabase } from './queue/queue-database.js';
import { TemporaryStorage } from './temporary-storage/temporary-storage.js';

export interface ProcessingPipelineMode {
  readonly enabled: true;
}

export interface WorkerReadiness {
  infrastructureReady: boolean;
  processingReady: boolean;
  checks: {
    ffmpeg: boolean;
    ffprobe: boolean;
    encoders: boolean;
    tempDir: boolean;
    disk: boolean;
    config: boolean;
    postgres?: boolean;
  };
}

@Injectable()
export class WorkerHealthService implements OnApplicationBootstrap {
  private readonly logger = new Logger(WorkerHealthService.name);

  constructor(
    private readonly capabilities: FfmpegCapabilities,
    private readonly storage: TemporaryStorage,
    @Optional() @Inject(QueueDatabase) private readonly database?: QueueDatabase,
    @Optional() @Inject(PROCESSING_PIPELINE_MODE) private readonly pipelineMode?: ProcessingPipelineMode,
    @Optional() @Inject(StorageService) private readonly objects?: StorageService,
  ) {}

  liveness(): { live: true } {
    return { live: true };
  }

  async readiness(): Promise<WorkerReadiness> {
    const checks: WorkerReadiness['checks'] = {
      ffmpeg: false,
      ffprobe: false,
      encoders: false,
      tempDir: false,
      disk: false,
      config: true,
    };
    try {
      await this.storage.assertRoot();
      checks.tempDir = true;
      await this.storage.assertInfrastructureDisk();
      checks.disk = true;
    } catch {
      checks.disk = false;
    }
    try {
      const report = await this.capabilities.detect();
      checks.ffmpeg = report.ffmpegAvailable;
      checks.ffprobe = report.ffprobeAvailable;
      checks.encoders =
        report.encoders.libx264 &&
        report.encoders.aac &&
        report.encoders.libwebp &&
        report.muxers.mp4 &&
        report.demuxers.mov &&
        report.demuxers.webm &&
        report.filters.scale &&
        report.filters.fps &&
        report.filters.format;
    } catch {
      checks.ffmpeg = false;
    }
    let databaseReady = true;
    if (this.database) {
      const postgres = await this.database.ping();
      checks.postgres = postgres;
      databaseReady = postgres;
    }
    const infrastructureReady =
      checks.ffmpeg &&
      checks.ffprobe &&
      checks.encoders &&
      checks.tempDir &&
      checks.disk &&
      checks.config &&
      databaseReady;
    const pipelineEnabled = this.pipelineMode?.enabled === true;
    const storageReady =
      this.objects?.isEnabled() === true &&
      this.objects.configuredBucket() === DEV_VIDEO_BUCKET;
    return {
      infrastructureReady,
      processingReady: pipelineEnabled && infrastructureReady && storageReady && databaseReady,
      checks,
    };
  }

  async onApplicationBootstrap(): Promise<void> {
    const report = await this.readiness();
    this.logger.log(
      `infrastructureReady=${report.infrastructureReady} processingReady=${report.processingReady}`,
    );
  }
}
