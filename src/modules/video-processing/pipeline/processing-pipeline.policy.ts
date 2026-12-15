import type { HeadObjectResult } from '../../storage/storage.types.js';
import { cancellationReason } from '../queue/processing-retry.policy.js';
import {
  DERIVATIVE_RESERVE_BYTES,
  MAX_DURATION_SECONDS,
  MAX_INPUT_BYTES,
} from '../worker.constants.js';
import { estimateAttemptDisk } from '../ffmpeg/disk-estimate.js';
import type { EncodePlan } from '../ffmpeg/encode-plan.js';
import type { MediaInspection } from '../ffmpeg/media-probe.js';
import type { FastStartState } from '../ffmpeg/container-markers.js';
import type { DerivativeObjectMetadata } from '../../storage/storage.types.js';

export const DOWNLOAD_STALL_MS = 60_000;
export const DISK_DANGER_FREE_BYTES = 256 * 1024 * 1024;
export const DURATION_TOLERANCE_SECONDS = 1;
export const LEASE_LOCAL_MARGIN_MS = 5_000;

export type DiskStage = 'before-download' | 'after-probe' | 'before-encode' | 'before-images';

export interface LoadedJobRow {
  jobStatus: string;
  lockedBy: string | null;
  fence: number;
  attempts: number;
  leaseActive: boolean;
  videoStatus: string;
  deletedAt: Date | null;
  moderationStatus: string;
  disabledAt: Date | null;
  sourceFileId: string;
  sourceVideoId: string;
  sourceKind: string;
  bucket: string;
  storageKey: string;
  byteSize: bigint;
}

export type JobGuard =
  | {
      type: 'ready';
      bucket: string;
      storageKey: string;
      byteSize: bigint;
    }
  | { type: 'cancel' }
  | { type: 'lost' }
  | { type: 'retry' };

export function guardLoadedJob(
  row: LoadedJobRow | null,
  expected: {
    jobId: string;
    videoId: string;
    sourceFileId: string;
    workerId: string;
    fence: number;
    attempts: number;
    bucket: string;
  },
): JobGuard {
  if (row === null) {
    return { type: 'lost' };
  }
  const reason = cancellationReason(row);
  if (reason !== null) {
    return { type: 'cancel' };
  }
  if (
    row.jobStatus !== 'RUNNING' ||
    row.lockedBy !== expected.workerId ||
    row.fence !== expected.fence ||
    row.attempts !== expected.attempts ||
    !row.leaseActive ||
    row.videoStatus !== 'PROCESSING' ||
    row.sourceFileId !== expected.sourceFileId ||
    row.sourceVideoId !== expected.videoId ||
    row.sourceKind !== 'ORIGINAL'
  ) {
    return { type: 'lost' };
  }
  if (row.bucket !== expected.bucket || row.byteSize < 1n || row.byteSize > MAX_INPUT_BYTES) {
    return { type: 'retry' };
  }
  if (row.storageKey.length === 0 || row.storageKey.includes('..') || row.storageKey.includes('://')) {
    return { type: 'retry' };
  }
  return {
    type: 'ready',
    bucket: row.bucket,
    storageKey: row.storageKey,
    byteSize: row.byteSize,
  };
}

export function requiredFreeBytes(input: {
  stage: DiskStage;
  originalBytes: number;
  durationSeconds: number | null;
}): number {
  if (input.stage === 'before-images') {
    return DERIVATIVE_RESERVE_BYTES + DISK_DANGER_FREE_BYTES;
  }
  const duration =
    input.stage === 'before-download' || input.durationSeconds === null
      ? MAX_DURATION_SECONDS
      : input.durationSeconds;
  const estimate = estimateAttemptDisk(input.originalBytes, duration);
  if (input.stage === 'before-download') {
    return estimate.peakBytes;
  }
  return Math.max(DISK_DANGER_FREE_BYTES, estimate.peakBytes - input.originalBytes);
}

export function outputHardCapBytes(durationSeconds: number): number {
  return estimateAttemptDisk(0, durationSeconds).maxOutputBytes;
}

/**
 * Free space required while a rendition is still growing. The file may still
 * reach the abort limit, and Fast Start may then keep a second copy of that
 * limit. The danger margin stays on top of both.
 */
export function encodeFreeFloorBytes(capBytes: number, writtenBytes: number): number {
  const written = Number.isFinite(writtenBytes) && writtenBytes > 0 ? writtenBytes : 0;
  const remaining = Math.max(0, capBytes - written);
  return remaining + capBytes + DISK_DANGER_FREE_BYTES;
}

/**
 * Local ownership window after a confirmed heartbeat. It is shorter than the
 * PostgreSQL lease and does not read the wall clock.
 */
export function leaseTrustWindowMs(leaseSeconds: number, heartbeatSeconds: number): number {
  const leaseMs = leaseSeconds * 1000;
  const heartbeatMs = heartbeatSeconds * 1000;
  const gap = Math.max(0, leaseMs - heartbeatMs);
  const margin = Math.min(LEASE_LOCAL_MARGIN_MS, Math.max(1_000, Math.floor(gap / 2)));
  const trust = leaseMs - margin;
  if (trust <= heartbeatMs) {
    return heartbeatMs + 1;
  }
  return trust;
}

