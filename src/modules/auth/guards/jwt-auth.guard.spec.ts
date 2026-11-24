import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ExecutionContext } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { PrismaService } from '../../../database/prisma.service.js';
import { InMemoryAuthDatabase } from '../../../../test/support/in-memory-auth-db.js';
import type { StoredUser } from '../../../../test/support/in-memory-auth-db.js';
import type { AuthenticatedUser } from '../authenticated-user.js';
import { AuthSessionService } from '../auth-session.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { PasswordService } from '../services/password.service.js';
import { JwtAccessService } from '../services/jwt-access.service.js';
import { AuthRateLimitService } from '../services/auth-rate-limit.service.js';
import { RefreshSessionService } from '../services/refresh-session.service.js';

const PASSWORD = 'StrongPassword123!';
const TEST_JWT_SECRET = 'test-jwt-signing-key-9f3c2a7b1e8d4c6f';

function jwtService(): JwtAccessService {
  return new JwtAccessService({
    getOrThrow: () => TEST_JWT_SECRET,
  } as ConfigService);
}

describe('JwtAuthGuard', () => {
  it('reads the current role from the database and rejects a disabled or revoked family', async () => {
    const database = new InMemoryAuthDatabase();
    const user: StoredUser = {
      id: randomUUID(),
      email: 'john@example.com',
      displayName: 'John Smith',
      passwordHash: 'stored-password-hash',
      globalRole: 'USER',
      emailVerifiedAt: new Date(),
      disabledAt: null,
    };
    database.users.push(user);
    const prisma = database.client as unknown as PrismaService;
    const sessions = new RefreshSessionService(prisma);
    const jwt = jwtService();
    const auth = new AuthSessionService(
      prisma,
      {
        verify: async (password: string, hash: string) =>
          password === PASSWORD && hash === user.passwordHash,
      } as unknown as PasswordService,
      sessions,
      jwt,
      new AuthRateLimitService(),
    );
    const guard = new JwtAuthGuard(jwt, sessions);
    const now = new Date();
    const loggedIn = await auth.login(
      { email: user.email, password: PASSWORD },
      '203.0.113.15',
      now,
    );
    const request: {
      headers: { authorization?: string };
      user?: AuthenticatedUser;
    } = {
      headers: { authorization: `Bearer ${loggedIn.response.accessToken}` },
    };

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(request.user?.globalRole).toBe('USER');
    expect(request.user).not.toHaveProperty('passwordHash');

    user.globalRole = 'MODERATOR';
    await guard.canActivate(contextFor(request));
    expect(request.user?.globalRole).toBe('MODERATOR');

    user.disabledAt = now;
    await expect(guard.canActivate(contextFor(request))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    user.disabledAt = null;
    const active = database.tokens.find((token) => token.usedAt === null);
    if (active) {
      active.revokedAt = now;
    }
    await expect(guard.canActivate(contextFor(request))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    if (active) {
      active.revokedAt = null;
      active.expiresAt = new Date(now.getTime() - 1000);
    }
    await expect(guard.canActivate(contextFor(request))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    const expiredAccess = await jwt.sign(
      user.id,
      active?.familyId ?? randomUUID(),
      new Date(now.getTime() - 16 * 60 * 1000),
    );
    request.headers.authorization = `Bearer ${expiredAccess}`;
    await expect(guard.canActivate(contextFor(request))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    request.headers.authorization = undefined;
    await expect(guard.canActivate(contextFor(request))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});

function contextFor(request: object): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as ExecutionContext;
}
