import { describe, expect, it } from 'vitest';
import {
  estimateAttemptDisk,
  recommendTemporaryDiskBytes,
} from './disk-estimate.js';

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

describe('estimateAttemptDisk', () => {
  it('reserves the abort limit, not only the bitrate ceiling', () => {
    const hour = estimateAttemptDisk(2 * GIB, 3600);
    expect(hour.outputCeilingBytes).toBe(3_657_600_000);
    expect(hour.maxOutputBytes).toBe(Math.ceil(3_657_600_000 * 1.25) + MIB);
    expect(hour.fastStartCopyBytes).toBe(hour.maxOutputBytes);
    expect(hour.peakBytes).toBe(
      2 * GIB + hour.maxOutputBytes + hour.maxOutputBytes + 8 * MIB + GIB,
    );
  });

  it('does not treat a small original as a small output', () => {
    const small = estimateAttemptDisk(100 * MIB, 3600);
    expect(small.peakBytes).toBeGreaterThan(458 * MIB);
    expect(small.outputCeilingBytes).toBe(3_657_600_000);
  });

  it('recommends 14 GiB once the abort limit and a faststart copy are both reserved', () => {
    const peak = estimateAttemptDisk(2 * GIB, 3600).peakBytes;
    expect(recommendTemporaryDiskBytes(peak)).toBe(14 * GIB);
  });
});
