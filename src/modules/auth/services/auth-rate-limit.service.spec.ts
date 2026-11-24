import { describe, expect, it } from 'vitest';
import {
  CHANGE_PASSWORD_MAX_ATTEMPTS,
  CHANGE_PASSWORD_WINDOW_MS,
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

  it('limits password changes per user id and leaves login on its own budget', () => {
    const limiter = new AuthRateLimitService();
    const userId = '11111111-1111-4111-8111-111111111111';
    const otherUserId = '22222222-2222-4222-8222-222222222222';

    for (let attempt = 0; attempt < CHANGE_PASSWORD_MAX_ATTEMPTS; attempt += 1) {
      expect(limiter.tryConsume('change-password', userId, start)).toBe(true);
    }
    expect(limiter.tryConsume('change-password', userId, start)).toBe(false);
    expect(limiter.tryConsume('change-password', otherUserId, start)).toBe(true);
    expect(limiter.tryConsume('login', userId, start)).toBe(true);

    const afterWindow = new Date(start.getTime() + CHANGE_PASSWORD_WINDOW_MS);
    expect(limiter.tryConsume('change-password', userId, afterWindow)).toBe(true);
  });
});
