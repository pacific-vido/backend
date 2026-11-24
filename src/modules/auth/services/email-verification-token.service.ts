import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';

export const EMAIL_VERIFICATION_TOKEN_BYTES = 32;
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

export interface IssuedEmailVerificationToken {
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

const EMAIL_VERIFICATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isEmailVerificationTokenFormat(rawToken: string): boolean {
  if (!EMAIL_VERIFICATION_TOKEN_PATTERN.test(rawToken)) {
    return false;
  }
  return (
    Buffer.from(rawToken, 'base64url').length === EMAIL_VERIFICATION_TOKEN_BYTES
  );
}

@Injectable()
export class EmailVerificationTokenService {
  issue(now: Date = new Date()): IssuedEmailVerificationToken {
    const rawToken = randomBytes(EMAIL_VERIFICATION_TOKEN_BYTES).toString(
      'base64url',
    );
    return {
      rawToken,
      tokenHash: this.hash(rawToken),
      expiresAt: new Date(now.getTime() + EMAIL_VERIFICATION_TTL_MS),
    };
  }

  hash(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }
}
