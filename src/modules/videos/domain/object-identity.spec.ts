import { describe, expect, it } from 'vitest';
import { classifyStoredObject } from './object-identity.js';

const SESSION = '22222222-2222-4222-8222-222222222222';
const OTHER = '55555555-5555-4555-8555-555555555555';

function head(overrides: {
  byteSize?: number;
  sessionId?: string | null;
  etag?: string | null;
}) {
  return {
    exists: true as const,
    byteSize: overrides.byteSize ?? 1000,
    mimeType: 'video/mp4',
    etag: overrides.etag === undefined ? '"object"' : overrides.etag,
    lastModified: null,
    sessionId: overrides.sessionId === undefined ? SESSION : overrides.sessionId,
    derivative: null,
  };
}

describe('classifyStoredObject', () => {
  it('does not accept a same-size object without this session id', () => {
    expect(
      classifyStoredObject({
        sessionId: SESSION,
        declaredByteSize: 1000n,
        head: head({ sessionId: null }),
      }).type,
    ).toBe('uncertain');
    expect(
      classifyStoredObject({
        sessionId: SESSION,
        declaredByteSize: 1000n,
        head: head({ sessionId: OTHER }),
      }).type,
    ).toBe('uncertain');
  });

  it('accepts the server session id or the etag from the complete that just finished', () => {
    expect(
      classifyStoredObject({
        sessionId: SESSION,
        declaredByteSize: 1000n,
        head: head({ sessionId: SESSION, etag: '"stored"' }),
      }),
    ).toEqual({ type: 'match', byteSize: 1000n });
    expect(
      classifyStoredObject({
        sessionId: SESSION,
        declaredByteSize: 1000n,
        head: head({ sessionId: null, etag: '"fresh"' }),
        expectedEtag: '"fresh"',
      }),
    ).toEqual({ type: 'match', byteSize: 1000n });
  });

  it('rejects a different session even when the fresh etag string matches', () => {
    expect(
      classifyStoredObject({
        sessionId: SESSION,
        declaredByteSize: 1000n,
        head: head({ sessionId: OTHER, etag: '"fresh"' }),
        expectedEtag: '"fresh"',
      }).type,
    ).toBe('uncertain');
  });
});
