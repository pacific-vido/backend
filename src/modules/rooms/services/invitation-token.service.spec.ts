import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  INVITATION_TOKEN_BYTES,
  INVITATION_TTL_MS,
  InvitationTokenService,
  isInvitationTokenFormat,
} from './invitation-token.service.js';

describe('InvitationTokenService', () => {
  const service = new InvitationTokenService();

  it('issues a 32-byte secret, its SHA-256 hex, and a 7-day expiry', () => {
    const now = new Date('2026-11-21T12:00:00.000Z');
    const issued = service.issue(now);

    expect(Buffer.from(issued.rawToken, 'base64url')).toHaveLength(
      INVITATION_TOKEN_BYTES,
    );
    expect(issued.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.tokenHash).toBe(
      createHash('sha256').update(issued.rawToken).digest('hex'),
    );
    expect(issued.tokenHash).not.toBe(issued.rawToken);
    expect(isInvitationTokenFormat(issued.rawToken)).toBe(true);
    expect(issued.expiresAt.toISOString()).toBe(
      new Date(now.getTime() + INVITATION_TTL_MS).toISOString(),
    );
  });

  it('issues a different secret each time', () => {
    const first = service.issue();
    const second = service.issue();

    expect(first.rawToken).not.toBe(second.rawToken);
    expect(first.tokenHash).not.toBe(second.tokenHash);
  });

  it('rejects secrets that are not a 32-byte base64url token', () => {
    expect(isInvitationTokenFormat('')).toBe(false);
    expect(isInvitationTokenFormat('a'.repeat(42))).toBe(false);
    expect(isInvitationTokenFormat(`${service.issue().rawToken}x`)).toBe(false);
    expect(isInvitationTokenFormat(`${service.issue().rawToken}+`)).toBe(false);
  });
});
