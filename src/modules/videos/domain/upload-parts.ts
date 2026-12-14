import { partContentLength, type PartPlan } from './part-plan.js';

export type PartCheck = 'ok' | 'INCOMPLETE' | 'MISMATCH';

export interface ListedUploadPart {
  partNumber: number;
  size: number;
  etag: string;
}

export interface ClientUploadPart {
  partNumber: number;
  etag: string;
}

/**
 * ListParts is the source of truth. Client etags are compared, not trusted.
 * Quoted and unquoted forms match; the etag sent to R2 stays the listed value.
 */
export function checkListedParts(input: {
  plan: PartPlan;
  declaredByteSize: bigint;
  listed: readonly ListedUploadPart[];
  clientParts?: readonly ClientUploadPart[];
}): PartCheck {
  const listed = indexParts(input.listed);
  if (listed === undefined) {
    return 'MISMATCH';
  }
  for (const partNumber of listed.keys()) {
    if (partNumber < 1 || partNumber > input.plan.partCount) {
      return 'MISMATCH';
    }
  }
  let incomplete = false;
  let total = 0n;
  for (let partNumber = 1; partNumber <= input.plan.partCount; partNumber += 1) {
    const part = listed.get(partNumber);
    const expected = partContentLength(
      input.plan,
      input.declaredByteSize,
      partNumber,
    );
    if (part === undefined) {
      incomplete = true;
      continue;
    }
    if (
      expected === undefined ||
      part.size !== expected ||
      etagKey(part.etag) === undefined
    ) {
      return 'MISMATCH';
    }
    total += BigInt(part.size);
  }
  if (total !== input.declaredByteSize && !incomplete) {
    return 'MISMATCH';
  }
  if (input.clientParts !== undefined) {
    const client = indexClient(input.clientParts);
    if (client === undefined) {
      return 'MISMATCH';
    }
    for (const [partNumber, etag] of client) {
      const stored = listed.get(partNumber);
      if (stored === undefined || etagKey(stored.etag) !== etagKey(etag)) {
        return 'MISMATCH';
      }
    }
    if (client.size !== input.plan.partCount) {
      return incomplete ? 'INCOMPLETE' : 'MISMATCH';
    }
  }
  if (incomplete) {
    return 'INCOMPLETE';
  }
  return 'ok';
}

export function etagKey(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 1024) {
    return undefined;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    return inner.length > 0 ? inner : undefined;
  }
  return trimmed;
}

function indexParts(
  parts: readonly ListedUploadPart[],
): Map<number, ListedUploadPart> | undefined {
  const indexed = new Map<number, ListedUploadPart>();
  for (const part of parts) {
    if (!Number.isInteger(part.partNumber) || indexed.has(part.partNumber)) {
      return undefined;
    }
    indexed.set(part.partNumber, part);
  }
  return indexed;
}

function indexClient(
  parts: readonly ClientUploadPart[],
): Map<number, string> | undefined {
  const indexed = new Map<number, string>();
  for (const part of parts) {
    const etag = etagKey(part.etag);
    if (
      !Number.isInteger(part.partNumber) ||
      etag === undefined ||
      indexed.has(part.partNumber)
    ) {
      return undefined;
    }
    indexed.set(part.partNumber, etag);
  }
  return indexed;
}
