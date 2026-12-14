import {
  DEFAULT_MAX_ATTEMPTS,
  MAX_JOB_ATTEMPTS,
  TERMINAL_JOB_STATUSES,
  VIDEO_PROCESSING_STATUSES,
  isErrorCode,
} from './limits.js';

export type ProcessingJobStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED';

export type VideoProcessingStatus = (typeof VIDEO_PROCESSING_STATUSES)[number];

export type ProcessingFailureKind = 'TEMPORARY' | 'PERMANENT';

const JOB_TRANSITIONS: Record<
  ProcessingJobStatus,
  readonly ProcessingJobStatus[]
> = {
  PENDING: ['RUNNING', 'CANCELLED'],
  RUNNING: ['SUCCEEDED', 'PENDING', 'FAILED', 'CANCELLED'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
};

const VIDEO_TRANSITIONS: Record<
  VideoProcessingStatus,
  readonly VideoProcessingStatus[]
> = {
  UPLOADING: ['PROCESSING', 'FAILED'],
  PROCESSING: ['READY', 'FAILED'],
  READY: [],
  FAILED: ['PROCESSING'],
};

export type ProcessingJobDraft = {
  status: ProcessingJobStatus;
  attempts: number;
  maxAttempts: number;
  fence: number;
  permanent: boolean;
  leaseUntil: Date | null;
  lockedBy: string | null;
  lastErrorCode: string | null;
  createdAt: Date;
  finishedAt: Date | null;
};

export function canTransitionJob(
  from: ProcessingJobStatus,
  to: ProcessingJobStatus,
): boolean {
  return JOB_TRANSITIONS[from].includes(to);
}

export function canTransitionVideo(
  from: VideoProcessingStatus,
  to: VideoProcessingStatus,
): boolean {
  return VIDEO_TRANSITIONS[from].includes(to);
}

export function defaultMaxAttempts(): number {
  return DEFAULT_MAX_ATTEMPTS;
}

export function processingJobViolations(row: ProcessingJobDraft): string[] {
  const violations: string[] = [];
  if (!Number.isInteger(row.attempts) || row.attempts < 0) {
    violations.push('ATTEMPTS');
  }
  if (
    !Number.isInteger(row.maxAttempts) ||
    row.maxAttempts < 1 ||
    row.maxAttempts > MAX_JOB_ATTEMPTS
  ) {
    violations.push('MAX_ATTEMPTS');
  }
  if (
    Number.isInteger(row.attempts) &&
    Number.isInteger(row.maxAttempts) &&
    row.attempts > row.maxAttempts
  ) {
    violations.push('ATTEMPTS');
  }
  if (!Number.isInteger(row.fence) || row.fence < 0) {
    violations.push('FENCE');
  }
  if (row.permanent && row.status !== 'FAILED') {
    violations.push('PERMANENT');
  }
  const running = row.status === 'RUNNING';
  const leaseSet = row.leaseUntil !== null || row.lockedBy !== null;
  if (running) {
    if (
      row.leaseUntil === null ||
      row.lockedBy === null ||
      row.lockedBy.length < 1 ||
      row.lockedBy.length > 128 ||
      !(row.leaseUntil > row.createdAt)
    ) {
      violations.push('LEASE');
    }
  } else if (leaseSet) {
    violations.push('LEASE');
  }
  const terminal = (TERMINAL_JOB_STATUSES as readonly string[]).includes(
    row.status,
  );
  if (terminal) {
    if (row.finishedAt === null || row.finishedAt < row.createdAt) {
      violations.push('FINISHED_AT');
    }
  } else if (row.finishedAt !== null) {
    violations.push('FINISHED_AT');
  }
  if (row.lastErrorCode !== null && !isErrorCode(row.lastErrorCode)) {
    violations.push('ERROR_CODE');
  }
  return violations;
}

export function claimProcessingJob(input: {
  status: ProcessingJobStatus;
  attempts: number;
  maxAttempts: number;
  fence: number;
  permanent: boolean;
  runAfter: Date;
  now: Date;
}):
  | { ok: true; attempts: number; fence: number }
  | { ok: false; reason: 'NOT_PENDING' | 'PERMANENT' | 'NOT_DUE' | 'ATTEMPTS_EXHAUSTED' } {
  if (input.status !== 'PENDING') {
    return { ok: false, reason: 'NOT_PENDING' };
  }
  if (input.permanent) {
    return { ok: false, reason: 'PERMANENT' };
  }
  if (input.runAfter > input.now) {
    return { ok: false, reason: 'NOT_DUE' };
  }
  if (input.attempts >= input.maxAttempts) {
    return { ok: false, reason: 'ATTEMPTS_EXHAUSTED' };
  }
  return { ok: true, attempts: input.attempts + 1, fence: input.fence + 1 };
}

export function heartbeatJobLease(input: {
  fence: number;
  requestFence: number;
  attempts: number;
}): { extended: boolean; attempts: number } {
  if (input.fence !== input.requestFence) {
    return { extended: false, attempts: input.attempts };
  }
  return { extended: true, attempts: input.attempts };
}

export function applyExpiredJobLease(input: {
  attempts: number;
  maxAttempts: number;
  permanent: boolean;
}): { status: 'PENDING' | 'FAILED'; permanent: boolean } {
  if (!input.permanent && input.attempts < input.maxAttempts) {
    return { status: 'PENDING', permanent: false };
  }
  return { status: 'FAILED', permanent: input.permanent };
}

export function applyProcessingFailure(input: {
  kind: ProcessingFailureKind;
  attempts: number;
  maxAttempts: number;
}): { status: 'PENDING' | 'FAILED'; permanent: boolean; attempts: number } {
  const attempts = Math.min(input.maxAttempts, input.attempts + 1);
  if (input.kind === 'PERMANENT') {
    return { status: 'FAILED', permanent: true, attempts };
  }
  if (attempts < input.maxAttempts) {
    return { status: 'PENDING', permanent: false, attempts };
  }
  return { status: 'FAILED', permanent: false, attempts };
}

export function canPublishReady(input: {
  jobStatus: ProcessingJobStatus;
  jobFence: number;
  workerFence: number;
  videoDeleted: boolean;
  hasRendition: boolean;
  hasThumbnail: boolean;
  hasPoster: boolean;
}): boolean {
  return (
    input.jobStatus === 'RUNNING' &&
    input.jobFence === input.workerFence &&
    !input.videoDeleted &&
    input.hasRendition &&
    input.hasThumbnail &&
    input.hasPoster
  );
}
