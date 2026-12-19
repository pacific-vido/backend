export const PROCESSING_CANARY_SCOPE = Symbol('PROCESSING_CANARY_SCOPE');
export const PROCESSING_SCOPE_REQUIRED = Symbol('PROCESSING_SCOPE_REQUIRED');

/** Recognized for a later release. This release has no token that turns it on. */
export const PROCESSING_SCOPE_ALL = 'all';
export const PROCESSING_SCOPE_CANARY = 'canary';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Not a valid RFC UUID. Used only so an absent filter still casts. */
export const ABSENT_CANARY_ID = '00000000-0000-0000-0000-000000000000';

export interface ProcessingCanaryScope {
  userId: string;
  videoId: string | null;
  jobId: string | null;
}

export interface CanarySqlFlags {
  userId: string;
  videoId: string;
  jobId: string;
  hasVideo: number;
  hasJob: number;
}

export function readCanaryScope(env: NodeJS.ProcessEnv): ProcessingCanaryScope {
  if (env.WORKER_PROCESSING_SCOPE === PROCESSING_SCOPE_ALL) {
    throw new Error('Refusing production processing: general processing is not released');
  }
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
  return { userId, videoId: videoId ?? null, jobId: jobId ?? null };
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
