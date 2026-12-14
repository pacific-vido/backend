import { describe, expect, it } from 'vitest';
import { UploadRateLimitService } from './upload-rate-limit.service.js';
import { UPLOAD_PART_RATE_MAX } from './upload-timing.js';

describe('UploadRateLimitService', () => {
  it('allows the process-local budget and then refuses the same user', () => {
    const limiter = new UploadRateLimitService();
    const now = new Date('2026-12-14T12:00:00.000Z');
    for (let attempt = 0; attempt < UPLOAD_PART_RATE_MAX; attempt += 1) {
      expect(limiter.tryConsume('user-1', now)).toBe(true);
    }
    expect(limiter.tryConsume('user-1', now)).toBe(false);
    expect(limiter.tryConsume('user-2', now)).toBe(true);
  });
});
