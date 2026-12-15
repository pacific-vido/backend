import {
  AUDIO_BITRATE_CAP_BPS,
  DERIVATIVE_RESERVE_BYTES,
  DISK_SLACK_BYTES,
  MAX_DURATION_SECONDS,
  VIDEO_BITRATE_CAP_BPS,
} from '../worker.constants.js';

export interface DiskRequirement {
  originalBytes: number;
  durationSeconds: number;
  /** Bitrate cap times duration. This is the expected ceiling, not the abort limit. */
  outputCeilingBytes: number;
  /**
   * Bytes the encoder is allowed to reach before the pipeline aborts it:
   * 1.25 times the bitrate ceiling, plus 1 MiB. Fast Start may keep a second
   * copy of a file this large.
   */
  maxOutputBytes: number;
  fastStartCopyBytes: number;
  derivativeReserveBytes: number;
  slackBytes: number;
  peakBytes: number;
}

const OUTPUT_CAP_NUMERATOR = 5;
const OUTPUT_CAP_DENOMINATOR = 4;
const OUTPUT_CAP_PADDING_BYTES = 1024 * 1024;

/** Abort limit for one rendition. Kept in this module so the disk peak cannot drift from it. */
export function maxOutputBytesForCeiling(outputCeilingBytes: number): number {
  if (!Number.isFinite(outputCeilingBytes) || outputCeilingBytes < 0) {
    return OUTPUT_CAP_PADDING_BYTES;
  }
  return (
    Math.ceil((outputCeilingBytes * OUTPUT_CAP_NUMERATOR) / OUTPUT_CAP_DENOMINATOR) +
    OUTPUT_CAP_PADDING_BYTES
  );
}

/**
 * Upper bound for one attempt. Output is the bitrate cap over the duration,
 * not a fraction of the original: a small file can still last an hour, and
 * `+faststart` can keep a second copy of the output.
 */
export function estimateAttemptDisk(
  originalBytes: number,
  durationSeconds: number = MAX_DURATION_SECONDS,
): DiskRequirement {
  const boundedDuration = Math.min(
    Math.max(durationSeconds, 0),
    MAX_DURATION_SECONDS,
  );
  const outputCeilingBytes = Math.ceil(
    ((VIDEO_BITRATE_CAP_BPS + AUDIO_BITRATE_CAP_BPS) / 8) * boundedDuration,
  );
  const maxOutputBytes = maxOutputBytesForCeiling(outputCeilingBytes);
  const peakBytes =
    originalBytes +
    maxOutputBytes +
    maxOutputBytes +
    DERIVATIVE_RESERVE_BYTES +
    DISK_SLACK_BYTES;
  return {
    originalBytes,
    durationSeconds: boundedDuration,
    outputCeilingBytes,
    maxOutputBytes,
    fastStartCopyBytes: maxOutputBytes,
    derivativeReserveBytes: DERIVATIVE_RESERVE_BYTES,
    slackBytes: DISK_SLACK_BYTES,
    peakBytes,
  };
}

export function recommendTemporaryDiskBytes(peakBytes: number): number {
  const withHeadroom = Math.ceil(peakBytes * 1.15);
  const gibibyte = 1024 * 1024 * 1024;
  return Math.ceil(withHeadroom / gibibyte) * gibibyte;
}
