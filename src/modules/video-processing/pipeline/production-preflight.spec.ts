import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { INFRASTRUCTURE_MIN_FREE_BYTES } from '../worker.constants.js';
import {
  assessProductionPreflight,
  redactOperationalText,
  type PreflightFacts,
} from './production-preflight.js';

function ready(overrides: Partial<PreflightFacts> = {}): PreflightFacts {
  return {
    target: 'match',
    railway: 'match',
    bucket: 'prod',
    r2Complete: true,
    r2Head: 'ok',
    release: 'closed',
    queue: 'off',
    pipeline: 'off',
    orphan: 'off',
    scope: 'unset',
    authorized: false,
    processingRequested: false,
    uploads: 'off',
    ffmpeg: true,
    ffprobe: true,
    diskBytes: INFRASTRUCTURE_MIN_FREE_BYTES,
    leaseSeconds: 60,
    heartbeatSeconds: 20,
    concurrency: 1,
    postgres: {
      connected: true,
      migrationsOk: true,
      failedMigrations: 0,
      uploadSessionsTable: true,
      processingJobsTable: true,
      triggersOk: true,
      constraintsOk: true,
      videosByStatus: { READY: 2 },
      jobsByStatus: {},
      activeUploadSessions: 0,
      runningJobs: 0,
      pendingJobs: 0,
      pendingOutsideCanary: null,
      pendingDue: 0,
      pendingFuture: 0,
      pendingUnexpected: 0,
      activeUploadsOutsideCanary: null,
    },
    ...overrides,
  };
}

describe('production preflight', () => {
  it('accepts a read-only idle target and keeps secrets out of the report', () => {
    const report = assessProductionPreflight(ready());
    expect(report.exitCode).toBe(0);
    expect(report.lines).toContain('preflight=ok');
    expect(report.lines).toContain('release=closed');
    expect(report.lines).toContain('queue=off');
    expect(report.lines).toContain('videos-READY=2');
    const text = report.lines.join('\n');
    expect(text).not.toContain('postgres://');
    expect(text).not.toContain('@');
    expect(text).not.toContain(DEV_VIDEO_BUCKET);
    expect(redactOperationalText(`failed postgresql://worker:prod-secret@postgres.railway.internal:5432/railway`)).not.toContain(
      'prod-secret',
    );
  });

  it('fails closed on a bad target, a development bucket, pending jobs, and a running job', () => {
    expect(assessProductionPreflight(ready({ target: 'public' })).exitCode).toBe(1);
    expect(assessProductionPreflight(ready({ bucket: 'dev', r2Complete: false, r2Head: 'skipped' })).exitCode).toBe(1);
    expect(assessProductionPreflight(ready({
      postgres: {
        ...ready().postgres!,
        pendingJobs: 3,
      },
    })).lines.join('\n')).toContain('pending-jobs');
    expect(assessProductionPreflight(ready({
      postgres: { ...ready().postgres!, runningJobs: 1 },
    })).exitCode).toBe(1);
    expect(assessProductionPreflight(ready({ orphan: 'on' })).exitCode).toBe(1);
    expect(assessProductionPreflight(ready({
      queue: 'on',
      release: 'closed',
      scope: 'unset',
    authorized: false,
    })).exitCode).toBe(1);
    const scoped = assessProductionPreflight(ready({
      scope: 'canary',
      postgres: { ...ready().postgres!, pendingJobs: 1, pendingOutsideCanary: 0 },
    }));
    expect(scoped.exitCode).toBe(0);
    expect(assessProductionPreflight(ready({
      scope: 'canary',
      postgres: { ...ready().postgres!, pendingJobs: 2, pendingOutsideCanary: 1 },
    })).exitCode).toBe(1);
    expect(JSON.stringify(assessProductionPreflight(ready({ bucket: 'prod' })).lines)).not.toContain(
      PROD_VIDEO_BUCKET,
    );
  });

  it('allows expected pending general work but stops for unexpected or running work', () => {
    const normal = ready({
      scope: 'all',
      postgres: { ...ready().postgres!, pendingJobs: 3, pendingDue: 2, pendingFuture: 1 },
    });
    expect(assessProductionPreflight(normal)).toMatchObject({ exitCode: 0 });
    expect(assessProductionPreflight(normal).lines).toContain('jobs-pending-due=2');
    expect(assessProductionPreflight(normal).lines).toContain('jobs-pending-future=1');
    expect(assessProductionPreflight({ ...normal, postgres: { ...normal.postgres!, pendingUnexpected: 1 } }).exitCode).toBe(1);
    expect(assessProductionPreflight({ ...normal, postgres: { ...normal.postgres!, runningJobs: 1 } }).exitCode).toBe(1);
    expect(assessProductionPreflight({ ...normal, postgres: { ...normal.postgres!, activeUploadSessions: 1 } }).exitCode).toBe(1);
    expect(assessProductionPreflight({ ...normal, scope: 'invalid' }).exitCode).toBe(1);
    expect(assessProductionPreflight({ ...normal, processingRequested: true }).exitCode).toBe(1);
    expect(assessProductionPreflight({ ...normal, queue: 'invalid' }).exitCode).toBe(1);
    expect(assessProductionPreflight({ ...normal, queue: 'on', pipeline: 'on', release: 'open' }).exitCode).toBe(1);
    expect(assessProductionPreflight({ ...normal, queue: 'on', pipeline: 'on', release: 'open', authorized: true }).exitCode).toBe(0);
  });

  it('opens PostgreSQL through a read-only transaction helper', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../../production-video-preflight.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain('SET TRANSACTION READ ONLY');
    expect(source).toContain('withProductionPreflightReadOnly');
    expect(source).toContain('readProductionPreflightPostgres');
    expect(source).toMatch(/\$transaction\(/);
    expect(source).not.toMatch(/\$executeRaw`(?!SET TRANSACTION READ ONLY)/);
  });
});
