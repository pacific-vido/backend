import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../../generated/prisma/client.js';

const CONNECTION_TIMEOUT_MS = 5_000;

export const WORKER_DATABASE_URL = Symbol('WORKER_DATABASE_URL');

@Injectable()
export class QueueDatabase
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(QueueDatabase.name);

  constructor(connectionString: string) {
    const adapter = new PrismaPg({
      connectionString,
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    });
    super({ adapter });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.$connect();
    } catch (error: unknown) {
      const name = error instanceof Error ? error.name : 'Error';
      this.logger.error(`Database connection failed during startup (${name})`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.$disconnect();
    } catch (error: unknown) {
      const name = error instanceof Error ? error.name : 'Error';
      this.logger.error(`Database disconnect failed (${name})`);
    }
  }

  async ping(): Promise<boolean> {
    try {
      await this.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }
}
