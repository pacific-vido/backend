import { PIPELINE_CONFIRM_VALUE } from '../pipeline/processing-pipeline.types.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { QUEUE_CONFIRM_VALUE } from '../worker.constants.js';

/** Separate from WORKER_QUEUE_CONFIRM. Local mode does not read this value. */
export const STAGING_CONFIRM_VALUE = 'pacificvido-remote-staging';

/** Operator attestation that the database is not the API or production database. */
export const STAGING_ISOLATION_CONFIRM_VALUE = 'pacificvido-staging-isolated';

export const DATABASE_MODE_LOCAL = 'local';
export const DATABASE_MODE_REMOTE_STAGING = 'remote-staging';
export const DATABASE_MODE_PRODUCTION = 'production';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const PRIVATE_HOST_SUFFIX = '.railway.internal';

/**
 * Exact private identities the worker may open in remote-staging mode.
 * A database name containing "test" or "dev" is not an entry.
 * Add a host only after a separate staging PostgreSQL service exists.
 * Do not add the API database.
 */
export const AGREED_STAGING_DATABASE_TARGETS: readonly StagingDatabaseTarget[] = [];

export interface StagingDatabaseTarget {
  host: string;
  port: string;
  name: string;
}

export interface DatabaseIdentity {
  host: string;
  port: string;
  name: string;
}

export type WorkerDatabaseMode = 'local' | 'remote-staging';

/**
 * Flags that distinguish a remote staging request from production processing.
 * NODE_ENV=production is the image default and is not itself a production release.
 */
export function remoteStagingConfirmed(env: NodeJS.ProcessEnv): boolean {
  return (
    env.WORKER_DATABASE_MODE === DATABASE_MODE_REMOTE_STAGING &&
    env.WORKER_STAGING_CONFIRM === STAGING_CONFIRM_VALUE &&
    env.WORKER_STAGING_ISOLATION_CONFIRM === STAGING_ISOLATION_CONFIRM_VALUE &&
    env.WORKER_PROCESSING_QUEUE === 'on' &&
    env.WORKER_QUEUE_CONFIRM === QUEUE_CONFIRM_VALUE &&
    env.WORKER_PIPELINE === 'on' &&
    env.WORKER_PIPELINE_CONFIRM === PIPELINE_CONFIRM_VALUE &&
    env.R2_BUCKET === DEV_VIDEO_BUCKET &&
    env.WORKER_PRODUCTION_PROCESSING !== 'on'
  );
}

export function readWorkerDatabaseMode(env: NodeJS.ProcessEnv): WorkerDatabaseMode {
  const value = env.WORKER_DATABASE_MODE;
  if (value === undefined || value === '' || value === DATABASE_MODE_LOCAL) {
    return 'local';
  }
  if (value === DATABASE_MODE_REMOTE_STAGING) {
    return 'remote-staging';
  }
  if (value === DATABASE_MODE_PRODUCTION) {
    throw new Error('Refusing processing queue: production database mode is not available');
  }
  throw new Error('WORKER_DATABASE_MODE must be local or remote-staging');
}

/**
 * Remote staging is a reviewed target plus explicit flags.
 * The local test-database guard is not consulted and is not weakened.
 * A matching name fragment such as "test" or "dev" is not acceptance.
 */
export function assertRemoteStagingDatabase(
  url: string,
  env: NodeJS.ProcessEnv,
  targets: readonly StagingDatabaseTarget[] = AGREED_STAGING_DATABASE_TARGETS,
): void {
  if (env.WORKER_STAGING_CONFIRM !== STAGING_CONFIRM_VALUE) {
    throw new Error('Refusing remote staging: staging confirmation flag is missing');
  }
  if (env.WORKER_STAGING_ISOLATION_CONFIRM !== STAGING_ISOLATION_CONFIRM_VALUE) {
    throw new Error('Refusing remote staging: isolation confirmation flag is missing');
  }
  if (env.WORKER_PIPELINE !== 'on' || env.WORKER_PIPELINE_CONFIRM !== PIPELINE_CONFIRM_VALUE) {
    throw new Error('Refusing remote staging: processing pipeline is off');
  }
  if (env.WORKER_PRODUCTION_PROCESSING === 'on' || env.R2_BUCKET === PROD_VIDEO_BUCKET) {
    throw new Error('Refusing remote staging: production processing is not enabled');
  }
  if (env.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error('Refusing remote staging: bucket must be pacificvido-dev-videos');
  }
  const identity = parsePostgresIdentity(url);
  if (identity === undefined) {
    throw new Error('Refusing remote staging: WORKER_DATABASE_URL is not PostgreSQL');
  }
  if (LOCAL_HOSTS.has(identity.host)) {
    throw new Error('Refusing remote staging: local databases use local mode');
  }
  if (identity.port !== '5432' || !isPrivateRailwayHost(identity.host)) {
    throw new Error('Refusing remote staging: database must use Railway private networking');
  }
  if (identity.name.includes('prod') || identity.host.includes('prod')) {
    throw new Error('Refusing remote staging: database target looks like production');
  }
  assertDeclaredTarget(identity, env);
  assertNotApplicationDatabase(identity, env);
  const agreed = targets.some(
    (target) =>
      target.host.trim().toLowerCase() === identity.host &&
      target.port.trim() === identity.port &&
      target.name.trim().toLowerCase() === identity.name,
  );
  if (!agreed) {
    throw new Error('Refusing remote staging: database is not an agreed staging target');
  }
}

function assertDeclaredTarget(identity: DatabaseIdentity, env: NodeJS.ProcessEnv): void {
  const host = readDeclared(env.WORKER_STAGING_DATABASE_HOST);
  const port = readDeclared(env.WORKER_STAGING_DATABASE_PORT);
  const name = readDeclared(env.WORKER_STAGING_DATABASE_NAME);
  if (host === undefined || port === undefined || name === undefined) {
    throw new Error('Refusing remote staging: declared database target is incomplete');
  }
  if (host !== identity.host || port !== identity.port || name !== identity.name) {
    throw new Error('Refusing remote staging: declared database target does not match WORKER_DATABASE_URL');
  }
}

function assertNotApplicationDatabase(identity: DatabaseIdentity, env: NodeJS.ProcessEnv): void {
  const application = env.DATABASE_URL;
  if (typeof application !== 'string' || application.length === 0) {
    return;
  }
  const current = parsePostgresIdentity(application);
  if (
    current !== undefined &&
    current.host === identity.host &&
    current.port === identity.port &&
    current.name === identity.name
  ) {
    throw new Error(
      'Refusing remote staging: WORKER_DATABASE_URL must not be the application DATABASE_URL',
    );
  }
}

function readDeclared(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  if (value !== value.trim()) {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed;
}

function isPrivateRailwayHost(host: string): boolean {
  if (!host.endsWith(PRIVATE_HOST_SUFFIX)) {
    return false;
  }
  if (host.includes('..') || host.startsWith('.') || host.includes('rlwy.net')) {
    return false;
  }
  return true;
}

export function parsePostgresIdentity(value: string): DatabaseIdentity | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    return undefined;
  }
  const name = decodeURIComponent(parsed.pathname.replace(/^\//, '')).toLowerCase();
  if (name.length === 0 || name.includes('/')) {
    return undefined;
  }
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase(),
    port: parsed.port || '5432',
    name,
  };
}
