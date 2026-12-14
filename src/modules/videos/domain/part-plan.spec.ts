import { describe, expect, it } from 'vitest';
import { MAX_PART_BYTES, ORIGINAL_BYTE_LIMIT } from './limits.js';
import {
  confirmedByteSize,
  partContentLength,
  planUploadParts,
} from './part-plan.js';

describe('planUploadParts', () => {
  it('uses one part whose length is the file when the file is at most 16 MiB', () => {
    expect(planUploadParts(1n)).toEqual({ partSizeBytes: 1, partCount: 1 });
    expect(planUploadParts(BigInt(MAX_PART_BYTES))).toEqual({
      partSizeBytes: MAX_PART_BYTES,
      partCount: 1,
    });
    expect(partContentLength(planUploadParts(1000n)!, 1000n, 1)).toBe(1000);
  });

  it('uses 16 MiB parts and a shorter final part', () => {
    const declared = BigInt(MAX_PART_BYTES) + 4096n;
    const plan = planUploadParts(declared);
    expect(plan).toEqual({ partSizeBytes: MAX_PART_BYTES, partCount: 2 });
    expect(partContentLength(plan!, declared, 1)).toBe(MAX_PART_BYTES);
    expect(partContentLength(plan!, declared, 2)).toBe(4096);
    expect(
      confirmedByteSize(plan!, declared, [1, 2]),
    ).toBe(declared);
  });

  it('rejects an empty file and a file above 2 GiB', () => {
    expect(planUploadParts(0n)).toBeUndefined();
    expect(planUploadParts(ORIGINAL_BYTE_LIMIT + 1n)).toBeUndefined();
    expect(planUploadParts(ORIGINAL_BYTE_LIMIT)?.partCount).toBe(128);
  });
});
