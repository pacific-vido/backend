import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap } from '@nestjs/common';
import { PROD_VIDEO_BUCKET } from '../storage/storage.constants.js';
import { PROCESSING_SCOPE, validProcessingScope, type ProcessingScope } from './queue/processing-canary.js';
import { StorageService } from '../storage/storage.service.js';
import { FfmpegCapabilities } from './ffmpeg/ffmpeg-capabilities.js';
import { PIPELINE_BUCKET, PROCESSING_PIPELINE_MODE } from './pipeline/pipeline.config.js';
import { QueueDatabase } from './queue/queue-database.js';
import { TemporaryStorage } from './temporary-storage/temporary-storage.js';

const STORAGE_READY_TIMEOUT_MS = 3_000;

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
    storage?: boolean;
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
    @Optional() @Inject(PIPELINE_BUCKET) private readonly pipelineBucket?: string,
    @Optional() @Inject(PROCESSING_SCOPE) private readonly scope?: ProcessingScope,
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
      config: this.pipelineMode?.enabled !== true ||
        validProcessingScope(this.scope, this.pipelineBucket === PROD_VIDEO_BUCKET),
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
    if (this.database && checks.config) {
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
    let storageReady = false;
    if (pipelineEnabled && checks.config && this.objects) {
      const bucketOk =
        this.pipelineBucket !== undefined &&
        this.objects.isEnabled() &&
        this.objects.configuredBucket() === this.pipelineBucket;
      storageReady = bucketOk && (await this.objects.pingBucket(STORAGE_READY_TIMEOUT_MS));
      checks.storage = storageReady;
    }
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
