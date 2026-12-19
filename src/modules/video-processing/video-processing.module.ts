import { Module, type DynamicModule, type OnModuleDestroy, type Provider } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { ConfigModule } from '@nestjs/config';
import type { R2Environment } from '../../config/env.validation.js';
import { S3StorageClient, createS3Client } from '../storage/storage.client.js';
import { storageRuntimeOptions } from '../storage/storage.config.js';
import { StorageService } from '../storage/storage.service.js';
import { EncodeProfile } from './ffmpeg/encode-profile.js';
import { FfmpegCapabilities } from './ffmpeg/ffmpeg-capabilities.js';
import { ProcessRunner } from './ffmpeg/process-runner.js';
import { AttemptCleanupService } from './pipeline/attempt-cleanup.service.js';
import {
  OrphanSweeperService,
  OrphanSweepRuntime,
} from './pipeline/orphan-sweeper.service.js';
import { resolveOrphanSweep } from './pipeline/orphan-sweep.policy.js';
import { JobValidationService } from './pipeline/job-validation.service.js';
import { MediaValidationService } from './pipeline/media-validation.service.js';
import { OriginalDownloadService } from './pipeline/original-download.service.js';
import {
  PIPELINE_AUTHORIZED,
  PIPELINE_BUCKET,
  PROCESSING_PIPELINE_MODE,
  assertDevelopmentPipeline,
  assertRemoteStagingPipeline,
} from './pipeline/pipeline.config.js';
import { assertProductionAuthorized } from './pipeline/production-processing.config.js';
import { PROD_VIDEO_BUCKET } from '../storage/storage.constants.js';
import { ProcessingPublicationService } from './pipeline/processing-publication.service.js';
import { VideoImagesService } from './pipeline/video-images.service.js';
import { VideoProcessor } from './pipeline/video-processor.service.js';
import { VideoTranscoderService } from './pipeline/video-transcoder.service.js';
import {
  PROCESSING_CANARY_SCOPE,
  PROCESSING_SCOPE_REQUIRED,
  type ProcessingCanaryScope,
} from './queue/processing-canary.js';
import { ProcessingClaimService } from './queue/processing-claim.service.js';
import { ProcessingLeaseService } from './queue/processing-lease.service.js';
import {
  assertClaimProcessor,
  assertQueueDatabaseAllowed,
} from './queue/processing-queue.config.js';
import { readWorkerDatabaseMode } from './queue/staging-database.js';
import { ProcessingQueueService } from './queue/processing-queue.service.js';
import { PROCESSING_JOB_PROCESSOR } from './queue/processing-queue.types.js';
import type { ProcessingJobProcessor } from './queue/processing-queue.types.js';
import { ProcessingRecoveryService } from './queue/processing-recovery.service.js';
import { PostgresOrphanJobSource } from './queue/orphan-job.source.js';
import { QueueDatabase, WORKER_DATABASE_URL } from './queue/queue-database.js';
import { TemporaryStorage } from './temporary-storage/temporary-storage.js';
import { validateWorkerEnv } from './worker.config.js';
import { WorkerSettings } from './worker.config.js';
import { WorkerHealthController } from './worker-health.controller.js';
import { WorkerHealthService } from './worker-health.service.js';
import { ProcessingQueueRuntime } from './worker/processing-queue.runtime.js';
import {
  DisabledProcessingQueue,
  ProcessingQueueBootstrap,
  ProcessingWorkerService,
} from './worker/processing-worker.service.js';
import { WorkerShutdownService } from './worker-shutdown.service.js';

export interface QueueModuleOptions {
  databaseUrl: string;
  env: NodeJS.ProcessEnv;
  processor: ProcessingJobProcessor | null;
}

export interface PipelineModuleOptions {
  databaseUrl: string;
  env: NodeJS.ProcessEnv;
  r2: R2Environment;
}

@Module({})
export class WorkerModule {
  static forRoot(): DynamicModule {
    return this.build(null);
  }

  static forQueue(options: QueueModuleOptions): DynamicModule {
    const mode = readWorkerDatabaseMode(options.env);
    if (mode === 'remote-staging') {
      throw new Error('Refusing remote staging: processing pipeline is required');
    }
    if (mode === 'production') {
      throw new Error('Refusing production processing: processing pipeline is off');
    }
    assertQueueDatabaseAllowed(options.databaseUrl, options.env);
    assertClaimProcessor(options.processor);
    return this.build(options, null, null);
  }

