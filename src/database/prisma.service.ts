import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import {
  assertUtcSession,
  readSessionTimezone,
  utcPoolConfig,
} from './utc-session.js';

const CONNECTION_TIMEOUT_MS = 5_000;

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor(configService: ConfigService) {
    const connectionString = configService.getOrThrow<string>('DATABASE_URL');
    const adapter = new PrismaPg(
      utcPoolConfig(connectionString, {
        connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      }),
    );
    super({ adapter });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.$connect();
    } catch (error: unknown) {
      const name = error instanceof Error ? error.name : 'Error';
      this.logger.error(`Database connection failed during startup (${name})`);
      return;
    }
    await assertUtcSession(() => readSessionTimezone(this));
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.$disconnect();
    } catch (error: unknown) {
      const name = error instanceof Error ? error.name : 'Error';
      this.logger.error(`Database disconnect failed (${name})`);
    }
  }
}
