import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EMAIL_VERIFICATION_TOKEN_BYTES,
  EMAIL_VERIFICATION_TTL_MS,
  EmailVerificationTokenService,
  isEmailVerificationTokenFormat,
} from './email-verification-token.service.js';

describe('EmailVerificationTokenService', () => {
  const service = new EmailVerificationTokenService();

  it('issues a 32-byte secret, its SHA-256 hex, and a 24-hour expiry', () => {
    const now = new Date('2026-11-21T12:00:00.000Z');
    const issued = service.issue(now);

    expect(Buffer.from(issued.rawToken, 'base64url')).toHaveLength(
      EMAIL_VERIFICATION_TOKEN_BYTES,
    );
    expect(issued.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.tokenHash).toBe(
      createHash('sha256').update(issued.rawToken).digest('hex'),
    );
    expect(issued.tokenHash).toBe(service.hash(issued.rawToken));
    expect(issued.tokenHash).not.toBe(issued.rawToken);
    expect(isEmailVerificationTokenFormat(issued.rawToken)).toBe(true);
    expect(issued.expiresAt.toISOString()).toBe(
      new Date(now.getTime() + EMAIL_VERIFICATION_TTL_MS).toISOString(),
    );
  });

  it('issues a different secret each time', () => {
    const first = service.issue();
    const second = service.issue();

    expect(first.rawToken).not.toBe(second.rawToken);
    expect(first.tokenHash).not.toBe(second.tokenHash);
  });

  it('rejects secrets that are not a 32-byte base64url token', () => {
    const issued = service.issue();

    expect(isEmailVerificationTokenFormat(issued.rawToken)).toBe(true);
    expect(isEmailVerificationTokenFormat('')).toBe(false);
    expect(isEmailVerificationTokenFormat(`${issued.rawToken} `)).toBe(false);
    expect(isEmailVerificationTokenFormat(issued.rawToken.slice(0, 42))).toBe(
      false,
    );
    expect(isEmailVerificationTokenFormat(`${issued.rawToken}=`)).toBe(false);
    expect(isEmailVerificationTokenFormat(issued.tokenHash)).toBe(false);
  });
});
