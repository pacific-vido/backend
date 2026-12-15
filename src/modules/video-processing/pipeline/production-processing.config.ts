import { PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { remoteStagingConfirmed } from '../queue/staging-database.js';

/**
 * This release does not activate production processing. Removing the
 * development guards is not enough: startWorker consults this constant.
 */
export const PRODUCTION_PROCESSING_RELEASED = false as const;

export interface ProductionProcessingChecklist {
  queueRequested: boolean;
  processorRequested: boolean;
  productionEnvironment: boolean;
  productionBucket: boolean;
  workerDatabasePresent: boolean;
  infrastructureConfirmed: boolean;
  released: false;
}

const INFRASTRUCTURE_CONFIRM = 'pacificvido-infrastructure-ready';

export function evaluateProductionProcessing(
  env: NodeJS.ProcessEnv,
): ProductionProcessingChecklist {
  return {
    queueRequested: env.WORKER_PROCESSING_QUEUE === 'on' && env.WORKER_QUEUE_CONFIRM === 'pacificvido-queue',
    processorRequested: env.WORKER_PIPELINE === 'on' && env.WORKER_PIPELINE_CONFIRM === 'pacificvido-pipeline',
    productionEnvironment: env.NODE_ENV === 'production',
    productionBucket: env.R2_BUCKET === PROD_VIDEO_BUCKET,
    workerDatabasePresent: typeof env.WORKER_DATABASE_URL === 'string' && env.WORKER_DATABASE_URL.length > 0,
    infrastructureConfirmed: env.WORKER_INFRASTRUCTURE_CONFIRM === INFRASTRUCTURE_CONFIRM,
    released: PRODUCTION_PROCESSING_RELEASED,
  };
}

export function productionSignalsPresent(env: NodeJS.ProcessEnv): boolean {
  if (env.WORKER_PRODUCTION_PROCESSING === 'on') {
    return true;
  }
  if (env.R2_BUCKET === PROD_VIDEO_BUCKET) {
    return true;
  }
  return (
    env.NODE_ENV === 'production' &&
    env.WORKER_PIPELINE === 'on' &&
    !remoteStagingConfirmed(env)
  );
}

/**
 * Refuses every production signal. A complete checklist still does not start
 * the pipeline while PRODUCTION_PROCESSING_RELEASED is false.
 * A fully confirmed remote staging request on the development bucket is not
 * a production signal. Incomplete staging is refused here as staging, and
 * the release flag stays false.
 */
export function assertProductionProcessingUnavailable(env: NodeJS.ProcessEnv): void {
  if (
    env.WORKER_DATABASE_MODE === 'remote-staging' &&
    env.WORKER_PRODUCTION_PROCESSING !== 'on' &&
    env.R2_BUCKET !== PROD_VIDEO_BUCKET &&
    env.NODE_ENV === 'production' &&
    env.WORKER_PIPELINE === 'on' &&
    !remoteStagingConfirmed(env)
  ) {
    throw new Error('Refusing remote staging: confirmation is incomplete');
  }
  if (!productionSignalsPresent(env)) {
    return;
  }
  const checklist = evaluateProductionProcessing(env);
  if (!checklist.released) {
    throw new Error(
      'Refusing production processing: infrastructure release is not activated',
    );
  }
}
