import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { readProductionScope, type ProductionProcessingScope } from '../queue/processing-canary.js';
import {
  DATABASE_MODE_PRODUCTION,
  parsePostgresIdentity,
  remoteStagingConfirmed,
} from '../queue/staging-database.js';
import { PIPELINE_CONFIRM_VALUE } from './processing-pipeline.types.js';
import { QUEUE_CONFIRM_VALUE } from '../worker.constants.js';

/**
 * Compile-time default. The runtime gate is WORKER_PRODUCTION_RELEASE.
 * A deploy does not set that variable, so processing stays off.
 * Do not flip this constant to open production: the token below is the gate,
 * and a true constant would not be read as permission.
 */
export const PRODUCTION_PROCESSING_RELEASED = false as const;

/** Separate from WORKER_PRODUCTION_PROCESSING. Both are required. */
export const PRODUCTION_RELEASE_CONFIRM = 'pacificvido-production-released';

export const PRODUCTION_CONFIRM_VALUE = 'pacificvido-production-processing';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const PRIVATE_HOST_SUFFIX = '.railway.internal';
const R2_ACCOUNT = /^[a-f0-9]{32}$/;
const R2_ACCESS_KEY = /^[A-Za-z0-9]{16,128}$/;
const R2_SECRET = /^[!-~]{32,256}$/;
const PROJECT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SERVICE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface ProductionProcessingChecklist {
  queueRequested: boolean;
  processorRequested: boolean;
  productionEnvironment: boolean;
  productionBucket: boolean;
  workerDatabasePresent: boolean;
  productionConfirmed: boolean;
  railwayMatched: boolean;
  scope: 'canary' | 'all' | 'invalid';
  /** Runtime release token. Closed unless it matches PRODUCTION_RELEASE_CONFIRM. */
  released: boolean;
  /** Compile-time default. Stays false in this source tree. */
  defaultClosed: typeof PRODUCTION_PROCESSING_RELEASED;
  authorized: boolean;
}

export function productionProcessingReleased(env: NodeJS.ProcessEnv): boolean {
  return env.WORKER_PRODUCTION_RELEASE === PRODUCTION_RELEASE_CONFIRM;
}

export function evaluateProductionProcessing(
  env: NodeJS.ProcessEnv,
): ProductionProcessingChecklist {
  const failure = productionAuthorizationFailure(env);
  return {
    queueRequested:
      env.WORKER_PROCESSING_QUEUE === 'on' &&
      env.WORKER_QUEUE_CONFIRM === QUEUE_CONFIRM_VALUE,
    processorRequested:
      env.WORKER_PIPELINE === 'on' &&
      env.WORKER_PIPELINE_CONFIRM === PIPELINE_CONFIRM_VALUE,
    productionEnvironment: env.NODE_ENV === 'production',
    productionBucket: env.R2_BUCKET === PROD_VIDEO_BUCKET,
    workerDatabasePresent:
      typeof env.WORKER_DATABASE_URL === 'string' && env.WORKER_DATABASE_URL.length > 0,
    productionConfirmed: env.WORKER_PRODUCTION_CONFIRM === PRODUCTION_CONFIRM_VALUE,
    railwayMatched: railwayIdentityMatches(env),
    scope: productionScopeFact(env),
    released: productionProcessingReleased(env),
    defaultClosed: PRODUCTION_PROCESSING_RELEASED,
    authorized: failure === null,
  };
}

/**
 * True when this process is asking to process on production.
 * A configured production bucket with the queue and pipeline off is not a request.
 * NODE_ENV=production by itself is not a request.
 */
export function productionProcessingRequested(env: NodeJS.ProcessEnv): boolean {
  if (env.WORKER_PRODUCTION_PROCESSING === 'on') {
    return true;
  }
  const flagsOn =
    env.WORKER_PROCESSING_QUEUE === 'on' || env.WORKER_PIPELINE === 'on';
  if (env.WORKER_DATABASE_MODE === DATABASE_MODE_PRODUCTION && flagsOn) {
    return true;
  }
  if (env.R2_BUCKET === PROD_VIDEO_BUCKET && flagsOn) {
    return true;
  }
  return (
    env.NODE_ENV === 'production' &&
    env.WORKER_PIPELINE === 'on' &&
    !remoteStagingConfirmed(env)
  );
}

