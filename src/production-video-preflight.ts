import { spawn } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { S3StorageClient, createS3Client } from './modules/storage/storage.client.js';
import { storageRuntimeOptions } from './modules/storage/storage.config.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from './modules/storage/storage.constants.js';
import { StorageService } from './modules/storage/storage.service.js';
import type { R2Environment } from './config/env.validation.js';
import {
  assessProductionPreflight,
  redactOperationalText,
  type PreflightFacts,
  type PreflightPostgresFacts,
} from './modules/video-processing/pipeline/production-preflight.js';
import {
  productionProcessingReleased,
  productionProcessingRequested,
  evaluateProductionProcessing,
  productionScopeFact,
  productionRailwayMatches,
  productionStorageReady,
  productionTargetClass,
} from './modules/video-processing/pipeline/production-processing.config.js';
import { canarySqlFlags, readCanaryScope } from './modules/video-processing/queue/processing-canary.js';
import type { Prisma } from './generated/prisma/client.js';
import { QueueDatabase } from './modules/video-processing/queue/queue-database.js';
import {
  DEFAULT_HEARTBEAT_SECONDS,
  DEFAULT_LEASE_SECONDS,
  WORKER_CONCURRENCY,
  MAX_INPUT_BYTES,
} from './modules/video-processing/worker.constants.js';
import { resolveVideoUploads } from './modules/videos/upload-access.js';

const EXPECTED_MIGRATIONS = [
  '20261113170000_baseline',
  '20261120180000_pacificvido_mvp_schema',
  '20261210191000_video_upload_and_processing_foundation',
] as const;

const EXPECTED_TRIGGERS = [
  'video_upload_sessions_owner_trg',
  'video_processing_jobs_original_trg',
  'videos_processing_files_trg',
] as const;

const EXPECTED_CONSTRAINTS = [
  'video_upload_sessions_pkey',
  'video_processing_jobs_pkey',
  'video_upload_sessions_declared_byte_size_chk',
  'video_upload_sessions_bucket_chk',
  'video_processing_jobs_attempts_chk',
  'video_processing_jobs_fence_chk',
  'video_processing_jobs_lease_chk',
] as const;

/**
 * Read-only production check. It does not migrate, write, or delete.
 * Run it only after the declared private database target is filled in.
 * The connection string is never printed.
 */
async function main(): Promise<number> {
  const env = process.env;
  const facts = baseFacts(env);
  if (facts.target === 'match' && facts.railway === 'match') {
    const url = env.WORKER_DATABASE_URL;
    if (typeof url === 'string' && url.length > 0) {
      const database = new QueueDatabase(url);
      try {
        facts.postgres = await readProductionPreflightPostgres(database, env);
      } catch {
        facts.postgres = disconnected();
      } finally {
        await database.$disconnect().catch(() => undefined);
      }
    }
  }
  if (productionStorageReady(env)) {
    facts.r2Head = (await headProductionBucket(env)) ? 'ok' : 'denied';
  }
  facts.ffmpeg = await probeBinary(env.FFMPEG_PATH);
  facts.ffprobe = await probeBinary(env.FFPROBE_PATH);
  facts.diskBytes = await freeBytes(env.VIDEO_TEMP_DIR);
  const report = assessProductionPreflight(facts);
  for (const line of report.lines) {
    console.log(redactOperationalText(line));
  }
  return report.exitCode;
}

function baseFacts(env: NodeJS.ProcessEnv): PreflightFacts {
  const uploads = resolveVideoUploads(env);
  return {
    target: productionTargetClass(env),
    railway: productionRailwayMatches(env) ? 'match' : 'mismatch',
    bucket: bucketFact(env.R2_BUCKET),
    r2Complete: productionStorageReady(env),
    r2Head: 'skipped',
    release: productionProcessingReleased(env) ? 'open' : 'closed',
    queue: flagFact(env.WORKER_PROCESSING_QUEUE),
    pipeline: flagFact(env.WORKER_PIPELINE),
    orphan: flagFact(env.WORKER_ORPHAN_SWEEP),
    scope: scopeFact(env),
    authorized: evaluateProductionProcessing(env).authorized,
    processingRequested: productionProcessingRequested(env),
    uploads: uploads.mode,
    ffmpeg: false,
    ffprobe: false,
    diskBytes: null,
    leaseSeconds: integerOr(env.WORKER_LEASE_SECONDS, DEFAULT_LEASE_SECONDS),
    heartbeatSeconds: integerOr(env.WORKER_HEARTBEAT_SECONDS, DEFAULT_HEARTBEAT_SECONDS),
    concurrency: integerOr(env.WORKER_CONCURRENCY, WORKER_CONCURRENCY),
    postgres: null,
  };
}

