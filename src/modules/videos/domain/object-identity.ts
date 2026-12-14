import type { HeadObjectResult } from '../../storage/storage.types.js';

export type StoredObjectView =
  | { type: 'absent' }
  | { type: 'match'; byteSize: bigint }
  | { type: 'mismatch' }
  | { type: 'uncertain' };

/**
 * Decides whether an object at the session storage key belongs to that session.
 * Equal byte size is not proof. A client file fingerprint is not an input.
 * A match requires the server session id in object metadata, or the ETag
 * returned by the complete call that just created the object.
 */
export function classifyStoredObject(input: {
  sessionId: string;
  declaredByteSize: bigint;
  head: HeadObjectResult;
  expectedEtag?: string;
}): StoredObjectView {
  if (!input.head.exists) {
    return { type: 'absent' };
  }
  if (!Number.isSafeInteger(input.head.byteSize) || input.head.byteSize < 1) {
    return { type: 'uncertain' };
  }
  const byteSize = BigInt(input.head.byteSize);
  if (byteSize !== input.declaredByteSize) {
    return { type: 'mismatch' };
  }
  const sessionId = input.sessionId.toLowerCase();
  if (input.head.sessionId !== null && input.head.sessionId !== sessionId) {
    return { type: 'uncertain' };
  }
  if (
    input.expectedEtag !== undefined &&
    input.head.etag !== null &&
    input.head.etag === input.expectedEtag
  ) {
    return { type: 'match', byteSize };
  }
  if (input.head.sessionId === sessionId) {
    return { type: 'match', byteSize };
  }
  return { type: 'uncertain' };
}