/**
 * Refuses a partial production request before any database connection.
 * A complete request returns. Infrastructure-only production does not throw.
 */
export function assertProductionProcessingUnavailable(env: NodeJS.ProcessEnv): void {
  if (incompleteStaging(env)) {
    throw new Error('Refusing remote staging: confirmation is incomplete');
  }
  if (!productionProcessingRequested(env)) {
    return;
  }
  const failure = productionAuthorizationFailure(env);
  if (failure !== null) {
    throw new Error(failure);
  }
}

/** Throws the first static reason, or returns the explicit production scope. Does not connect. */
export function assertProductionAuthorized(env: NodeJS.ProcessEnv): ProductionProcessingScope {
  const failure = productionAuthorizationFailure(env);
  if (failure !== null) {
    throw new Error(failure);
  }
  return readProductionScope(env);
}

function productionAuthorizationFailure(env: NodeJS.ProcessEnv): string | null {
  if (!productionProcessingReleased(env)) {
    return 'Refusing production processing: infrastructure release is not activated';
  }
  if (env.NODE_ENV !== 'production') {
    return 'Refusing production processing: NODE_ENV must be production';
  }
  if (env.WORKER_DATABASE_MODE !== DATABASE_MODE_PRODUCTION) {
    return 'Refusing production processing: production database mode is not available';
  }
  if (env.WORKER_PRODUCTION_PROCESSING !== 'on') {
    return 'Refusing production processing: WORKER_PRODUCTION_PROCESSING is off';
  }
  if (env.WORKER_PRODUCTION_CONFIRM !== PRODUCTION_CONFIRM_VALUE) {
    return 'Refusing production processing: production confirmation is missing';
  }
  if (env.WORKER_PROCESSING_QUEUE !== 'on' || env.WORKER_QUEUE_CONFIRM !== QUEUE_CONFIRM_VALUE) {
    return 'Refusing production processing: queue confirmation is missing';
  }
  if (env.WORKER_PIPELINE !== 'on' || env.WORKER_PIPELINE_CONFIRM !== PIPELINE_CONFIRM_VALUE) {
    return 'Refusing production processing: pipeline confirmation is missing';
  }
  const storage = productionStorageFailure(env);
  if (storage !== null) {
    return storage;
  }
  const database = productionDatabaseFailure(env);
  if (database !== null) {
    return database;
  }
  if (!railwayIdentityMatches(env)) {
    return 'Refusing production processing: Railway environment does not match';
  }
  if (env.WORKER_ORPHAN_SWEEP === 'on') {
    return 'Refusing orphan sweep: production deletion is not released';
  }
  try {
    readProductionScope(env);
  } catch (error: unknown) {
    return error instanceof Error
      ? error.message
      : 'Refusing production processing: canary scope is empty';
  }
  return null;
}

function productionStorageFailure(env: NodeJS.ProcessEnv): string | null {
  if (env.R2_BUCKET === DEV_VIDEO_BUCKET || env.R2_BUCKET !== PROD_VIDEO_BUCKET) {
    return 'Refusing production processing: bucket must be pacificvido-prod-videos';
  }
  const account = env.R2_ACCOUNT_ID ?? '';
  if (!R2_ACCOUNT.test(account) || !R2_ACCESS_KEY.test(env.R2_ACCESS_KEY_ID ?? '')) {
    return 'Refusing production processing: R2 configuration is incomplete';
  }
  if (!R2_SECRET.test(env.R2_SECRET_ACCESS_KEY ?? '')) {
    return 'Refusing production processing: R2 configuration is incomplete';
  }
  if (env.R2_ENDPOINT !== `https://${account}.r2.cloudflarestorage.com`) {
    return 'Refusing production processing: R2 configuration is incomplete';
  }
  return null;
}