function flagFact(value: string | undefined): 'on' | 'off' | 'invalid' {
  if (value === undefined || value === '' || value === 'off') return 'off';
  return value === 'on' ? 'on' : 'invalid';
}

function scopeFact(env: NodeJS.ProcessEnv): PreflightFacts['scope'] {
  if ((env.WORKER_PROCESSING_SCOPE ?? '') === '' &&
      (env.WORKER_GENERAL_PROCESSING_CONFIRM ?? '') === '' &&
      [env.WORKER_CANARY_USER_ID, env.WORKER_CANARY_VIDEO_ID, env.WORKER_CANARY_JOB_ID]
        .every((value) => value === undefined || value === '')) return 'unset';
  return productionScopeFact(env);
}

function bucketFact(value: string | undefined): PreflightFacts['bucket'] {
  if (value === undefined || value === '') {
    return 'missing';
  }
  if (value === PROD_VIDEO_BUCKET) {
    return 'prod';
  }
  if (value === DEV_VIDEO_BUCKET) {
    return 'dev';
  }
  return 'other';
}

type PreflightQuery = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Opens one PostgreSQL transaction, marks it READ ONLY, then runs the
 * preflight reads. PostgreSQL rejects INSERT, UPDATE, DELETE, and DDL
 * inside that transaction. The callback must not use the outer client.
 */
export async function withProductionPreflightReadOnly<T>(
  db: QueueDatabase,
  run: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return run(tx);
    },
    { timeout: 15_000 },
  );
}

export async function readProductionPreflightPostgres(
  db: QueueDatabase,
  env: NodeJS.ProcessEnv,
): Promise<PreflightPostgresFacts> {
  return withProductionPreflightReadOnly(db, (tx) => readPostgres(tx, env));
}

