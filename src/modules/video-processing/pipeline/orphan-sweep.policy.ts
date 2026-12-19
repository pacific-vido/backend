import type { HeadObjectResult } from '../../storage/storage.types.js';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../../storage/storage-key.factory.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { remoteStagingConfirmed } from '../queue/staging-database.js';
import {
  DEFAULT_ORPHAN_GRACE_SECONDS,
  ORPHAN_MAX_ATTEMPTS,
  ORPHAN_SWEEP_CONFIRM_VALUE,
} from '../worker.constants.js';

export type OrphanJobStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED';

export interface OrphanJobRow {
  id: string;
  videoId: string;
  attempts: number;
  fence: number;
  status: OrphanJobStatus;
  leaseActive: boolean;
  finishedAt: Date | null;
  updatedAt: Date;
}

export type OrphanKeepReason =
  | 'active-attempt'
  | 'lease-not-proof'
  | 'uncertain-commit'
  | 'grace'
  | 'registered'
  | 'metadata-mismatch'
  | 'absent'
  | 'original'
  | 'unknown-origin'
  | 'fence-invariant'
  | 'not-lost'
  | 'r2-error'
  | 'destructive-off';

export interface OrphanCandidateKey {
  key: string;
  attempt: number;
  fence: number;
  mimeType: string;
}

/**
 * Claim increments attempts and fence together from zero, and nothing else
 * writes either column. Attempt N was therefore uploaded with fence N.
 * A row that breaks the pair is left untouched.
 */
export function fenceMatchesAttempts(attempts: number, fence: number): boolean {
  return Number.isInteger(attempts) && attempts === fence && attempts >= 0 && attempts <= ORPHAN_MAX_ATTEMPTS;
}

export function resolveOrphanSweep(env: NodeJS.ProcessEnv): { enabled: false } | { enabled: true; graceSeconds: number } {
  const flag = env.WORKER_ORPHAN_SWEEP;
  if (flag === undefined || flag === '' || flag === 'off') {
    return { enabled: false };
  }
  if (flag !== 'on') {
    throw new Error('WORKER_ORPHAN_SWEEP must be on or off');
  }
  if (env.WORKER_ORPHAN_SWEEP_CONFIRM !== ORPHAN_SWEEP_CONFIRM_VALUE) {
    throw new Error('Refusing orphan sweep: confirmation flag is missing');
  }
  if (env.R2_BUCKET === PROD_VIDEO_BUCKET) {
    throw new Error('Refusing orphan sweep: bucket must be pacificvido-dev-videos');
  }
  if (env.WORKER_DATABASE_MODE === 'production' || env.WORKER_PRODUCTION_PROCESSING === 'on') {
    throw new Error('Refusing orphan sweep: production deletion is not released');
  }
  if (env.NODE_ENV === 'production' && !remoteStagingConfirmed(env)) {
    throw new Error('Refusing orphan sweep: production processing is not enabled');
  }
  if (env.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error('Refusing orphan sweep: bucket must be pacificvido-dev-videos');
  }
  if (env.WORKER_PIPELINE !== 'on') {
    throw new Error('Refusing orphan sweep: development pipeline is off');
  }
  const grace = readGrace(env.WORKER_ORPHAN_GRACE_SECONDS);
  return { enabled: true, graceSeconds: grace };
}

/**
 * Keyset cursor. A short page wraps to the start so older attempts are
 * scanned again. A full page that does not move forward also wraps, so the
 * same first rows cannot spin forever.
 */
export function nextOrphanCursor(
  afterId: string | null,
  rows: readonly { id: string }[],
  limit: number,
): string | null {
  if (rows.length < limit || rows.length === 0) {
    return null;
  }
  let last = '';
  let lastOriginal = '';
  for (const row of rows) {
    const id = row.id.toLowerCase();
    if (id > last) {
      last = id;
      lastOriginal = row.id;
    }
  }
  if (last.length === 0 || last === afterId?.toLowerCase()) {
    return null;
  }
  return lastOriginal;
}

