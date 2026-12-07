import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';

export const INVITATION_TOKEN_BYTES = 32;
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface IssuedInvitationToken {
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isInvitationTokenFormat(rawToken: string): boolean {
  if (!INVITATION_TOKEN_PATTERN.test(rawToken)) {
    return false;
  }
  return Buffer.from(rawToken, 'base64url').length === INVITATION_TOKEN_BYTES;
}

@Injectable()
export class InvitationTokenService {
  issue(now: Date = new Date()): IssuedInvitationToken {
    const rawToken = randomBytes(INVITATION_TOKEN_BYTES).toString('base64url');
    return {
      rawToken,
      tokenHash: this.hash(rawToken),
      expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
    };
  }

  hash(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }
}
