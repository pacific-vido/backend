import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../authenticated-user.js';
import { JwtAccessService } from '../services/jwt-access.service.js';
import { RefreshSessionService } from '../services/refresh-session.service.js';
import { OptionalJwtAuthGuard } from './optional-jwt-auth.guard.js';

const user: AuthenticatedUser = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  email: 'owner@example.com',
  displayName: 'Owner',
  globalRole: 'USER',
  emailVerified: true,
};

function contextFor(request: object): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as ExecutionContext;
}

describe('OptionalJwtAuthGuard', () => {
  it('treats a missing Authorization header as anonymous', async () => {
    const jwt = { verify: vi.fn() };
    const sessions = { findAuthenticatedUser: vi.fn() };
    const guard = new OptionalJwtAuthGuard(
      jwt as unknown as JwtAccessService,
      sessions as unknown as RefreshSessionService,
    );
    const request: { headers: { authorization?: string }; user?: AuthenticatedUser } =
      { headers: {} };
    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(request.user).toBeUndefined();
    expect(jwt.verify).not.toHaveBeenCalled();
  });

  it('does not downgrade a supplied invalid or disabled credential to anonymous', async () => {
    const jwt = {
      verify: vi.fn().mockRejectedValue(new UnauthorizedException()),
    };
    const sessions = { findAuthenticatedUser: vi.fn() };
    const guard = new OptionalJwtAuthGuard(
      jwt as unknown as JwtAccessService,
      sessions as unknown as RefreshSessionService,
    );
    await expect(
      guard.canActivate(
        contextFor({ headers: { authorization: 'Bearer expired' } }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    jwt.verify.mockResolvedValue({ sub: user.id, fam: user.id });
    sessions.findAuthenticatedUser.mockResolvedValue(undefined);
    await expect(
      guard.canActivate(
        contextFor({ headers: { authorization: 'Bearer still-valid-shape' } }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    await expect(
      guard.canActivate(contextFor({ headers: { authorization: 'Basic abc' } })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('loads the current user when the supplied access token is live', async () => {
    const jwt = {
      verify: vi.fn().mockResolvedValue({
        sub: user.id,
        fam: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
    };
    const sessions = {
      findAuthenticatedUser: vi.fn().mockResolvedValue(user),
    };
    const guard = new OptionalJwtAuthGuard(
      jwt as unknown as JwtAccessService,
      sessions as unknown as RefreshSessionService,
    );
    const request: { headers: { authorization?: string }; user?: AuthenticatedUser } =
      { headers: { authorization: 'Bearer live-token' } };
    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(request.user).toEqual(user);
  });
});
