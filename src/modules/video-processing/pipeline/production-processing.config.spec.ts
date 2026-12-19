import { describe, expect, it } from 'vitest';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { resolvePipelineStartup } from './pipeline.config.js';
import { resolveOrphanSweep } from './orphan-sweep.policy.js';
import {
  assertProductionAuthorized,
  assertProductionProcessingUnavailable,
  evaluateProductionProcessing,
  PRODUCTION_PROCESSING_RELEASED,
  PRODUCTION_RELEASE_CONFIRM,
  productionProcessingReleased,
} from './production-processing.config.js';
import { resolveQueueStartup } from '../queue/processing-queue.config.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const SECRET = 'B'.repeat(32);
const PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const VIDEO = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const JOB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const URL = 'postgresql://worker:prod-secret@postgres.railway.internal:5432/railway';

function productionEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    WORKER_DATABASE_MODE: 'production',
    WORKER_DATABASE_URL: URL,
    WORKER_PRODUCTION_DATABASE_HOST: 'postgres.railway.internal',
    WORKER_PRODUCTION_DATABASE_PORT: '5432',
    WORKER_PRODUCTION_DATABASE_NAME: 'railway',
    RAILWAY_ENVIRONMENT_NAME: 'production',
    WORKER_PRODUCTION_RAILWAY_ENVIRONMENT: 'production',
    RAILWAY_PROJECT_ID: PROJECT,
    WORKER_PRODUCTION_RAILWAY_PROJECT_ID: PROJECT,
    RAILWAY_SERVICE_NAME: 'video-worker-dev',
    WORKER_PRODUCTION_RAILWAY_SERVICE: 'video-worker-dev',
    WORKER_PROCESSING_QUEUE: 'on',
    WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
    WORKER_PIPELINE: 'on',
    WORKER_PIPELINE_CONFIRM: 'pacificvido-pipeline',
    WORKER_PRODUCTION_PROCESSING: 'on',
    WORKER_PRODUCTION_CONFIRM: 'pacificvido-production-processing',
    WORKER_PRODUCTION_RELEASE: PRODUCTION_RELEASE_CONFIRM,
    WORKER_PROCESSING_SCOPE: 'canary',
    WORKER_CANARY_USER_ID: USER,
    WORKER_CANARY_VIDEO_ID: VIDEO,
    WORKER_CANARY_JOB_ID: JOB,
    WORKER_ORPHAN_SWEEP: 'off',
    R2_ACCOUNT_ID: ACCOUNT,
    R2_ACCESS_KEY_ID: 'A'.repeat(16),
    R2_SECRET_ACCESS_KEY: SECRET,
    R2_BUCKET: PROD_VIDEO_BUCKET,
    R2_ENDPOINT: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
    ...overrides,
  };
}

