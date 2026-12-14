import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { API_GLOBAL_PREFIX } from './common/constants.js';
import { configureHttp } from './configure-http.js';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  configureHttp(app);
  app.enableShutdownHooks();
  app.setGlobalPrefix(API_GLOBAL_PREFIX);

  const configService = app.get(ConfigService);
  const port = Number(configService.getOrThrow<number>('PORT'));
  await app.listen(port, '0.0.0.0');
  Logger.log(`Listening on 0.0.0.0:${port}`, 'Bootstrap');
}

void bootstrap().catch((error: unknown) => {
  const message =
    error instanceof Error ? error.message : 'Application failed to start';
  const safeMessage = message
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-database-url]')
    .replace(/smtps?:\/\/\S+/gi, '[redacted-smtp-url]')
    .replace(/https?:\/\/\S*r2\.cloudflarestorage\.com\S*/gi, '[redacted-r2-url]')
    .replace(/X-Amz-Signature=[^&\s]+/gi, 'X-Amz-Signature=[redacted]')
    .replace(/X-Amz-Credential=[^&\s]+/gi, 'X-Amz-Credential=[redacted]');
  console.error(safeMessage);
  process.exit(1);
});
