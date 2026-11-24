import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PASSWORD_RESET_TOKEN_BYTES,
  PASSWORD_RESET_TTL_MS,
  PasswordResetTokenService,
  isPasswordResetTokenFormat,
} from './password-reset-token.service.js';

describe('PasswordResetTokenService', () => {
  const service = new PasswordResetTokenService();

  it('issues a 32-byte secret, its SHA-256 hex, and a 30-minute expiry', () => {
    const now = new Date('2026-11-21T12:00:00.000Z');
    const issued = service.issue(now);

    expect(Buffer.from(issued.rawToken, 'base64url')).toHaveLength(
      PASSWORD_RESET_TOKEN_BYTES,
    );
    expect(issued.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.tokenHash).toBe(
      createHash('sha256').update(issued.rawToken).digest('hex'),
    );
    expect(issued.tokenHash).toBe(service.hash(issued.rawToken));
    expect(issued.tokenHash).not.toBe(issued.rawToken);
    expect(isPasswordResetTokenFormat(issued.rawToken)).toBe(true);
    expect(issued.expiresAt.toISOString()).toBe(
      new Date(now.getTime() + PASSWORD_RESET_TTL_MS).toISOString(),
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

    expect(isPasswordResetTokenFormat(issued.rawToken)).toBe(true);
    expect(isPasswordResetTokenFormat('')).toBe(false);
    expect(isPasswordResetTokenFormat(`${issued.rawToken} `)).toBe(false);
    expect(isPasswordResetTokenFormat(issued.rawToken.slice(0, 42))).toBe(
      false,
    );
    expect(isPasswordResetTokenFormat(`${issued.rawToken}=`)).toBe(false);
    expect(isPasswordResetTokenFormat(issued.tokenHash)).toBe(false);
  });
});
