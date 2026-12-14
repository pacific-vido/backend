import {
  MAX_PART_BYTES,
  MAX_PART_COUNT,
  ORIGINAL_BYTE_LIMIT,
} from './limits.js';

export interface PartPlan {
  partSizeBytes: number;
  partCount: number;
}

/**
 * Server-chosen part grid. A file up to 16 MiB is one part whose signed
 * length is the file size. Larger files use 16 MiB parts; the last part is
 * the remainder and may be smaller than 5 MiB.
 */
export function planUploadParts(declaredByteSize: bigint): PartPlan | undefined {
  if (declaredByteSize < 1n || declaredByteSize > ORIGINAL_BYTE_LIMIT) {
    return undefined;
  }
  if (declaredByteSize <= BigInt(MAX_PART_BYTES)) {
    return { partSizeBytes: Number(declaredByteSize), partCount: 1 };
  }
  const size = BigInt(MAX_PART_BYTES);
  const partCount = Number((declaredByteSize + size - 1n) / size);
  if (!Number.isSafeInteger(partCount) || partCount < 2 || partCount > MAX_PART_COUNT) {
    return undefined;
  }
  return { partSizeBytes: MAX_PART_BYTES, partCount };
}

export function partContentLength(
  plan: PartPlan,
  declaredByteSize: bigint,
  partNumber: number,
): number | undefined {
  if (
    !Number.isInteger(partNumber) ||
    partNumber < 1 ||
    partNumber > plan.partCount
  ) {
    return undefined;
  }
  if (partNumber < plan.partCount) {
    return plan.partSizeBytes;
  }
  const consumed = BigInt(plan.partSizeBytes) * BigInt(plan.partCount - 1);
  const last = declaredByteSize - consumed;
  if (last < 1n || last > BigInt(MAX_PART_BYTES)) {
    return undefined;
  }
  return Number(last);
}

export function confirmedByteSize(
  plan: PartPlan,
  declaredByteSize: bigint,
  partNumbers: readonly number[],
): bigint {
  let total = 0n;
  for (const partNumber of partNumbers) {
    const length = partContentLength(plan, declaredByteSize, partNumber);
    if (length === undefined) {
      return 0n;
    }
    total += BigInt(length);
  }
  return total;
}
