import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { allowedFrontendOrigin } from './modules/auth/allowed-origin.js';

export function configureHttp(app: INestApplication): void {
  const frontendUrl = app.get(ConfigService).getOrThrow<string>('FRONTEND_URL');
  app.enableCors({
    origin: allowedFrontendOrigin(frontendUrl),
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
  });
}
