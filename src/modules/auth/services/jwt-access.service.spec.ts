import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { ACCESS_TTL_SECONDS } from '../session.constants.js';
import { JwtAccessService } from './jwt-access.service.js';

const TEST_JWT_SECRET = 'test-jwt-signing-key-9f3c2a7b1e8d4c6f';

function service(secret = TEST_JWT_SECRET): JwtAccessService {
  return new JwtAccessService({
    getOrThrow: (key: string) => {
      if (key !== 'JWT_SECRET') {
        throw new Error(`Missing ${key}`);
      }
      return secret;
    },
  } as ConfigService);
}

function payloadOf(token: string): Record<string, unknown> {
  const part = token.split('.')[1] ?? '';
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
}

describe('JwtAccessService', () => {
  const userId = '4f6e1c0a-6e2d-4a4e-9c1b-2d5f6a7b8c9d';
  const familyId = '8b1e2f3a-4c5d-4e6f-8a9b-0c1d2e3f4a5b';

  it('signs only sub, fam, iat, and exp for 15 minutes', async () => {
    const token = await service().sign(userId, familyId, new Date());
    const payload = payloadOf(token);

    expect(Object.keys(payload).sort()).toEqual(['exp', 'fam', 'iat', 'sub']);
    expect(payload.sub).toBe(userId);
    expect(payload.fam).toBe(familyId);
    expect(payload.exp).toBe((payload.iat as number) + ACCESS_TTL_SECONDS);
    expect(JSON.stringify(payload)).not.toContain('email');
    expect(JSON.stringify(payload)).not.toContain('globalRole');
    expect(JSON.stringify(payload)).not.toContain(TEST_JWT_SECRET);
    await expect(service().verify(token)).resolves.toEqual({
      sub: userId,
      fam: familyId,
    });
  });

  it('rejects an expired token, a tampered signature, and a different secret', async () => {
    const jwt = service();
    const expired = await jwt.sign(
      userId,
      familyId,
      new Date(Date.now() - 16 * 60 * 1000),
    );
    const valid = await jwt.sign(userId, familyId, new Date());
    const [header, body, signature] = valid.split('.');
    if (signature === undefined || signature.length < 2) {
      throw new Error('Access token signature is missing');
    }
    const flipped = signature[0] === 'A' ? 'B' : 'A';
    const tampered = `${header}.${body}.${flipped}${signature.slice(1)}`;
    const otherKey = await service(`${TEST_JWT_SECRET}-other-key`).sign(
      userId,
      familyId,
      new Date(),
    );

    await expect(jwt.verify(expired)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(jwt.verify(tampered)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(jwt.verify(otherKey)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects none, a different HMAC algorithm, and claims that are not UUIDs', async () => {
    const jwt = service();
    const key = new TextEncoder().encode(TEST_JWT_SECRET);
    const hs384 = await new SignJWT({ fam: familyId })
      .setProtectedHeader({ alg: 'HS384' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(key);
    const missingFamily = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(key);
    const badSubject = await new SignJWT({ fam: familyId })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('user-1')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(key);
    const header = Buffer.from(
      JSON.stringify({ alg: 'none', typ: 'JWT' }),
    ).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({
        sub: userId,
        fam: familyId,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 900,
      }),
    ).toString('base64url');

    await expect(jwt.verify(hs384)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(jwt.verify(missingFamily)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(jwt.verify(badSubject)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(jwt.verify(`${header}.${body}.`)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
