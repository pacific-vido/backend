import { describe, expect, it } from 'vitest';
import { PlaybackRateLimitService } from './playback-rate-limit.service.js';
import {
  PLAYBACK_RATE_MAX_ANONYMOUS,
  PLAYBACK_RATE_MAX_AUTHENTICATED,
} from './playback-timing.js';

describe('PlaybackRateLimitService', () => {
  it('allows the authenticated budget and then refuses the same user', () => {
    const limiter = new PlaybackRateLimitService();
    const now = new Date('2026-12-22T12:00:00.000Z');
    for (let attempt = 0; attempt < PLAYBACK_RATE_MAX_AUTHENTICATED; attempt += 1) {
      expect(limiter.tryConsume('user:1', true, now)).toBe(true);
    }
    expect(limiter.tryConsume('user:1', true, now)).toBe(false);
    expect(limiter.tryConsume('user:2', true, now)).toBe(true);
  });

  it('uses a smaller anonymous budget', () => {
    const limiter = new PlaybackRateLimitService();
    const now = new Date('2026-12-22T12:00:00.000Z');
    for (let attempt = 0; attempt < PLAYBACK_RATE_MAX_ANONYMOUS; attempt += 1) {
      expect(limiter.tryConsume('ip:127.0.0.1', false, now)).toBe(true);
    }
    expect(limiter.tryConsume('ip:127.0.0.1', false, now)).toBe(false);
  });
});
