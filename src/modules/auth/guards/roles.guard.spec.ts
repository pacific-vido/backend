import 'reflect-metadata';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { GlobalRole } from '../../../generated/prisma/client.js';
import type { AuthenticatedUser } from '../authenticated-user.js';
import { ROLES_KEY, Roles } from '../decorators/roles.decorator.js';
import { RolesGuard } from './roles.guard.js';

@Roles(GlobalRole.MODERATOR, GlobalRole.SUPER_ADMIN)
class StaffController {
  inherited(this: void) {
    return undefined;
  }

  @Roles(GlobalRole.USER)
  userOnly(this: void) {
    return undefined;
  }
}

class OpenController {
  @Roles(GlobalRole.SUPER_ADMIN)
  adminOnly(this: void) {
    return undefined;
  }

  open(this: void) {
    return undefined;
  }
}

describe('RolesGuard', () => {
  const reflector = new Reflector();
  const guard = new RolesGuard(reflector);

  it('stores the role list on the handler', () => {
    expect(
      reflector.get(ROLES_KEY, OpenController.prototype.adminOnly),
    ).toEqual([GlobalRole.SUPER_ADMIN]);
    expect(
      reflector.get(ROLES_KEY, StaffController.prototype.inherited),
    ).toBeUndefined();
    expect(reflector.get(ROLES_KEY, StaffController)).toEqual([
      GlobalRole.MODERATOR,
      GlobalRole.SUPER_ADMIN,
    ]);
  });

  it('allows only an explicit role match', () => {
    expect(() =>
      guard.canActivate(
        contextFor(
          OpenController.prototype.adminOnly,
          OpenController,
          user(GlobalRole.USER),
        ),
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      guard.canActivate(
        contextFor(
          OpenController.prototype.adminOnly,
          OpenController,
          user(GlobalRole.MODERATOR),
        ),
      ),
    ).toThrow(ForbiddenException);
    expect(
      guard.canActivate(
        contextFor(
          OpenController.prototype.adminOnly,
          OpenController,
          user(GlobalRole.SUPER_ADMIN),
        ),
      ),
    ).toBe(true);
  });

  it('allows MODERATOR and SUPER_ADMIN when both are listed', () => {
    expect(
      guard.canActivate(
        contextFor(
          StaffController.prototype.inherited,
          StaffController,
          user(GlobalRole.MODERATOR),
        ),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(
        contextFor(
          StaffController.prototype.inherited,
          StaffController,
          user(GlobalRole.SUPER_ADMIN),
        ),
      ),
    ).toBe(true);
    expect(() =>
      guard.canActivate(
        contextFor(
          StaffController.prototype.inherited,
          StaffController,
          user(GlobalRole.USER),
        ),
      ),
    ).toThrow(ForbiddenException);
  });

  it('does not treat SUPER_ADMIN as an implicit member of a USER route', () => {
    expect(() =>
      guard.canActivate(
        contextFor(
          StaffController.prototype.userOnly,
          StaffController,
          user(GlobalRole.SUPER_ADMIN),
        ),
      ),
    ).toThrow(ForbiddenException);
    expect(
      guard.canActivate(
        contextFor(
          StaffController.prototype.userOnly,
          StaffController,
          user(GlobalRole.USER),
        ),
      ),
    ).toBe(true);
  });

  it('returns 401 when a restricted route has no authenticated user', () => {
    expect(() =>
      guard.canActivate(
        contextFor(
          OpenController.prototype.adminOnly,
          OpenController,
          undefined,
        ),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('lets handler metadata replace controller metadata', () => {
    expect(
      reflector.getAllAndOverride(ROLES_KEY, [
        StaffController.prototype.userOnly,
        StaffController,
      ]),
    ).toEqual([GlobalRole.USER]);
    expect(
      reflector.getAllAndOverride(ROLES_KEY, [
        StaffController.prototype.inherited,
        StaffController,
      ]),
    ).toEqual([GlobalRole.MODERATOR, GlobalRole.SUPER_ADMIN]);
  });

  it('does not restrict an authenticated user when no roles are set', () => {
    expect(
      guard.canActivate(
        contextFor(
          OpenController.prototype.open,
          OpenController,
          user(GlobalRole.USER),
        ),
      ),
    ).toBe(true);
  });

  it('ignores a role supplied in the request body', () => {
    const request = {
      user: user(GlobalRole.USER),
      body: { globalRole: GlobalRole.SUPER_ADMIN },
    };
    expect(() =>
      guard.canActivate(
        contextFor(
          OpenController.prototype.adminOnly,
          OpenController,
          request.user,
          request.body,
        ),
      ),
    ).toThrow(ForbiddenException);
  });
});

function user(globalRole: GlobalRole): AuthenticatedUser {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'john@example.com',
    displayName: 'John Smith',
    globalRole,
    emailVerified: true,
  };
}

function contextFor(
  handler: (...args: unknown[]) => unknown,
  controller: new (...args: unknown[]) => unknown,
  current: AuthenticatedUser | undefined,
  body?: unknown,
): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({
      getRequest: () => ({ user: current, body }),
    }),
  } as ExecutionContext;
}
