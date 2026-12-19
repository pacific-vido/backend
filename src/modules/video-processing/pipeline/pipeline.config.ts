import type { R2Environment } from '../../../config/env.validation.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import {
  readWorkerDatabaseMode,
  remoteStagingConfirmed,
} from '../queue/staging-database.js';
import { assertProductionAuthorized } from './production-processing.config.js';
import { PIPELINE_CONFIRM_VALUE } from './processing-pipeline.types.js';

export const PIPELINE_BUCKET = Symbol('PIPELINE_BUCKET');
export const PIPELINE_AUTHORIZED = Symbol('PIPELINE_AUTHORIZED');
export const PROCESSING_PIPELINE_MODE = Symbol('PROCESSING_PIPELINE_MODE');

const R2_ACCOUNT = /^[a-f0-9]{32}$/;
const R2_ACCESS_KEY = /^[A-Za-z0-9]{16,128}$/;
const R2_SECRET = /^[!-~]{32,256}$/;

export type PipelineStartup =
  | { mode: 'off' }
  | { mode: 'on'; target: 'local' | 'remote-staging' | 'production'; r2: R2Environment };

/**
 * The real pipeline stays off unless the queue is also requested and a
 * separate confirmation flag is set. Local mode refuses NODE_ENV=production.
 * Remote staging is a different path and still refuses the production bucket.
 */
export function resolvePipelineStartup(env: NodeJS.ProcessEnv): PipelineStartup {
  const flag = env.WORKER_PIPELINE;
  if (flag === undefined || flag === '' || flag === 'off') {
    return { mode: 'off' };
  }
  if (flag !== 'on') {
    throw new Error('WORKER_PIPELINE must be on or off');
  }
  const mode = readWorkerDatabaseMode(env);
  if (mode === 'production') {
    return { mode: 'on', target: 'production', r2: readProductionWorkerR2(env) };
  }
  if (mode === 'remote-staging') {
    return { mode: 'on', target: 'remote-staging', r2: readStagingWorkerR2(env) };
  }
  return { mode: 'on', target: 'local', r2: readDevelopmentWorkerR2(env) };
}

export function assertDevelopmentPipeline(env: NodeJS.ProcessEnv, bucket: string): void {
  if (env.WORKER_PIPELINE !== 'on') {
    throw new Error('Refusing processing pipeline: WORKER_PIPELINE is off');
  }
  if (env.WORKER_PIPELINE_CONFIRM !== PIPELINE_CONFIRM_VALUE) {
    throw new Error('Refusing processing pipeline: confirmation flag is missing');
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('Refusing processing pipeline: production processing is not enabled');
  }
  if (bucket !== DEV_VIDEO_BUCKET || env.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error('Refusing processing pipeline: bucket must be pacificvido-dev-videos');
  }
}

export function assertRemoteStagingPipeline(env: NodeJS.ProcessEnv, bucket: string): void {
  if (!remoteStagingConfirmed(env)) {
    throw new Error('Refusing remote staging: confirmation is incomplete');
  }
  if (bucket !== DEV_VIDEO_BUCKET || env.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error('Refusing remote staging: bucket must be pacificvido-dev-videos');
  }
}

export function readDevelopmentWorkerR2(env: NodeJS.ProcessEnv): R2Environment {
  assertDevelopmentPipeline(env, typeof env.R2_BUCKET === 'string' ? env.R2_BUCKET : '');
  return readWorkerR2(env, DEV_VIDEO_BUCKET);
}

export function readStagingWorkerR2(env: NodeJS.ProcessEnv): R2Environment {
  assertRemoteStagingPipeline(env, typeof env.R2_BUCKET === 'string' ? env.R2_BUCKET : '');
  return readWorkerR2(env, DEV_VIDEO_BUCKET);
}

export function readProductionWorkerR2(env: NodeJS.ProcessEnv): R2Environment {
  assertProductionAuthorized(env);
  if (env.R2_BUCKET !== PROD_VIDEO_BUCKET) {
    throw new Error('Refusing production processing: bucket must be pacificvido-prod-videos');
  }
  return readWorkerR2(env, PROD_VIDEO_BUCKET);
}

function readWorkerR2(
  env: NodeJS.ProcessEnv,
  bucket: typeof DEV_VIDEO_BUCKET | typeof PROD_VIDEO_BUCKET,
): R2Environment {
  const accountId = readField(env.R2_ACCOUNT_ID, R2_ACCOUNT, 'R2_ACCOUNT_ID');
  const accessKeyId = readField(env.R2_ACCESS_KEY_ID, R2_ACCESS_KEY, 'R2_ACCESS_KEY_ID');
  const secretAccessKey = readField(env.R2_SECRET_ACCESS_KEY, R2_SECRET, 'R2_SECRET_ACCESS_KEY');
  if (env.R2_BUCKET !== bucket) {
    throw new Error(
      bucket === PROD_VIDEO_BUCKET
        ? 'Refusing production processing: bucket must be pacificvido-prod-videos'
        : 'Refusing processing pipeline: bucket must be pacificvido-dev-videos',
    );
  }
  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  if (env.R2_ENDPOINT !== endpoint) {
    throw new Error('Refusing processing pipeline: R2 endpoint does not match the account');
  }
  return {
    R2_ACCOUNT_ID: accountId,
    R2_ACCESS_KEY_ID: accessKeyId,
    R2_SECRET_ACCESS_KEY: secretAccessKey,
    R2_BUCKET: bucket,
    R2_ENDPOINT: endpoint,
  };
}

function readField(value: unknown, pattern: RegExp, name: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`Refusing processing pipeline: ${name} is invalid`);
  }
  return value;
}
