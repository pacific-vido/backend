import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../authenticated-user.js';
import { JwtAccessService } from '../services/jwt-access.service.js';
import { RefreshSessionService } from '../services/refresh-session.service.js';

type AuthenticatedRequest = Request & { user?: AuthenticatedUser };

/**
 * Direct playback may be anonymous. A missing Authorization header is the
 * only anonymous case. Any supplied credential that is malformed, expired,
 * revoked, or belongs to a disabled account is HTTP 401 and is not treated
 * as an anonymous viewer.
 */
@Injectable()
export class OptionalJwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtAccessService,
    private readonly sessions: RefreshSessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization;
    if (header === undefined) {
      request.user = undefined;
      return true;
    }
    const token = bearerToken(header);
    if (token === undefined) {
      throw new UnauthorizedException();
    }
    const claims = await this.jwt.verify(token);
    const user = await this.sessions.findAuthenticatedUser(
      claims.sub,
      claims.fam,
      new Date(),
    );
    if (!user) {
      throw new UnauthorizedException();
    }
    request.user = user;
    return true;
  }
}

function bearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') {
    return undefined;
  }
  const [scheme, value, extra] = header.split(' ');
  if (scheme !== 'Bearer' || value === undefined || value.length === 0) {
    return undefined;
  }
  if (extra !== undefined) {
    return undefined;
  }
  return value;
}