export type ObjectVerdict = 'match' | 'absent' | 'conflict' | 'uncertain';

export function classifyDerivativeHead(input: {
  expected: DerivativeObjectMetadata;
  expectedBytes: number;
  expectedMime: string;
  head: HeadObjectResult;
  putEtag?: string;
}): ObjectVerdict {
  if (!input.head.exists) {
    return 'absent';
  }
  if (input.head.byteSize !== input.expectedBytes) {
    return input.head.derivative === null ? 'uncertain' : 'conflict';
  }
  if (!mimeMatches(input.head.mimeType, input.expectedMime)) {
    return 'conflict';
  }
  const identity = input.head.derivative;
  if (identity === null) {
    return 'uncertain';
  }
  if (!sameIdentity(identity, input.expected)) {
    return 'conflict';
  }
  if (
    input.putEtag !== undefined &&
    input.head.etag !== null &&
    input.head.etag !== input.putEtag
  ) {
    return 'conflict';
  }
  return 'match';
}

export interface RenditionCheck {
  fastStart: FastStartState;
  media: MediaInspection;
  plan: EncodePlan;
  sourceDurationSeconds: number;
  sourceFrameRate: number;
  byteSize: number;
}

export function renditionViolations(input: RenditionCheck): string[] {
  const violations: string[] = [];
  const media = input.media;
  if (input.byteSize < 1) {
    violations.push('SIZE');
  }
  if (!formatTokens(media.formatName).some((token) => token === 'mp4' || token === 'mov')) {
    violations.push('CONTAINER');
  }
  if (media.videoCodec !== 'h264') {
    violations.push('CODEC');
  }
  if (media.pixelFormat !== 'yuv420p') {
    violations.push('PIXEL');
  }
  if (media.displayWidth !== input.plan.outputWidth || media.displayHeight !== input.plan.outputHeight) {
    violations.push('DIMENSIONS');
  }
  const fpsCap = input.plan.frameRateCap ?? input.sourceFrameRate;
  if (media.frameRate > Math.min(fpsCap, 30) + 0.5) {
    violations.push('FPS');
  }
  if (Math.abs(media.durationSeconds - input.sourceDurationSeconds) > DURATION_TOLERANCE_SECONDS) {
    violations.push('DURATION');
  }
  if (input.fastStart !== 'yes') {
    violations.push('FAST_START');
  }
  if (input.plan.includeAudio) {
    if (media.audioCodec !== 'aac' || media.audioStreams !== 1) {
      violations.push('AUDIO');
    }
  } else if (media.audioStreams !== 0 || media.hasAudio) {
    violations.push('AUDIO');
  }
  if (media.videoStreams !== 1 || media.otherStreams !== 0) {
    violations.push('STREAMS');
  }
  return violations;
}

export function imageViolations(input: {
  byteSize: number;
  webp: boolean;
  width: number;
  height: number;
  expectedWidth: number;
  expectedHeight: number;
}): string[] {
  const violations: string[] = [];
  if (input.byteSize < 1) {
    violations.push('SIZE');
  }
  if (!input.webp) {
    violations.push('WEBP');
  }
  if (input.width !== input.expectedWidth || input.height !== input.expectedHeight) {
    violations.push('DIMENSIONS');
  }
  if (input.width < 2 || input.height < 2 || input.width % 2 !== 0 || input.height % 2 !== 0) {
    violations.push('DIMENSIONS');
  }
  return violations;
}

export type CleanupDecision = 'delete' | 'keep';

export function attemptObjectCleanup(input: {
  key: string;
  expectedKey: string;
  verdict: ObjectVerdict;
  registered: boolean;
  publication: 'published' | 'definite-failure' | 'uncertain' | 'cancelled';
  original: boolean;
}): CleanupDecision {
  if (input.original || input.key !== input.expectedKey) {
    return 'keep';
  }
  if (input.registered || input.publication === 'uncertain' || input.publication === 'published') {
    return 'keep';
  }
  if (input.verdict !== 'match') {
    return 'keep';
  }
  if (input.publication === 'definite-failure' || input.publication === 'cancelled') {
    return 'delete';
  }
  return 'keep';
}

function mimeMatches(actual: string | null, expected: string): boolean {
  if (actual === null) {
    return false;
  }
  const base = actual.split(';', 1)[0]?.trim().toLowerCase();
  return base === expected;
}

function sameIdentity(left: DerivativeObjectMetadata, right: DerivativeObjectMetadata): boolean {
  return (
    left.jobId.toLowerCase() === right.jobId.toLowerCase() &&
    left.attempt === right.attempt &&
    left.fence === right.fence
  );
}

function formatTokens(formatName: string): string[] {
  return formatName.split(',').map((token) => token.trim().toLowerCase());
}