async function readPostgres(
  db: PreflightQuery,
  env: NodeJS.ProcessEnv,
): Promise<PreflightPostgresFacts> {
  await db.$queryRaw`SELECT 1`;
  const migrations = await db.$queryRaw<Array<{
    migration_name: string;
    applied: boolean;
    failed: boolean;
  }>>`
    SELECT migration_name,
           (finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied,
           (finished_at IS NULL OR rolled_back_at IS NOT NULL) AS failed
    FROM _prisma_migrations
  `;
  const applied = new Set(
    migrations.filter((row) => flag(row.applied)).map((row) => row.migration_name),
  );
  const migrationsOk = EXPECTED_MIGRATIONS.every((name) => applied.has(name));
  const failedMigrations = migrations.filter((row) => flag(row.failed)).length;
  const tables = await db.$queryRaw<Array<{ upload: boolean; jobs: boolean }>>`
    SELECT
      to_regclass('public.video_upload_sessions') IS NOT NULL AS upload,
      to_regclass('public.video_processing_jobs') IS NOT NULL AS jobs
  `;
  const triggers = await db.$queryRaw<Array<{ tgname: string }>>`
    SELECT tgname
    FROM pg_trigger
    WHERE NOT tgisinternal
      AND tgname IN (
        'video_upload_sessions_owner_trg',
        'video_processing_jobs_original_trg',
        'videos_processing_files_trg'
      )
  `;
  const constraints = await db.$queryRaw<Array<{ conname: string }>>`
    SELECT conname
    FROM pg_constraint
    WHERE conname IN (
      'video_upload_sessions_pkey',
      'video_processing_jobs_pkey',
      'video_upload_sessions_declared_byte_size_chk',
      'video_upload_sessions_bucket_chk',
      'video_processing_jobs_attempts_chk',
      'video_processing_jobs_fence_chk',
      'video_processing_jobs_lease_chk'
    )
  `;
  const indexes = await db.$queryRaw<Array<{ indexname: string }>>`
    SELECT indexname
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'video_processing_jobs_one_active_video_key'
  `;
  const videos = await db.$queryRaw<Array<{ status: string; count: number | bigint }>>`
    SELECT processing_status::text AS status, COUNT(*)::int AS count
    FROM videos
    GROUP BY processing_status
  `;
  const jobs = await db.$queryRaw<Array<{ status: string; count: number | bigint }>>`
    SELECT status::text AS status, COUNT(*)::int AS count
    FROM video_processing_jobs
    GROUP BY status
  `;
  const active = await db.$queryRaw<Array<{ count: number | bigint }>>`
    SELECT COUNT(*)::int AS count
    FROM video_upload_sessions
    WHERE status IN ('INITIALIZING', 'OPEN', 'COMPLETING', 'ABORTING')
  `;
  // Count the same scheduler eligibility plus the metadata conditions required
  // by the pipeline. Due/future counts are disjoint; invalid pending work stops rollout.
  const pending = await db.$queryRaw<Array<{ due: number; future: number; unexpected: number }>>`
    WITH pending AS (
      SELECT job.run_after,
        (job.attempts < job.max_attempts AND NOT job.permanent
          AND video.processing_status = 'PROCESSING'::video_processing_status
          AND video.deleted_at IS NULL AND video.moderation_status <> 'PLAYBACK_BLOCKED'::video_moderation_status
          AND owner.disabled_at IS NULL AND source.id IS NOT NULL
          AND source.video_id = job.video_id AND source.kind = 'ORIGINAL'::video_file_kind
          AND source.bucket = ${PROD_VIDEO_BUCKET} AND source.byte_size > 0
          AND source.byte_size <= ${MAX_INPUT_BYTES} AND source.storage_key <> ''
          AND strpos(source.storage_key, '..') = 0 AND strpos(source.storage_key, '://') = 0) AS eligible
      FROM video_processing_jobs AS job
      JOIN videos AS video ON video.id = job.video_id
      JOIN users AS owner ON owner.id = video.owner_id
      LEFT JOIN video_files AS source ON source.id = job.source_file_id
      WHERE job.status = 'PENDING'::video_processing_job_status
    )
    SELECT COUNT(*) FILTER (WHERE eligible IS TRUE AND run_after <= statement_timestamp())::int AS due,
           COUNT(*) FILTER (WHERE eligible IS TRUE AND run_after > statement_timestamp())::int AS future,
           COUNT(*) FILTER (WHERE eligible IS NOT TRUE)::int AS unexpected
    FROM pending
  `;
  const pendingOutside = await pendingOutsideCanary(db, env);
  const uploadsOutside = await uploadsOutsideCanary(db, env);
  const triggerNames = new Set(triggers.map((row) => row.tgname));
  const constraintNames = new Set(constraints.map((row) => row.conname));
  return {
    connected: true,
    migrationsOk,
    failedMigrations,
    uploadSessionsTable: flag(tables[0]?.upload),
    processingJobsTable: flag(tables[0]?.jobs),
    triggersOk: EXPECTED_TRIGGERS.every((name) => triggerNames.has(name)),
    constraintsOk:
      EXPECTED_CONSTRAINTS.every((name) => constraintNames.has(name)) &&
      indexes.length === 1,
    videosByStatus: countMap(videos),
    jobsByStatus: countMap(jobs),
    activeUploadSessions: numberValue(active[0]?.count),
    runningJobs: numberValue(jobs.find((row) => row.status === 'RUNNING')?.count),
    pendingJobs: numberValue(jobs.find((row) => row.status === 'PENDING')?.count),
    pendingOutsideCanary: pendingOutside,
    pendingDue: numberValue(pending[0]?.due),
    pendingFuture: numberValue(pending[0]?.future),
    pendingUnexpected: numberValue(pending[0]?.unexpected),
    activeUploadsOutsideCanary: uploadsOutside,
  };
}

