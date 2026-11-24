import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service.js';
import { ChangePasswordService } from './change-password.service.js';
import type { ChangePasswordResponse } from './change-password.service.js';
import type {
  EmailVerifiedResponse,
  RegistrationResponse,
  ResendVerificationResponse,
} from './auth.service.js';
import { AuthSessionService } from './auth-session.service.js';
import { PasswordResetService } from './password-reset.service.js';
import type {
  ForgotPasswordResponse,
  PasswordResetResponse,
} from './password-reset.service.js';
import type { LoginResponse, MeResponse } from './auth-session.service.js';
import { LOGGED_OUT_MESSAGE } from './auth-session.service.js';
import type { AuthenticatedUser } from './authenticated-user.js';
import { clientAddress } from './client-address.js';
import { CurrentUser } from './decorators/current-user.decorator.js';
import { ChangePasswordDto } from './dto/change-password.dto.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import { ResendVerificationDto } from './dto/resend-verification.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { VerifyEmailDto } from './dto/verify-email.dto.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { RefreshOriginGuard } from './guards/refresh-origin.guard.js';
import {
  appendRefreshCookie,
  clearRefreshCookie,
  readRefreshCookie,
} from './refresh-cookie.js';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly authSession: AuthSessionService,
    private readonly passwordReset: PasswordResetService,
    private readonly changePasswordService: ChangePasswordService,
    private readonly configService: ConfigService,
  ) {}

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  register(@Body() dto: RegisterDto): Promise<RegistrationResponse> {
    return this.authService.register(dto);
  }

  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  verifyEmail(@Body() dto: VerifyEmailDto): Promise<EmailVerifiedResponse> {
    return this.authService.verifyEmail(dto.token);
  }

  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  resendVerification(
    @Body() dto: ResendVerificationDto,
    @Req() request: Request,
  ): Promise<ResendVerificationResponse> {
    return this.authService.resendVerification(
      dto.email,
      clientAddress(request),
    );
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginResponse> {
    response.setHeader('Cache-Control', 'no-store');
    const result = await this.authSession.login(dto, clientAddress(request));
    appendRefreshCookie(response, result.refreshToken, this.nodeEnv());
    return result.response;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RefreshOriginGuard)
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginResponse> {
    response.setHeader('Cache-Control', 'no-store');
    const result = await this.authSession.refresh(
      readRefreshCookie(request.headers.cookie),
      clientAddress(request),
    );
    appendRefreshCookie(response, result.refreshToken, this.nodeEnv());
    return result.response;
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RefreshOriginGuard)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ message: string }> {
    response.setHeader('Cache-Control', 'no-store');
    try {
      await this.authSession.logout(readRefreshCookie(request.headers.cookie));
    } finally {
      clearRefreshCookie(response, this.nodeEnv());
    }
    return { message: LOGGED_OUT_MESSAGE };
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  forgotPassword(
    @Body() dto: ForgotPasswordDto,
    @Req() request: Request,
  ): Promise<ForgotPasswordResponse> {
    return this.passwordReset.forgotPassword(
      dto.email,
      clientAddress(request),
    );
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto): Promise<PasswordResetResponse> {
    return this.passwordReset.resetPassword(dto.token, dto.newPassword);
  }

  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async changePassword(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ChangePasswordDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ChangePasswordResponse> {
    response.setHeader('Cache-Control', 'no-store');
    const result = await this.changePasswordService.changePassword(
      user.id,
      dto.currentPassword,
      dto.newPassword,
    );
    clearRefreshCookie(response, this.nodeEnv());
    return result;
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) response: Response,
  ): MeResponse {
    response.setHeader('Cache-Control', 'no-store');
    return this.authSession.toProfile(user);
  }

  private nodeEnv(): string {
    return this.configService.getOrThrow<string>('NODE_ENV');
  }
}
