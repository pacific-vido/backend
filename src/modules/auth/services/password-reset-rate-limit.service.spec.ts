import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PASSWORD_RESET_IP_MAX_PER_HOUR,
  PASSWORD_RESET_IP_WINDOW_MS,
  PasswordResetRateLimitService,
} from './password-reset-rate-limit.service.js';

describe('PasswordResetRateLimitService', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows the hourly budget and then rejects until the window moves', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-06-01T12:00:00.000Z');
    vi.setSystemTime(start);
    const limiter = new PasswordResetRateLimitService();

    for (let attempt = 0; attempt < PASSWORD_RESET_IP_MAX_PER_HOUR; attempt += 1) {
      expect(limiter.tryConsume('203.0.113.5', new Date())).toBe(true);
    }

    expect(limiter.tryConsume('203.0.113.5', new Date())).toBe(false);
    expect(limiter.tryConsume('203.0.113.6', new Date())).toBe(true);

    vi.setSystemTime(new Date(start.getTime() + PASSWORD_RESET_IP_WINDOW_MS));
    expect(limiter.tryConsume('203.0.113.5', new Date())).toBe(true);
  });

  it('keeps a separate bucket from another key in the same process', () => {
    const limiter = new PasswordResetRateLimitService();
    const now = new Date('2026-06-01T12:00:00.000Z');

    expect(limiter.tryConsume('203.0.113.5', now)).toBe(true);
    expect(limiter.tryConsume('203.0.113.6', now)).toBe(true);
  });
});