  static forPipeline(options: PipelineModuleOptions): DynamicModule {
    const mode = readWorkerDatabaseMode(options.env);
    assertQueueDatabaseAllowed(options.databaseUrl, options.env);
    let scope: ProcessingCanaryScope | null = null;
    if (mode === 'production') {
      scope = assertProductionAuthorized(options.env);
      if (options.r2.R2_BUCKET !== PROD_VIDEO_BUCKET) {
        throw new Error('Refusing production processing: bucket must be pacificvido-prod-videos');
      }
    } else if (mode === 'remote-staging') {
      assertRemoteStagingPipeline(options.env, options.r2.R2_BUCKET);
    } else {
      assertDevelopmentPipeline(options.env, options.r2.R2_BUCKET);
    }
    return this.build(
      {
        databaseUrl: options.databaseUrl,
        env: options.env,
        processor: null,
      },
      options.r2,
      scope,
    );
  }

  private static build(
    queue: QueueModuleOptions | null,
    r2: R2Environment | null = null,
    scope: ProcessingCanaryScope | null = null,
  ): DynamicModule {
    const providers: Provider[] = [
      WorkerSettings,
      ProcessRunner,
      FfmpegCapabilities,
      TemporaryStorage,
      EncodeProfile,
      WorkerHealthService,
      ProcessingQueueBootstrap,
      WorkerShutdownService,
    ];
    if (r2 !== null && queue !== null) {
      providers.push(
        VideoProcessor,
        ProcessingWorkerService,
        {
          provide: ProcessingQueueRuntime,
          useExisting: ProcessingWorkerService,
        },
        {
          provide: PROCESSING_JOB_PROCESSOR,
          useExisting: VideoProcessor,
        },
        { provide: PIPELINE_AUTHORIZED, useValue: true },
        { provide: PROCESSING_PIPELINE_MODE, useValue: { enabled: true } },
        { provide: PIPELINE_BUCKET, useValue: r2.R2_BUCKET },
        JobValidationService,
        OriginalDownloadService,
        MediaValidationService,
        VideoTranscoderService,
        VideoImagesService,
        ProcessingPublicationService,
        AttemptCleanupService,
        ...orphanSweepProviders(queue.env, r2.R2_BUCKET),
        ProcessingClaimService,
        ProcessingLeaseService,
        ProcessingRecoveryService,
        ProcessingQueueService,
        ...storageProviders(r2),
      );
    } else if (queue === null || queue.processor === null) {
      providers.push(DisabledProcessingQueue, {
        provide: ProcessingQueueRuntime,
        useExisting: DisabledProcessingQueue,
      });
    } else {
      providers.push(ProcessingWorkerService, {
        provide: ProcessingQueueRuntime,
        useExisting: ProcessingWorkerService,
      });
      providers.push(
        {
          provide: PROCESSING_JOB_PROCESSOR,
          useValue: queue.processor,
        },
        ProcessingClaimService,
        ProcessingLeaseService,
        ProcessingRecoveryService,
        ProcessingQueueService,
      );
    }
    if (queue !== null) {
      providers.push(...databaseProviders(queue.databaseUrl));
    }
    if (scope !== null) {
      providers.push(
        { provide: PROCESSING_CANARY_SCOPE, useValue: scope },
        { provide: PROCESSING_SCOPE_REQUIRED, useValue: true },
      );
    }
    return {
      module: WorkerModule,
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          cache: true,
          ignoreEnvFile: true,
          validate: validateWorkerEnv,
        }),
      ],
      controllers: [WorkerHealthController],
      providers,
    };
  }
}

function orphanSweepProviders(env: NodeJS.ProcessEnv, bucket: string): Provider[] {
  const sweep = resolveOrphanSweep(env);
  if (!sweep.enabled) {
    return [];
  }
  return [
    PostgresOrphanJobSource,
    {
      provide: OrphanSweeperService,
      inject: [PostgresOrphanJobSource, StorageService],
      useFactory: (jobs: PostgresOrphanJobSource, storage: StorageService) =>
        new OrphanSweeperService(jobs, storage, {
          bucket,
          graceMs: sweep.graceSeconds * 1000,
          destructive: true,
        }),
    },
    OrphanSweepRuntime,
  ];
}

function storageProviders(r2: R2Environment): Provider[] {
  return [
    {
      provide: S3Client,
      useFactory: () => createS3Client(r2),
    },
    {
      provide: StorageService,
      inject: [S3Client],
      useFactory: (client: S3Client) =>
        new StorageService(new S3StorageClient(client), storageRuntimeOptions(r2.R2_BUCKET)),
    },
    {
      provide: StorageClientLifecycle,
      inject: [S3Client],
      useFactory: (client: S3Client) => new StorageClientLifecycle(client),
    },
  ];
}

class StorageClientLifecycle implements OnModuleDestroy {
  constructor(private readonly client: S3Client) {}

  onModuleDestroy(): void {
    this.client.destroy();
  }
}

function databaseProviders(url: string): Provider[] {
  return [
    { provide: WORKER_DATABASE_URL, useValue: url },
    {
      provide: QueueDatabase,
      inject: [WORKER_DATABASE_URL],
      useFactory: (connection: string) => new QueueDatabase(connection),
    },
  ];
}
