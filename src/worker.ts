import path from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { fileURLToPath } from 'node:url';
import { resolvePipelineStartup } from './modules/video-processing/pipeline/pipeline.config.js';
import { productionScopeFact, assertProductionProcessingUnavailable } from './modules/video-processing/pipeline/production-processing.config.js';
import { resolveOrphanSweep } from './modules/video-processing/pipeline/orphan-sweep.policy.js';
import { resolveQueueStartup } from './modules/video-processing/queue/processing-queue.config.js';
import { WorkerModule } from './modules/video-processing/video-processing.module.js';
import { WorkerSettings } from './modules/video-processing/worker.config.js';

export async function startWorker(): Promise<void> {
  assertProductionProcessingUnavailable(process.env);
  resolveOrphanSweep(process.env);
  const startup = resolveQueueStartup(process.env);
  const pipeline = resolvePipelineStartup(process.env);
  const root = workerRoot(startup, pipeline);
  const app = await NestFactory.create(root, { abortOnError: false });
  app.enableShutdownHooks();
  const settings = app.get(WorkerSettings);
  await app.listen(settings.env.port, settings.env.listenHost);
  Logger.log(
    `Worker infrastructure listening on ${settings.env.listenHost}:${settings.env.port}. ${startupNote(startup, pipeline)}`,
    'Worker',
  );
}

function workerRoot(
  startup: ReturnType<typeof resolveQueueStartup>,
  pipeline: ReturnType<typeof resolvePipelineStartup>,
) {
  if (pipeline.mode === 'on' && startup.mode === 'off') {
    throw new Error('Refusing processing pipeline: processing queue is off');
  }
  if (startup.mode === 'staging' && pipeline.mode !== 'on') {
    throw new Error('Refusing remote staging: processing pipeline is off');
  }
  if (startup.mode === 'production' && pipeline.mode !== 'on') {
    throw new Error('Refusing production processing: processing pipeline is off');
  }
  if (startup.mode === 'off') {
    return WorkerModule.forRoot();
  }
  if (pipeline.mode !== 'on') {
    return WorkerModule.forQueue({
      databaseUrl: startup.url,
      env: process.env,
      processor: null,
    });
  }
  if (pipeline.target === 'production' && startup.mode !== 'production') {
    throw new Error('Refusing production processing: database mode is not production');
  }
  if (pipeline.target === 'remote-staging' && startup.mode !== 'staging') {
    throw new Error('Refusing remote staging: database mode is not remote-staging');
  }
  if (pipeline.target === 'local' && startup.mode !== 'local') {
    throw new Error('Refusing processing pipeline: database mode is not local');
  }
  return WorkerModule.forPipeline({
    databaseUrl: startup.url,
    env: process.env,
    r2: pipeline.r2,
  });
}

function startupNote(
  startup: ReturnType<typeof resolveQueueStartup>,
  pipeline: ReturnType<typeof resolvePipelineStartup>,
): string {
  if (startup.mode === 'off') {
    return 'Processing queue is disabled.';
  }
  if (pipeline.mode === 'on' && pipeline.target === 'production') {
    return `Production processing pipeline is enabled (scope=${productionScopeFact(process.env)}).`;
  }
  if (pipeline.mode === 'on' && pipeline.target === 'remote-staging') {
    return 'Remote staging processing pipeline is enabled.';
  }
  if (pipeline.mode === 'on') {
    return 'Development processing pipeline is enabled.';
  }
  return 'Processing queue is not claiming jobs.';
}

function isWorkerEntrypoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isWorkerEntrypoint()) {
  void startWorker().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Worker failed to start';
    const safeMessage = message
      .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-database-url]')
      .replace(/smtps?:\/\/\S+/gi, '[redacted-smtp-url]')
      .replace(/https?:\/\/\S*r2\.cloudflarestorage\.com\S*/gi, '[redacted-r2-url]');
    console.error(safeMessage);
    process.exit(1);
  });
}
