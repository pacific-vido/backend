import { Module } from '@nestjs/common';
import { EmailModule } from '../email/email.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { ChangePasswordService } from './change-password.service.js';
import { AuthSessionService } from './auth-session.service.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { OptionalJwtAuthGuard } from './guards/optional-jwt-auth.guard.js';
import { RefreshOriginGuard } from './guards/refresh-origin.guard.js';
import { RolesGuard } from './guards/roles.guard.js';
import { AuthRateLimitService } from './services/auth-rate-limit.service.js';
import { EmailVerificationTokenService } from './services/email-verification-token.service.js';
import { JwtAccessService } from './services/jwt-access.service.js';
import { PasswordResetService } from './password-reset.service.js';
import { PasswordService } from './services/password.service.js';
import { PasswordResetRateLimitService } from './services/password-reset-rate-limit.service.js';
import { PasswordResetTokenService } from './services/password-reset-token.service.js';
import { RefreshSessionService } from './services/refresh-session.service.js';
import { ResendRateLimitService } from './services/resend-rate-limit.service.js';

@Module({
  imports: [EmailModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthSessionService,
    ChangePasswordService,
    PasswordService,
    EmailVerificationTokenService,
    ResendRateLimitService,
    PasswordResetService,
    PasswordResetTokenService,
    PasswordResetRateLimitService,
    AuthRateLimitService,
    RefreshSessionService,
    JwtAccessService,
    JwtAuthGuard,
    OptionalJwtAuthGuard,
    RolesGuard,
    RefreshOriginGuard,
  ],
  exports: [
    PasswordService,
    EmailVerificationTokenService,
    JwtAccessService,
    RefreshSessionService,
    JwtAuthGuard,
    OptionalJwtAuthGuard,
    RolesGuard,
  ],
})
export class AuthModule {}
