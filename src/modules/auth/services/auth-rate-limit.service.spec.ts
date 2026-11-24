import { describe, expect, it } from 'vitest';
import {
  LOGIN_MAX_ATTEMPTS,
  LOGIN_WINDOW_MS,
  REFRESH_MAX_ATTEMPTS,
  REFRESH_WINDOW_MS,
  AuthRateLimitService,
} from './auth-rate-limit.service.js';

describe('AuthRateLimitService', () => {
  const start = new Date('2026-06-01T12:00:00.000Z');

  it('limits login and refresh separately, then opens the window again', () => {
    const limiter = new AuthRateLimitService();

    for (let attempt = 0; attempt < LOGIN_MAX_ATTEMPTS; attempt += 1) {
      expect(limiter.tryConsume('login', '203.0.113.5', start)).toBe(true);
    }
    expect(limiter.tryConsume('login', '203.0.113.5', start)).toBe(false);
    expect(limiter.tryConsume('login', '203.0.113.6', start)).toBe(true);
    expect(limiter.tryConsume('refresh', '203.0.113.5', start)).toBe(true);

    const afterLoginWindow = new Date(start.getTime() + LOGIN_WINDOW_MS);
    expect(limiter.tryConsume('login', '203.0.113.5', afterLoginWindow)).toBe(
      true,
    );
  });

  it('applies the larger refresh budget on its own clock', () => {
    const limiter = new AuthRateLimitService();

    for (let attempt = 0; attempt < REFRESH_MAX_ATTEMPTS; attempt += 1) {
      expect(limiter.tryConsume('refresh', '203.0.113.5', start)).toBe(true);
    }
    expect(limiter.tryConsume('refresh', '203.0.113.5', start)).toBe(false);
    expect(
      limiter.tryConsume(
        'refresh',
        '203.0.113.5',
        new Date(start.getTime() + REFRESH_WINDOW_MS),
      ),
    ).toBe(true);
  });
});
