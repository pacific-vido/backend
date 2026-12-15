import { assertLocalTestDatabase } from '../../../database/local-database-guard.js';
import { QUEUE_CONFIRM_VALUE } from '../worker.constants.js';
import type { ProcessingJobProcessor } from './processing-queue.types.js';

export type QueueStartup =
  | { mode: 'off' }
  | { mode: 'local'; url: string };

/**
 * The ordinary process leaves the queue off, including when a database URL
 * is present and was not requested. `on` still has to pass the same local
 * test-database guard as integration tests, plus WORKER_QUEUE_CONFIRM.
 */
export function resolveQueueStartup(env: NodeJS.ProcessEnv): QueueStartup {
  const flag = env.WORKER_PROCESSING_QUEUE;
  if (flag === undefined || flag === '' || flag === 'off') {
    return { mode: 'off' };
  }
  if (flag !== 'on') {
    throw new Error('WORKER_PROCESSING_QUEUE must be on or off');
  }
  const url = env.WORKER_DATABASE_URL;
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error('Refusing processing queue: WORKER_DATABASE_URL is required');
  }
  assertQueueDatabaseAllowed(url, env);
  return { mode: 'local', url };
}

export function assertQueueDatabaseAllowed(
  url: string,
  env: NodeJS.ProcessEnv,
): void {
  if (env.WORKER_QUEUE_CONFIRM !== QUEUE_CONFIRM_VALUE) {
    throw new Error('Refusing processing queue: confirmation flag is missing');
  }
  try {
    assertLocalTestDatabase(url, env);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Refusing processing queue';
    throw new Error(message.replaceAll('Refusing integration tests', 'Refusing processing queue'));
  }
}

export function assertClaimProcessor(
  processor: ProcessingJobProcessor | null,
  pipelineAuthorized = false,
): void {
  if (processor === null) {
    return;
  }
  if (processor.realPipeline === false) {
    return;
  }
  if (processor.realPipeline === true && pipelineAuthorized) {
    return;
  }
  throw new Error(
    'Refusing processing queue: real processing pipeline is not enabled',
  );
}

export function shouldClaimJobs(input: {
  queueEnabled: boolean;
  processor: { realPipeline: boolean } | null;
  pipelineAuthorized?: boolean;
}): boolean {
  if (!input.queueEnabled || input.processor === null) {
    return false;
  }
  if (input.processor.realPipeline === false) {
    return true;
  }
  return input.pipelineAuthorized === true;
}
