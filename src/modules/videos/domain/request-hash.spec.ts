import { describe, expect, it } from 'vitest';
import {
  uploadCreateRequestHash,
  videoCreateRequestHash,
} from './request-hash.js';

const fingerprint = 'ab'.repeat(32);

describe('request hashes', () => {
  it('is stable for the same video create fields and changes when one field changes', () => {
    const input = {
      title: 'Lesson',
      description: '',
      declaredByteSize: 1000n,
      mimeType: 'video/mp4',
      fileFingerprint: fingerprint,
      roomId: null,
    };
    expect(videoCreateRequestHash(input)).toBe(videoCreateRequestHash(input));
    expect(videoCreateRequestHash({ ...input, title: 'Other' })).not.toBe(
      videoCreateRequestHash(input),
    );
    expect(videoCreateRequestHash(input)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('includes the video id in a follow-up upload hash', () => {
    const first = uploadCreateRequestHash({
      videoId: '11111111-1111-4111-8111-111111111111',
      declaredByteSize: 1000n,
      mimeType: 'video/webm',
      fileFingerprint: fingerprint,
    });
    const second = uploadCreateRequestHash({
      videoId: '22222222-2222-4222-8222-222222222222',
      declaredByteSize: 1000n,
      mimeType: 'video/webm',
      fileFingerprint: fingerprint,
    });
    expect(first).not.toBe(second);
  });
});
