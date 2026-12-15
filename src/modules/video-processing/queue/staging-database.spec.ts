import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertLocalTestDatabase } from '../../../database/local-database-guard.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { resolvePipelineStartup } from '../pipeline/pipeline.config.js';
import { WorkerModule } from '../video-processing.module.js';
import { resolveQueueStartup } from './processing-queue.config.js';
import {
  AGREED_STAGING_DATABASE_TARGETS,
  STAGING_CONFIRM_VALUE,
  STAGING_ISOLATION_CONFIRM_VALUE,
  type StagingDatabaseTarget,
} from './staging-database.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const AGREED: readonly StagingDatabaseTarget[] = [
  {
    host: 'postgres-staging.railway.internal',
    port: '5432',
    name: 'pacificvido_staging',
  },
];
const STAGING_URL =
  'postgresql://worker:stage-secret@postgres-staging.railway.internal:5432/pacificvido_staging';
const LOCAL_TEST = 'postgresql://user:password@127.0.0.1:55432/pacificvido_queue_test';

function stagingEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    WORKER_DATABASE_MODE: 'remote-staging',
    WORKER_PROCESSING_QUEUE: 'on',
    WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
    WORKER_PIPELINE: 'on',
    WORKER_PIPELINE_CONFIRM: 'pacificvido-pipeline',
    WORKER_STAGING_CONFIRM: STAGING_CONFIRM_VALUE,
    WORKER_STAGING_ISOLATION_CONFIRM: STAGING_ISOLATION_CONFIRM_VALUE,
    WORKER_STAGING_DATABASE_HOST: 'postgres-staging.railway.internal',
    WORKER_STAGING_DATABASE_PORT: '5432',
    WORKER_STAGING_DATABASE_NAME: 'pacificvido_staging',
    WORKER_DATABASE_URL: STAGING_URL,
    WORKER_PRODUCTION_PROCESSING: 'off',
    R2_ACCOUNT_ID: ACCOUNT,
    R2_ACCESS_KEY_ID: 'A'.repeat(16),
    R2_SECRET_ACCESS_KEY: 'B'.repeat(32),
    R2_BUCKET: DEV_VIDEO_BUCKET,
    R2_ENDPOINT: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
    ...overrides,
  };
}

