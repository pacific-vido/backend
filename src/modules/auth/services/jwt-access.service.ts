import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SignJWT, jwtVerify } from 'jose';
import { isUuid } from '../auth-ids.js';
import { ACCESS_TTL_SECONDS } from '../session.constants.js';

const ACCESS_JWT_ALG = 'HS256';

export interface AccessClaims {
  sub: string;
  fam: string;
}

@Injectable()
export class JwtAccessService {
  private readonly key: Uint8Array;

  constructor(configService: ConfigService) {
    const secret = configService.getOrThrow<string>('JWT_SECRET');
    if (secret.length < 32) {
      throw new Error('JWT_SECRET must be at least 32 characters');
    }
    this.key = new TextEncoder().encode(secret);
  }

  sign(
    userId: string,
    familyId: string,
    now: Date = new Date(),
  ): Promise<string> {
    if (!isUuid(userId) || !isUuid(familyId)) {
      throw new Error('Access token subject is invalid');
    }
    const issuedAt = Math.floor(now.getTime() / 1000);
    return new SignJWT({ fam: familyId })
      .setProtectedHeader({ alg: ACCESS_JWT_ALG, typ: 'JWT' })
      .setSubject(userId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + ACCESS_TTL_SECONDS)
      .sign(this.key);
  }

  async verify(token: string): Promise<AccessClaims> {
    if (token.length === 0 || token.length > 4_096) {
      throw new UnauthorizedException();
    }
    try {
      const { payload, protectedHeader } = await jwtVerify(token, this.key, {
        algorithms: [ACCESS_JWT_ALG],
        clockTolerance: 0,
      });
      if (protectedHeader.alg !== ACCESS_JWT_ALG) {
        throw new UnauthorizedException();
      }
      const familyId = payload.fam;
      if (typeof payload.sub !== 'string' || typeof familyId !== 'string') {
        throw new UnauthorizedException();
      }
      if (!isUuid(payload.sub) || !isUuid(familyId)) {
        throw new UnauthorizedException();
      }
      return { sub: payload.sub, fam: familyId };
    } catch (error: unknown) {
      if (error instanceof UnauthorizedException) {
        throw error;
      }
      throw new UnauthorizedException();
    }
  }
}
