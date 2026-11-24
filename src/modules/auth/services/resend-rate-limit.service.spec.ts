import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RESEND_IP_MAX_PER_HOUR,
  RESEND_IP_WINDOW_MS,
  ResendRateLimitService,
  normalizeClientIp,
} from './resend-rate-limit.service.js';

describe('ResendRateLimitService', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows the hourly budget and then rejects until the window moves', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-06-01T12:00:00.000Z');
    vi.setSystemTime(start);
    const limiter = new ResendRateLimitService();

    for (let attempt = 0; attempt < RESEND_IP_MAX_PER_HOUR; attempt += 1) {
      expect(limiter.tryConsume('203.0.113.5', new Date())).toBe(true);
    }

    expect(limiter.tryConsume('203.0.113.5', new Date())).toBe(false);
    expect(limiter.tryConsume('203.0.113.6', new Date())).toBe(true);

    vi.setSystemTime(new Date(start.getTime() + RESEND_IP_WINDOW_MS));
    expect(limiter.tryConsume('203.0.113.5', new Date())).toBe(true);
  });

  it('normalizes mapped IPv4 and empty addresses onto stable keys', () => {
    expect(normalizeClientIp('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(normalizeClientIp('  203.0.113.5  ')).toBe('203.0.113.5');
    expect(normalizeClientIp('::1')).toBe('::1');
    expect(normalizeClientIp('   ')).toBe('unknown');
    expect(normalizeClientIp('x'.repeat(129))).toBe('unknown');
  });
});
