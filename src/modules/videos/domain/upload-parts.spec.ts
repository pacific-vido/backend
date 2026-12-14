import { describe, expect, it } from 'vitest';
import { MAX_PART_BYTES } from './limits.js';
import { planUploadParts } from './part-plan.js';
import { checkListedParts, etagKey } from './upload-parts.js';

const declared = BigInt(MAX_PART_BYTES) + 100n;
const plan = planUploadParts(declared)!;

describe('checkListedParts', () => {
  const listed = [
    { partNumber: 1, size: MAX_PART_BYTES, etag: '"aaa"' },
    { partNumber: 2, size: 100, etag: '"bbb"' },
  ];

  it('accepts R2 parts and a client list with the same etags', () => {
    expect(
      checkListedParts({
        plan,
        declaredByteSize: declared,
        listed,
        clientParts: [
          { partNumber: 2, etag: 'bbb' },
          { partNumber: 1, etag: '"aaa"' },
        ],
      }),
    ).toBe('ok');
  });

  it('reports a missing part without treating the client list as proof', () => {
    expect(
      checkListedParts({
        plan,
        declaredByteSize: declared,
        listed: [listed[0]],
      }),
    ).toBe('INCOMPLETE');
  });

  it('rejects an extra part, a wrong size, and a mismatched etag', () => {
    expect(
      checkListedParts({
        plan,
        declaredByteSize: declared,
        listed: [...listed, { partNumber: 3, size: 1, etag: '"c"' }],
      }),
    ).toBe('MISMATCH');
    expect(
      checkListedParts({
        plan,
        declaredByteSize: declared,
        listed: [{ ...listed[0], size: 10 }, listed[1]],
      }),
    ).toBe('MISMATCH');
    expect(
      checkListedParts({
        plan,
        declaredByteSize: declared,
        listed,
        clientParts: [
          { partNumber: 1, etag: '"nope"' },
          { partNumber: 2, etag: '"bbb"' },
        ],
      }),
    ).toBe('MISMATCH');
  });

  it('keeps quoted etags distinct from an empty value', () => {
    expect(etagKey('"abc"')).toBe('abc');
    expect(etagKey('abc')).toBe('abc');
    expect(etagKey('""')).toBeUndefined();
  });
});
