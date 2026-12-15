import path from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { fileURLToPath } from 'node:url';
import { resolvePipelineStartup } from './modules/video-processing/pipeline/pipeline.config.js';
import { assertProductionProcessingUnavailable } from './modules/video-processing/pipeline/production-processing.config.js';
import { resolveOrphanSweep } from './modules/video-processing/pipeline/orphan-sweep.policy.js';
import { resolveQueueStartup } from './modules/video-processing/queue/processing-queue.config.js';
import { WorkerModule } from './modules/video-processing/video-processing.module.js';
import { WorkerSettings } from './modules/video-processing/worker.config.js';

export async function startWorker(): Promise<void> {
  assertProductionProcessingUnavailable(process.env);
  resolveOrphanSweep(process.env);
  const startup = resolveQueueStartup(process.env);
  const pipeline = resolvePipelineStartup(process.env);
  if (pipeline.mode === 'on' && startup.mode !== 'local') {
    throw new Error('Refusing processing pipeline: processing queue is off');
  }
  const root =
    startup.mode === 'off'
      ? WorkerModule.forRoot()
      : pipeline.mode === 'on'
        ? WorkerModule.forPipeline({
            databaseUrl: startup.url,
            env: process.env,
            r2: pipeline.r2,
          })
        : WorkerModule.forQueue({
            databaseUrl: startup.url,
            env: process.env,
            processor: null,
          });
  const app = await NestFactory.create(root, { abortOnError: false });
  app.enableShutdownHooks();
  const settings = app.get(WorkerSettings);
  await app.listen(settings.env.port, settings.env.listenHost);
  const queueNote =
    startup.mode === 'off'
      ? 'Processing queue is disabled.'
      : pipeline.mode === 'on'
        ? 'Development processing pipeline is enabled.'
        : 'Processing queue is not claiming jobs.';
  Logger.log(
    `Worker infrastructure listening on ${settings.env.listenHost}:${settings.env.port}. ${queueNote}`,
    'Worker',
  );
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