function productionDatabaseFailure(env: NodeJS.ProcessEnv): string | null {
  const url = env.WORKER_DATABASE_URL;
  if (typeof url !== 'string' || url.length === 0) {
    return 'Refusing production processing: WORKER_DATABASE_URL is required';
  }
  const identity = parsePostgresIdentity(url);
  if (identity === undefined) {
    return 'Refusing production processing: WORKER_DATABASE_URL is not PostgreSQL';
  }
  if (LOCAL_HOSTS.has(identity.host)) {
    return 'Refusing production processing: local databases use local mode';
  }
  if (
    identity.port !== '5432' ||
    !identity.host.endsWith(PRIVATE_HOST_SUFFIX) ||
    identity.host.includes('..') ||
    identity.host.startsWith('.') ||
    identity.host.includes('rlwy.net') ||
    identity.host.includes('railway.app')
  ) {
    return 'Refusing production processing: database must use Railway private networking';
  }
  if (identity.name.includes('test')) {
    return 'Refusing production processing: database name looks like a test database';
  }
  const host = readDeclared(env.WORKER_PRODUCTION_DATABASE_HOST);
  const port = readDeclared(env.WORKER_PRODUCTION_DATABASE_PORT);
  const name = readDeclared(env.WORKER_PRODUCTION_DATABASE_NAME);
  if (host === undefined || port === undefined || name === undefined) {
    return 'Refusing production processing: declared database target is incomplete';
  }
  if (host !== identity.host || port !== identity.port || name !== identity.name) {
    return 'Refusing production processing: declared database target does not match WORKER_DATABASE_URL';
  }
  const application = env.DATABASE_URL;
  if (typeof application === 'string' && application.length > 0) {
    const current = parsePostgresIdentity(application);
    if (
      current === undefined ||
      current.host !== identity.host ||
      current.port !== identity.port ||
      current.name !== identity.name
    ) {
      return 'Refusing production processing: DATABASE_URL does not match the production target';
    }
  }
  return null;
}

export function productionTargetClass(env: NodeJS.ProcessEnv):
  | 'match'
  | 'missing'
  | 'local'
  | 'public'
  | 'incomplete'
  | 'mismatch' {
  const failure = productionDatabaseFailure(env);
  if (failure === null) {
    return 'match';
  }
  if (failure.includes('required') || failure.includes('not PostgreSQL')) {
    return 'missing';
  }
  if (failure.includes('local databases')) {
    return 'local';
  }
  if (failure.includes('private networking')) {
    return 'public';
  }
  if (failure.includes('incomplete')) {
    return 'incomplete';
  }
  return 'mismatch';
}

export function productionStorageReady(env: NodeJS.ProcessEnv): boolean {
  return productionStorageFailure(env) === null;
}

export function productionRailwayMatches(env: NodeJS.ProcessEnv): boolean {
  return railwayIdentityMatches(env);
}

function railwayIdentityMatches(env: NodeJS.ProcessEnv): boolean {
  if (
    env.RAILWAY_ENVIRONMENT_NAME !== 'production' ||
    env.WORKER_PRODUCTION_RAILWAY_ENVIRONMENT !== 'production'
  ) {
    return false;
  }
  const project = env.RAILWAY_PROJECT_ID;
  const expectedProject = env.WORKER_PRODUCTION_RAILWAY_PROJECT_ID;
  if (
    typeof project !== 'string' ||
    project !== expectedProject ||
    !PROJECT_ID.test(project)
  ) {
    return false;
  }
  const service = env.RAILWAY_SERVICE_NAME;
  const expectedService = env.WORKER_PRODUCTION_RAILWAY_SERVICE;
  if (
    typeof service !== 'string' ||
    service !== expectedService ||
    !SERVICE_NAME.test(service)
  ) {
    return false;
  }
  return true;
}

export function productionScopeFact(env: NodeJS.ProcessEnv): ProductionProcessingChecklist['scope'] {
  try {
    return readProductionScope(env).mode;
  } catch {
    return 'invalid';
  }
}

function incompleteStaging(env: NodeJS.ProcessEnv): boolean {
  return (
    env.WORKER_DATABASE_MODE === 'remote-staging' &&
    env.WORKER_PRODUCTION_PROCESSING !== 'on' &&
    env.R2_BUCKET !== PROD_VIDEO_BUCKET &&
    env.NODE_ENV === 'production' &&
    env.WORKER_PIPELINE === 'on' &&
    !remoteStagingConfirmed(env)
  );
}

function readDeclared(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || value !== value.trim()) {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed.length === 0 ? undefined : trimmed;
}