describe('production processing gate', () => {
  it('stays closed by default and does not treat NODE_ENV as permission', () => {
    expect(PRODUCTION_PROCESSING_RELEASED).toBe(false);
    expect(productionProcessingReleased({})).toBe(false);
    const checklist = evaluateProductionProcessing({ NODE_ENV: 'production' });
    expect(checklist.released).toBe(false);
    expect(checklist.defaultClosed).toBe(false);
    expect(checklist.authorized).toBe(false);
    expect(() => assertProductionProcessingUnavailable({ NODE_ENV: 'production' })).not.toThrow();
    expect(resolveQueueStartup({ NODE_ENV: 'production', WORKER_DATABASE_URL: URL })).toEqual({
      mode: 'off',
    });
    expect(resolvePipelineStartup({ NODE_ENV: 'production' })).toEqual({ mode: 'off' });
  });

  it('refuses a full production request when the release token is absent', () => {
    const env = productionEnv({ WORKER_PRODUCTION_RELEASE: undefined });
    delete env.WORKER_PRODUCTION_RELEASE;
    const checklist = evaluateProductionProcessing(env);
    expect(checklist.queueRequested).toBe(true);
    expect(checklist.processorRequested).toBe(true);
    expect(checklist.productionEnvironment).toBe(true);
    expect(checklist.productionBucket).toBe(true);
    expect(checklist.workerDatabasePresent).toBe(true);
    expect(checklist.productionConfirmed).toBe(true);
    expect(checklist.released).toBe(false);
    expect(checklist.authorized).toBe(false);
    expect(() => assertProductionProcessingUnavailable(env)).toThrow(/not activated/);
    expect(() => resolveQueueStartup(env)).toThrow(/not activated/);
  });

  it('refuses a missing production confirmation, incomplete R2, and the development bucket', () => {
    expect(() =>
      assertProductionAuthorized(productionEnv({ WORKER_PRODUCTION_CONFIRM: '' })),
    ).toThrow(/production confirmation is missing/);
    let incomplete = '';
    try {
      assertProductionAuthorized(productionEnv({ R2_SECRET_ACCESS_KEY: '' }));
    } catch (error: unknown) {
      incomplete = error instanceof Error ? error.message : '';
    }
    expect(incomplete).toMatch(/R2 configuration is incomplete/);
    expect(incomplete).not.toContain(SECRET);
    expect(incomplete).not.toContain('prod-secret');
    expect(() =>
      assertProductionAuthorized(productionEnv({ R2_BUCKET: DEV_VIDEO_BUCKET })),
    ).toThrow(/pacificvido-prod-videos/);
  });

  it('refuses the production bucket in local mode and in staging mode', () => {
    expect(() =>
      resolvePipelineStartup({
        WORKER_PIPELINE: 'on',
        WORKER_PIPELINE_CONFIRM: 'pacificvido-pipeline',
        NODE_ENV: 'test',
        R2_BUCKET: PROD_VIDEO_BUCKET,
        R2_ACCOUNT_ID: ACCOUNT,
        R2_ACCESS_KEY_ID: 'A'.repeat(16),
        R2_SECRET_ACCESS_KEY: SECRET,
        R2_ENDPOINT: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      }),
    ).toThrow(/pacificvido-dev-videos/);
    expect(() =>
      assertProductionProcessingUnavailable({
        NODE_ENV: 'production',
        WORKER_DATABASE_MODE: 'remote-staging',
        WORKER_PROCESSING_QUEUE: 'on',
        WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
        WORKER_PIPELINE: 'on',
        WORKER_PIPELINE_CONFIRM: 'pacificvido-pipeline',
        WORKER_STAGING_CONFIRM: 'pacificvido-remote-staging',
        WORKER_STAGING_ISOLATION_CONFIRM: 'pacificvido-staging-isolated',
        WORKER_PRODUCTION_PROCESSING: 'off',
        R2_BUCKET: PROD_VIDEO_BUCKET,
      }),
    ).toThrow(/not activated/);
  });

  it('refuses the wrong database target and the wrong Railway environment before connecting', () => {
    let target = '';
    try {
      resolveQueueStartup(
        productionEnv({
          WORKER_PRODUCTION_DATABASE_HOST: 'other.railway.internal',
        }),
      );
    } catch (error: unknown) {
      target = error instanceof Error ? error.message : '';
    }
    expect(target).toMatch(/declared database target does not match/);
    expect(target).not.toContain('prod-secret');
    expect(target).not.toContain(SECRET);
    expect(() =>
      resolveQueueStartup(
        productionEnv({
          WORKER_DATABASE_URL:
            'postgresql://worker:prod-secret@monorail.proxy.rlwy.net:5432/railway',
          WORKER_PRODUCTION_DATABASE_HOST: 'monorail.proxy.rlwy.net',
        }),
      ),
    ).toThrow(/private networking/);
    expect(() =>
      resolveQueueStartup(
        productionEnv({
          WORKER_DATABASE_URL: 'postgresql://worker:prod-secret@127.0.0.1:5432/railway',
          WORKER_PRODUCTION_DATABASE_HOST: '127.0.0.1',
        }),
      ),
    ).toThrow(/local databases/);
    expect(() =>
      assertProductionAuthorized(
        productionEnv({ RAILWAY_ENVIRONMENT_NAME: 'staging' }),
      ),
    ).toThrow(/Railway environment does not match/);
    expect(() =>
      assertProductionAuthorized(
        productionEnv({
          WORKER_DATABASE_URL:
            'postgresql://worker:prod-secret@postgres.railway.internal:5432/pacificvido_test',
          WORKER_PRODUCTION_DATABASE_NAME: 'pacificvido_test',
        }),
      ),
    ).toThrow(/test database/);
  });

  it('refuses an empty canary scope and does not release general processing', () => {
    expect(() =>
      assertProductionAuthorized(
        productionEnv({
          WORKER_CANARY_USER_ID: undefined,
          WORKER_CANARY_VIDEO_ID: undefined,
          WORKER_CANARY_JOB_ID: undefined,
        }),
      ),
    ).toThrow(/canary scope is empty/);
    expect(() =>
      assertProductionAuthorized(productionEnv({ WORKER_PROCESSING_SCOPE: 'all' })),
    ).toThrow(/general processing is not released/);
    const scope = assertProductionAuthorized(productionEnv());
    expect(scope).toEqual({ userId: USER, videoId: VIDEO, jobId: JOB });
  });

  it('accepts a complete canary configuration without opening a connection', () => {
    const env = productionEnv();
    expect(evaluateProductionProcessing(env).authorized).toBe(true);
    expect(() => assertProductionProcessingUnavailable(env)).not.toThrow();
    expect(resolveQueueStartup(env)).toEqual({ mode: 'production', url: URL });
    expect(resolvePipelineStartup(env).mode).toBe('on');
    expect(resolvePipelineStartup(env)).toMatchObject({ target: 'production' });
    expect(resolveOrphanSweep(env)).toEqual({ enabled: false });
    const pipeline = resolvePipelineStartup(env);
    if (pipeline.mode !== 'on') {
      throw new Error('expected the production pipeline');
    }
    expect(pipeline.r2.R2_BUCKET).toBe(PROD_VIDEO_BUCKET);
    expect(pipeline.r2.R2_ENDPOINT).toBe(`https://${ACCOUNT}.r2.cloudflarestorage.com`);
  });

  it('keeps destructive cleanup off and stops the queue without claiming', () => {
    expect(() =>
      resolveOrphanSweep(productionEnv({
        WORKER_ORPHAN_SWEEP: 'on',
        WORKER_ORPHAN_SWEEP_CONFIRM: 'pacificvido-orphan-sweep',
      })),
    ).toThrow(/bucket|production deletion/);
    expect(() => assertProductionAuthorized(productionEnv({ WORKER_ORPHAN_SWEEP: 'on' }))).toThrow(
      /production deletion is not released/,
    );
    const emergency = productionEnv({
      WORKER_PROCESSING_QUEUE: 'off',
      WORKER_PIPELINE: 'off',
      WORKER_PRODUCTION_PROCESSING: 'off',
      WORKER_PRODUCTION_RELEASE: undefined,
      WORKER_ORPHAN_SWEEP: 'off',
    });
    delete emergency.WORKER_PRODUCTION_RELEASE;
    expect(() => assertProductionProcessingUnavailable(emergency)).not.toThrow();
    expect(resolveQueueStartup(emergency)).toEqual({ mode: 'off' });
    expect(resolvePipelineStartup(emergency)).toEqual({ mode: 'off' });
    expect(resolveOrphanSweep(emergency)).toEqual({ enabled: false });
  });

  it('does not treat an infrastructure-only production process as a pipeline request', () => {
    expect(() =>
      assertProductionProcessingUnavailable({
        NODE_ENV: 'production',
        WORKER_PIPELINE: 'off',
        R2_BUCKET: PROD_VIDEO_BUCKET,
      }),
    ).not.toThrow();
  });
});
