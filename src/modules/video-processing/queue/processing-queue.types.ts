export const PROCESSING_JOB_PROCESSOR = Symbol('PROCESSING_JOB_PROCESSOR');

export interface ClaimedProcessingJob {
  id: string;
  videoId: string;
  sourceFileId: string;
  attempts: number;
  maxAttempts: number;
  fence: number;
  lockedBy: string;
  leaseUntil: Date;
  permanent: false;
  lastErrorCode: string | null;
}

export type ProcessorOutcome =
  | { kind: 'RETRY'; errorCode: string }
  | { kind: 'PERMANENT_FAILURE'; errorCode: string }
  | { kind: 'CANCEL' }
  | { kind: 'PUBLISHED' }
  | { kind: 'LOST' }
  | { kind: 'UNCERTAIN' };

/**
 * `realPipeline` is true only for the development processor that publishes
 * rendition, thumbnail, and poster. Test processors keep it false.
 */
export interface ProcessingJobProcessor {
  readonly realPipeline: boolean;
  process(
    job: ClaimedProcessingJob,
    signal: AbortSignal,
  ): Promise<ProcessorOutcome>;
}

export type HeartbeatResult =
  | { ok: true; leaseUntil: Date; attempts: number; fence: number }
  | { ok: false };

export type ApplyResult = 'applied' | 'lost' | 'cancelled';

export type RecoveryResult = 'changed' | 'skipped';

export function numberValue(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(value) : value;
}

export function dateValue(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('LEASE_UNREADABLE');
  }
  return date;
}

export function flagValue(value: boolean | string | null): boolean {
  return value === true || value === 't' || value === 'true';
}