export function lostAttemptNumbers(
  job: OrphanJobRow,
  now: Date,
  graceMs: number,
): { ok: true; attempts: number[] } | { ok: false; reason: OrphanKeepReason } {
  if (!fenceMatchesAttempts(job.attempts, job.fence)) {
    return { ok: false, reason: 'fence-invariant' };
  }
  if (job.status === 'RUNNING') {
    return { ok: false, reason: job.leaseActive ? 'active-attempt' : 'lease-not-proof' };
  }
  if (job.leaseActive) {
    return { ok: false, reason: 'uncertain-commit' };
  }
  if (job.attempts < 1) {
    return { ok: false, reason: 'not-lost' };
  }
  const lostAt = terminalTimestamp(job);
  if (lostAt === null) {
    return { ok: false, reason: 'uncertain-commit' };
  }
  if (now.getTime() - lostAt.getTime() < graceMs) {
    return { ok: false, reason: 'grace' };
  }
  const attempts: number[] = [];
  for (let attempt = 1; attempt <= job.attempts; attempt += 1) {
    attempts.push(attempt);
  }
  return { ok: true, attempts };
}

export function candidateKeys(videoId: string, jobId: string, attempt: number): OrphanCandidateKey[] {
  const fence = attempt;
  return [
    {
      key: renditionStorageKey(videoId, jobId, attempt),
      attempt,
      fence,
      mimeType: 'video/mp4',
    },
    {
      key: thumbnailStorageKey(videoId, jobId, attempt),
      attempt,
      fence,
      mimeType: 'image/webp',
    },
    {
      key: posterStorageKey(videoId, jobId, attempt),
      attempt,
      fence,
      mimeType: 'image/webp',
    },
  ];
}

export function orphanObjectDecision(input: {
  candidate: OrphanCandidateKey;
  job: OrphanJobRow;
  registered: boolean;
  head: HeadObjectResult | null;
  headFailed: boolean;
  destructive: boolean;
}): OrphanKeepReason | 'delete' {
  if (input.candidate.key.includes('/original/')) {
    return 'original';
  }
  const expected = candidateKeys(input.job.videoId, input.job.id, input.candidate.attempt).find(
    (item) => item.key === input.candidate.key,
  );
  if (expected === undefined || expected.fence !== input.candidate.fence) {
    return 'unknown-origin';
  }
  if (input.registered) {
    return 'registered';
  }
  if (input.headFailed || input.head === null) {
    return 'r2-error';
  }
  if (!input.head.exists) {
    return 'absent';
  }
  const identity = input.head.derivative;
  if (identity === null) {
    return 'unknown-origin';
  }
  if (
    identity.jobId.toLowerCase() !== input.job.id.toLowerCase() ||
    identity.attempt !== input.candidate.attempt ||
    identity.fence !== input.candidate.fence
  ) {
    return 'metadata-mismatch';
  }
  if (!mimeMatches(input.head.mimeType, input.candidate.mimeType)) {
    return 'metadata-mismatch';
  }
  if (!input.destructive) {
    return 'destructive-off';
  }
  return 'delete';
}

function terminalTimestamp(job: OrphanJobRow): Date | null {
  if (job.status === 'PENDING') {
    return job.updatedAt;
  }
  if (job.status === 'FAILED' || job.status === 'CANCELLED' || job.status === 'SUCCEEDED') {
    return job.finishedAt;
  }
  return null;
}

function mimeMatches(actual: string | null, expected: string): boolean {
  if (actual === null) {
    return false;
  }
  const base = actual.split(';', 1)[0]?.trim().toLowerCase();
  return base === expected;
}

function readGrace(value: string | undefined): number {
  if (value === undefined || value === '') {
    return DEFAULT_ORPHAN_GRACE_SECONDS;
  }
  if (!/^\d+$/.test(value)) {
    throw new Error('WORKER_ORPHAN_GRACE_SECONDS must be an integer from 60 to 86400');
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 60 || parsed > 86_400) {
    throw new Error('WORKER_ORPHAN_GRACE_SECONDS must be an integer from 60 to 86400');
  }
  return parsed;
}
