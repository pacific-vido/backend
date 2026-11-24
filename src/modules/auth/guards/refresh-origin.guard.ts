import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { allowedFrontendOrigin } from '../allowed-origin.js';
import { ORIGIN_REJECTED_MESSAGE } from '../session.constants.js';

@Injectable()
export class RefreshOriginGuard implements CanActivate {
  private readonly allowedOrigin: string;

  constructor(configService: ConfigService) {
    this.allowedOrigin = allowedFrontendOrigin(
      configService.getOrThrow<string>('FRONTEND_URL'),
    );
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || origin !== this.allowedOrigin) {
      throw new ForbiddenException(ORIGIN_REJECTED_MESSAGE);
    }
    return true;
  }
}
