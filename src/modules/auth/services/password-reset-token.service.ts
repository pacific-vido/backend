import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';

export const PASSWORD_RESET_TOKEN_BYTES = 32;
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

export interface IssuedPasswordResetToken {
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

const PASSWORD_RESET_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isPasswordResetTokenFormat(rawToken: string): boolean {
  if (!PASSWORD_RESET_TOKEN_PATTERN.test(rawToken)) {
    return false;
  }
  return (
    Buffer.from(rawToken, 'base64url').length === PASSWORD_RESET_TOKEN_BYTES
  );
}

@Injectable()
export class PasswordResetTokenService {
  issue(now: Date = new Date()): IssuedPasswordResetToken {
    const rawToken = randomBytes(PASSWORD_RESET_TOKEN_BYTES).toString(
      'base64url',
    );
    return {
      rawToken,
      tokenHash: this.hash(rawToken),
      expiresAt: new Date(now.getTime() + PASSWORD_RESET_TTL_MS),
    };
  }

  hash(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }
}