describe('remote staging database guard', () => {
  it('leaves the local database guard unchanged', async () => {
    expect(AGREED_STAGING_DATABASE_TARGETS).toEqual([]);
    expect(() => assertLocalTestDatabase(STAGING_URL, {})).toThrow(/host must be local/);
    expect(() =>
      assertLocalTestDatabase(
        'postgresql://user:password@127.0.0.1:5432/pacificvido_test',
        {},
      ),
    ).not.toThrow();
    const source = await readFile(
      fileURLToPath(new URL('../../../database/local-database-guard.ts', import.meta.url)),
      'utf8',
    );
    expect(source).not.toContain('remote-staging');
    expect(source).not.toContain('railway');
  });

  it('refuses a remote URL in local mode even when the name contains test', () => {
    expect(() =>
      resolveQueueStartup({
        WORKER_DATABASE_MODE: 'local',
        WORKER_PROCESSING_QUEUE: 'on',
        WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
        WORKER_DATABASE_URL:
          'postgresql://user:stage-secret@postgres.railway.internal:5432/pacificvido_test',
      }),
    ).toThrow(/host must be local/);
    let refused = '';
    try {
      resolveQueueStartup(
        stagingEnv({
          WORKER_DATABASE_MODE: 'local',
          WORKER_DATABASE_URL: STAGING_URL,
        }),
      );
    } catch (error: unknown) {
      refused = error instanceof Error ? error.message : '';
    }
    expect(refused).toMatch(/host must be local/);
    expect(refused).not.toContain('stage-secret');
  });

  it('allows only an explicitly agreed staging target', () => {
    expect(resolveQueueStartup(stagingEnv(), AGREED)).toEqual({
      mode: 'staging',
      url: STAGING_URL,
    });
    expect(resolvePipelineStartup(stagingEnv())).toEqual({
      mode: 'on',
      target: 'remote-staging',
      r2: {
        R2_ACCOUNT_ID: ACCOUNT,
        R2_ACCESS_KEY_ID: 'A'.repeat(16),
        R2_SECRET_ACCESS_KEY: 'B'.repeat(32),
        R2_BUCKET: DEV_VIDEO_BUCKET,
        R2_ENDPOINT: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      },
    });
    expect(() => resolveQueueStartup(stagingEnv())).toThrow(/agreed staging target/);
    expect(() =>
      resolveQueueStartup(
        stagingEnv({
          WORKER_DATABASE_URL:
            'postgresql://user:stage-secret@other.railway.internal:5432/pacificvido_test',
          WORKER_STAGING_DATABASE_HOST: 'other.railway.internal',
          WORKER_STAGING_DATABASE_NAME: 'pacificvido_test',
        }),
        AGREED,
      ),
    ).toThrow(/agreed staging target/);
    expect(() =>
      resolveQueueStartup(
        stagingEnv({
          WORKER_STAGING_DATABASE_HOST: 'other.railway.internal',
        }),
        AGREED,
      ),
    ).toThrow(/does not match/);
  });

  it('refuses a production target, a public proxy, and the application database', () => {
    expect(() =>
      resolveQueueStartup(
        stagingEnv({
          WORKER_DATABASE_URL:
            'postgresql://user:prod-secret@postgres-production.railway.internal:5432/pacificvido',
          WORKER_STAGING_DATABASE_HOST: 'postgres-production.railway.internal',
          WORKER_STAGING_DATABASE_NAME: 'pacificvido',
        }),
        [
          {
            host: 'postgres-production.railway.internal',
            port: '5432',
            name: 'pacificvido',
          },
        ],
      ),
    ).toThrow(/production/);
    expect(() =>
      resolveQueueStartup(
        stagingEnv({
          WORKER_DATABASE_URL:
            'postgresql://user:prod-secret@postgres-staging.railway.internal:5432/pacificvido_prod',
          WORKER_STAGING_DATABASE_NAME: 'pacificvido_prod',
        }),
        AGREED,
      ),
    ).toThrow(/production/);
    expect(() =>
      resolveQueueStartup(
        stagingEnv({
          WORKER_DATABASE_URL:
            'postgresql://user:stage-secret@monorail.proxy.rlwy.net:5432/pacificvido_staging',
          WORKER_STAGING_DATABASE_HOST: 'monorail.proxy.rlwy.net',
        }),
        [
          {
            host: 'monorail.proxy.rlwy.net',
            port: '5432',
            name: 'pacificvido_staging',
          },
        ],
      ),
    ).toThrow(/private networking/);
    let refused = '';
    try {
      resolveQueueStartup(
        stagingEnv({ DATABASE_URL: STAGING_URL }),
        AGREED,
      );
    } catch (error: unknown) {
      refused = error instanceof Error ? error.message : '';
    }
    expect(refused).toMatch(/DATABASE_URL/);
    expect(refused).not.toContain('stage-secret');
    expect(() =>
      resolveQueueStartup(stagingEnv({ WORKER_DATABASE_MODE: 'production' }), AGREED),
    ).toThrow(/production database mode is not available/);
  });

  it('refuses a bucket that does not match the mode', () => {
    expect(() =>
      resolveQueueStartup(stagingEnv({ R2_BUCKET: PROD_VIDEO_BUCKET }), AGREED),
    ).toThrow(/production processing is not enabled/);
    expect(() =>
      resolveQueueStartup(stagingEnv({ R2_BUCKET: 'other-bucket' }), AGREED),
    ).toThrow(/pacificvido-dev-videos/);
    expect(() =>
      resolveQueueStartup(
        {
          WORKER_PROCESSING_QUEUE: 'on',
          WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
          WORKER_DATABASE_URL: LOCAL_TEST,
          WORKER_PIPELINE: 'on',
          WORKER_PIPELINE_CONFIRM: 'pacificvido-pipeline',
          NODE_ENV: 'test',
          R2_BUCKET: PROD_VIDEO_BUCKET,
          R2_ACCOUNT_ID: ACCOUNT,
          R2_ACCESS_KEY_ID: 'A'.repeat(16),
          R2_SECRET_ACCESS_KEY: 'B'.repeat(32),
          R2_ENDPOINT: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
        },
        AGREED,
      ),
    ).not.toThrow();
    expect(() =>
      resolvePipelineStartup({
        WORKER_PIPELINE: 'on',
        WORKER_PIPELINE_CONFIRM: 'pacificvido-pipeline',
        NODE_ENV: 'test',
        R2_BUCKET: PROD_VIDEO_BUCKET,
        R2_ACCOUNT_ID: ACCOUNT,
        R2_ACCESS_KEY_ID: 'A'.repeat(16),
        R2_SECRET_ACCESS_KEY: 'B'.repeat(32),
        R2_ENDPOINT: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      }),
    ).toThrow(/pacificvido-dev-videos/);
  });

  it('does not open a database when the queue is off', () => {
    expect(
      resolveQueueStartup(
        stagingEnv({
          WORKER_PROCESSING_QUEUE: 'off',
          WORKER_DATABASE_URL:
            'postgresql://user:prod-secret@postgres.railway.internal:5432/pacificvido_prod',
        }),
        AGREED,
      ),
    ).toEqual({ mode: 'off' });
    expect(
      resolveQueueStartup({
        WORKER_DATABASE_MODE: 'production',
        WORKER_DATABASE_URL: 'postgresql://user:prod-secret@postgres.railway.internal:5432/pacificvido',
      }),
    ).toEqual({ mode: 'off' });
  });

  it('refuses to build a staging module until a target is agreed', () => {
    let refused = '';
    try {
      WorkerModule.forPipeline({
        databaseUrl: STAGING_URL,
        env: stagingEnv(),
        r2: {
          R2_ACCOUNT_ID: ACCOUNT,
          R2_ACCESS_KEY_ID: 'A'.repeat(16),
          R2_SECRET_ACCESS_KEY: 'B'.repeat(32),
          R2_BUCKET: DEV_VIDEO_BUCKET,
          R2_ENDPOINT: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
        },
      });
    } catch (error: unknown) {
      refused = error instanceof Error ? error.message : '';
    }
    expect(refused).toMatch(/agreed staging target/);
    expect(refused).not.toContain('stage-secret');
    expect(() =>
      WorkerModule.forQueue({
        databaseUrl: STAGING_URL,
        env: stagingEnv(),
        processor: null,
      }),
    ).toThrow(/processing pipeline is required/);
  });
});
