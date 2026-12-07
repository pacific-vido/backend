import { describe, expect, it } from 'vitest';
import {
  INVITATION_CREATE_MAX_ATTEMPTS,
  INVITATION_CREATE_WINDOW_MS,
  InvitationRateLimitService,
} from './invitation-rate-limit.service.js';

describe('InvitationRateLimitService', () => {
  it('allows the cap for one user and keeps another user separate', () => {
    const limiter = new InvitationRateLimitService();
    const now = new Date('2026-06-01T12:00:00.000Z');

    for (let attempt = 0; attempt < INVITATION_CREATE_MAX_ATTEMPTS; attempt += 1) {
      expect(limiter.tryConsume('owner-a', now)).toBe(true);
    }
    expect(limiter.tryConsume('owner-a', now)).toBe(false);
    expect(limiter.tryConsume('owner-b', now)).toBe(true);
  });

  it('allows another attempt after the window', () => {
    const limiter = new InvitationRateLimitService();
    const start = new Date('2026-06-01T12:00:00.000Z');
    for (let attempt = 0; attempt < INVITATION_CREATE_MAX_ATTEMPTS; attempt += 1) {
      expect(limiter.tryConsume('owner-a', start)).toBe(true);
    }

    const later = new Date(start.getTime() + INVITATION_CREATE_WINDOW_MS + 1);
    expect(limiter.tryConsume('owner-a', later)).toBe(true);
  });
});
