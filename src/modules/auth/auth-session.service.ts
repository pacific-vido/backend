import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { GlobalRole } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { toGlobalRole, type AuthenticatedUser } from './authenticated-user.js';
import {
  isValidNormalizedEmail,
  isValidPassword,
  normalizeEmail,
} from './registration-policy.js';
import { PasswordService } from './services/password.service.js';
import { DUMMY_PASSWORD_HASH } from './services/password-timing.js';
import { JwtAccessService } from './services/jwt-access.service.js';
import {
  AuthRateLimitService,
} from './services/auth-rate-limit.service.js';
import { RefreshSessionService } from './services/refresh-session.service.js';
import { normalizeClientIp } from './services/resend-rate-limit.service.js';
import {
  ACCESS_TTL_SECONDS,
  AUTH_RATE_LIMIT_MESSAGE,
  EMAIL_NOT_VERIFIED_MESSAGE,
  INVALID_CREDENTIALS_MESSAGE,
} from './session.constants.js';

export {
  AUTH_RATE_LIMIT_MESSAGE,
  EMAIL_NOT_VERIFIED_MESSAGE,
  INVALID_CREDENTIALS_MESSAGE,
  LOGGED_OUT_MESSAGE,
} from './session.constants.js';

export interface LoginUser {
  id: string;
  email: string;
  displayName: string;
  globalRole: GlobalRole;
  emailVerified: boolean;
}

export interface LoginResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user: LoginUser;
}

export interface MeResponse extends LoginUser {
  avatar: null;
}

export interface SessionResult {
  response: LoginResponse;
  refreshToken: string;
}

interface CredentialInput {
  email: string;
  password: string;
}

@Injectable()
export class AuthSessionService {
  private readonly logger = new Logger(AuthSessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: RefreshSessionService,
    private readonly jwt: JwtAccessService,
    private readonly rateLimit: AuthRateLimitService,
  ) {}

  async login(
    input: CredentialInput,
    clientIp: string,
    now: Date = new Date(),
  ): Promise<SessionResult> {
    const email = normalizeEmail(input.email);
    if (!isValidNormalizedEmail(email)) {
      throw new BadRequestException('email is invalid');
    }
    if (!isValidPassword(input.password, email)) {
      throw new BadRequestException('password is invalid');
    }
    this.assertWithinRateLimit('login', clientIp, now);

    const user = await this.prisma.user.findUnique({ where: { email } });
    const passwordMatches = await this.passwordMatches(
      input.password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || !passwordMatches || user.disabledAt !== null) {
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }
    if (user.emailVerifiedAt === null) {
      throw new ForbiddenException(EMAIL_NOT_VERIFIED_MESSAGE);
    }
    const role = toGlobalRole(user.globalRole);
    if (!role) {
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    let issued: Awaited<ReturnType<RefreshSessionService['create']>>;
    try {
      issued = await this.sessions.create(user.id, now);
    } catch (error: unknown) {
      this.logger.error(`Refresh session was not stored (${errorName(error)})`);
      throw new InternalServerErrorException('Login could not be completed');
    }
    if (!issued) {
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    const accessToken = await this.jwt.sign(user.id, issued.familyId, now);
    return {
      refreshToken: issued.rawToken,
      response: {
        accessToken,
        tokenType: 'Bearer',
        expiresIn: ACCESS_TTL_SECONDS,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          globalRole: role,
          emailVerified: true,
        },
      },
    };
  }

  async refresh(
    rawToken: string | undefined,
    clientIp: string,
    now: Date = new Date(),
  ): Promise<SessionResult> {
    this.assertWithinRateLimit('refresh', clientIp, now);
    let rotation: Awaited<ReturnType<RefreshSessionService['rotate']>>;
    try {
      rotation = await this.sessions.rotate(rawToken, now);
    } catch (error: unknown) {
      this.logger.error(`Refresh rotation failed (${errorName(error)})`);
      throw new InternalServerErrorException('Session could not be refreshed');
    }
    if (rotation.status !== 'rotated') {
      throw new UnauthorizedException();
    }
    const role = toGlobalRole(rotation.user.globalRole);
    if (!role) {
      throw new UnauthorizedException();
    }
    const accessToken = await this.jwt.sign(
      rotation.user.id,
      rotation.familyId,
      now,
    );
    return {
      refreshToken: rotation.rawToken,
      response: {
        accessToken,
        tokenType: 'Bearer',
        expiresIn: ACCESS_TTL_SECONDS,
        user: {
          id: rotation.user.id,
          email: rotation.user.email,
          displayName: rotation.user.displayName,
          globalRole: role,
          emailVerified: rotation.user.emailVerifiedAt !== null,
        },
      },
    };
  }

  async logout(rawToken: string | undefined, now: Date = new Date()): Promise<void> {
    try {
      await this.sessions.revokePresented(rawToken, now);
    } catch (error: unknown) {
      this.logger.error(`Logout persistence failed (${errorName(error)})`);
      throw new InternalServerErrorException('Logout could not be completed');
    }
  }

  toProfile(user: AuthenticatedUser): MeResponse {
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      globalRole: user.globalRole,
      emailVerified: user.emailVerified,
      avatar: null,
    };
  }

  private assertWithinRateLimit(
    scope: 'login' | 'refresh',
    clientIp: string,
    now: Date,
  ): void {
    if (this.rateLimit.tryConsume(scope, normalizeClientIp(clientIp), now)) {
      return;
    }
    throw new HttpException(
      AUTH_RATE_LIMIT_MESSAGE,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private async passwordMatches(
    password: string,
    passwordHash: string,
  ): Promise<boolean> {
    try {
      return await this.passwords.verify(password, passwordHash);
    } catch (error: unknown) {
      this.logger.error(`Password verification failed (${errorName(error)})`);
      return false;
    }
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