async function pendingOutsideCanary(
  db: PreflightQuery,
  env: NodeJS.ProcessEnv,
): Promise<number | null> {
  if (scopeFact(env) !== 'canary') return null;
  const flags = canarySqlFlags(readCanaryScope(env));
  const rows = await db.$queryRaw<Array<{ count: number | bigint }>>`
    SELECT COUNT(*)::int AS count
    FROM video_processing_jobs AS job
    JOIN videos AS video ON video.id = job.video_id
    WHERE job.status = 'PENDING'::video_processing_job_status
      AND NOT (
        video.owner_id = CAST(${flags.userId} AS uuid)
        AND (CAST(${flags.hasVideo} AS integer) = 0 OR job.video_id = CAST(${flags.videoId} AS uuid))
        AND (CAST(${flags.hasJob} AS integer) = 0 OR job.id = CAST(${flags.jobId} AS uuid))
      )
  `;
  return numberValue(rows[0]?.count);
}

async function uploadsOutsideCanary(
  db: PreflightQuery,
  env: NodeJS.ProcessEnv,
): Promise<number | null> {
  const uploads = resolveVideoUploads(env);
  const userId = uploads.mode === 'canary' ? uploads.userId :
    scopeFact(env) === 'canary' ? (env.VIDEO_UPLOAD_CANARY_USER_ID ?? readCanaryScope(env).userId) : undefined;
  if (typeof userId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
    return null;
  }
  const rows = await db.$queryRaw<Array<{ count: number | bigint }>>`
    SELECT COUNT(*)::int AS count
    FROM video_upload_sessions AS session
    INNER JOIN videos AS video ON video.id = session.video_id
    WHERE session.status IN ('INITIALIZING', 'OPEN', 'COMPLETING', 'ABORTING')
      AND video.owner_id <> CAST(${userId} AS uuid)
  `;
  return numberValue(rows[0]?.count);
}

async function headProductionBucket(env: NodeJS.ProcessEnv): Promise<boolean> {
  const account = env.R2_ACCOUNT_ID;
  const key = env.R2_ACCESS_KEY_ID;
  const secret = env.R2_SECRET_ACCESS_KEY;
  const endpoint = env.R2_ENDPOINT;
  if (
    typeof account !== 'string' ||
    typeof key !== 'string' ||
    typeof secret !== 'string' ||
    typeof endpoint !== 'string'
  ) {
    return false;
  }
  const r2: R2Environment = {
    R2_ACCOUNT_ID: account,
    R2_ACCESS_KEY_ID: key,
    R2_SECRET_ACCESS_KEY: secret,
    R2_BUCKET: PROD_VIDEO_BUCKET,
    R2_ENDPOINT: endpoint,
  };
  const client = createS3Client(r2);
  try {
    const storage = new StorageService(
      new S3StorageClient(client),
      storageRuntimeOptions(PROD_VIDEO_BUCKET),
    );
    return await storage.pingBucket(3_000);
  } catch {
    return false;
  } finally {
    client.destroy();
  }
}

function disconnected(): PreflightPostgresFacts {
  return {
    connected: false,
    migrationsOk: false,
    failedMigrations: 0,
    uploadSessionsTable: false,
    processingJobsTable: false,
    triggersOk: false,
    constraintsOk: false,
    videosByStatus: {},
    jobsByStatus: {},
    activeUploadSessions: 0,
    runningJobs: 0,
    pendingJobs: 0,
    pendingOutsideCanary: null,
    pendingDue: 0,
    pendingFuture: 0,
    pendingUnexpected: 0,
    activeUploadsOutsideCanary: null,
  };
}

function countMap(rows: ReadonlyArray<{ status: string; count: number | bigint }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    if (/^[A-Z_]+$/.test(row.status)) {
      counts[row.status] = numberValue(row.count);
    }
  }
  return counts;
}

function numberValue(value: number | bigint | string | undefined): number {
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return Number(value);
  }
  return 0;
}

function flag(value: unknown): boolean {
  return value === true || value === 't' || value === 'true';
}

function integerOr(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  return /^\d+$/.test(value) ? Number(value) : -1;
}

function probeBinary(file: string | undefined): Promise<boolean> {
  if (typeof file !== 'string' || file.length === 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const child = spawn(file, ['-hide_banner', '-version'], { stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 5_000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

async function freeBytes(directory: string | undefined): Promise<number | null> {
  if (typeof directory !== 'string' || directory.length === 0) {
    return null;
  }
  try {
    const stats = await statfs(directory);
    const bytes = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

const entry = process.argv[1];
if (entry !== undefined && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url))) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'preflight failed';
      console.error(redactOperationalText(message));
      process.exitCode = 1;
    });
}
