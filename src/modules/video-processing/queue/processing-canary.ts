import type { PrismaClient } from '../../../generated/prisma/client.js';

export const PROCESSING_SCOPE = Symbol('PROCESSING_SCOPE');
export const GENERAL_PROCESSING_CONFIRM = 'pacificvido-general-processing';

export const PROCESSING_SCOPE_ALL = 'all';
export const PROCESSING_SCOPE_CANARY = 'canary';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Not a valid RFC UUID. Used only so an absent filter still casts. */
export const ABSENT_CANARY_ID = '00000000-0000-0000-0000-000000000000';

export interface ProcessingCanaryScope {
  readonly mode: 'canary';
  userId: string;
  videoId: string | null;
  jobId: string | null;
}

export type ProductionProcessingScope = ProcessingCanaryScope | { readonly mode: 'all' };
export type ProcessingScope = ProductionProcessingScope | { readonly mode: 'isolated' };

/** Only for the already guarded local/remote-staging paths. Never a production fallback. */
export const ISOLATED_PROCESSING_SCOPE = Object.freeze({ mode: 'isolated' } as const);

export function readProductionScope(env: NodeJS.ProcessEnv): ProductionProcessingScope {
  if (env.WORKER_PROCESSING_SCOPE === PROCESSING_SCOPE_ALL) {
    if (env.WORKER_GENERAL_PROCESSING_CONFIRM !== GENERAL_PROCESSING_CONFIRM) {
      throw new Error('Refusing production processing: general processing confirmation is missing');
    }
    if ([env.WORKER_CANARY_USER_ID, env.WORKER_CANARY_VIDEO_ID, env.WORKER_CANARY_JOB_ID]
      .some((value) => value !== undefined && value !== '')) {
      throw new Error('Refusing production processing: general and canary scopes cannot be mixed');
    }
    return Object.freeze({ mode: 'all' });
  }
  return readCanaryScope(env);
}

export function validProcessingScope(scope: ProcessingScope | null | undefined, production = false): boolean {
  if (scope?.mode === 'all') return true;
  if (scope?.mode === 'isolated') return !production;
  return scope?.mode === 'canary' &&
    readUuid(scope.userId) !== undefined &&
    (scope.videoId !== null || scope.jobId !== null) &&
    (scope.videoId === null || readUuid(scope.videoId) !== undefined) &&
    (scope.jobId === null || readUuid(scope.jobId) !== undefined);
}

export function assertProcessingScope(scope: ProcessingScope, production = false): void {
  if (!validProcessingScope(scope, production)) {
    throw new Error('Refusing processing queue: processing scope is invalid');
  }
}

export interface CanarySqlFlags {
  userId: string;
  videoId: string;
  jobId: string;
  hasVideo: number;
  hasJob: number;
}

export function readCanaryScope(env: NodeJS.ProcessEnv): ProcessingCanaryScope {
  if (env.WORKER_PROCESSING_SCOPE !== PROCESSING_SCOPE_CANARY) {
    throw new Error('Refusing production processing: canary scope is empty');
  }
  const userId = readUuid(env.WORKER_CANARY_USER_ID);
  const videoId = readOptionalUuid(env.WORKER_CANARY_VIDEO_ID);
  const jobId = readOptionalUuid(env.WORKER_CANARY_JOB_ID);
  if (userId === undefined || (videoId === undefined && jobId === undefined)) {
    throw new Error('Refusing production processing: canary scope is empty');
  }
  if (env.WORKER_CANARY_VIDEO_ID !== undefined && env.WORKER_CANARY_VIDEO_ID !== '' && videoId === undefined) {
    throw new Error('Refusing production processing: canary scope is empty');
  }
  if (env.WORKER_CANARY_JOB_ID !== undefined && env.WORKER_CANARY_JOB_ID !== '' && jobId === undefined) {
    throw new Error('Refusing production processing: canary scope is empty');
  }
  return Object.freeze({ mode: 'canary', userId, videoId: videoId ?? null, jobId: jobId ?? null });
}

export function canarySqlFlags(scope: ProcessingCanaryScope): CanarySqlFlags {
  return {
    userId: scope.userId,
    videoId: scope.videoId ?? ABSENT_CANARY_ID,
    jobId: scope.jobId ?? ABSENT_CANARY_ID,
    hasVideo: scope.videoId === null ? 0 : 1,
    hasJob: scope.jobId === null ? 0 : 1,
  };
}

function readOptionalUuid(value: string | undefined): string | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  return readUuid(value);
}

function readUuid(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    return undefined;
  }
  return value.toLowerCase();
}

/** Check direct lease/processor/publication entrypoints, not only claim and recovery. */
export async function jobMatchesScope(
  db: Pick<PrismaClient, '$queryRaw'>,
  jobId: string,
  videoId: string,
  scope: ProcessingScope,
): Promise<boolean> {
  assertProcessingScope(scope);
  if (scope.mode !== 'canary') return true;
  const flags = canarySqlFlags(scope);
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT job.id
    FROM video_processing_jobs AS job
    INNER JOIN videos AS video ON video.id = job.video_id
    WHERE job.id = CAST(${jobId} AS uuid)
      AND job.video_id = CAST(${videoId} AS uuid)
      AND video.owner_id = CAST(${flags.userId} AS uuid)
      AND (CAST(${flags.hasVideo} AS integer) = 0 OR job.video_id = CAST(${flags.videoId} AS uuid))
      AND (CAST(${flags.hasJob} AS integer) = 0 OR job.id = CAST(${flags.jobId} AS uuid))
      AND (CAST(${flags.hasVideo} AS integer) = 1 OR CAST(${flags.hasJob} AS integer) = 1)
  `;
  return rows.length === 1;
}
