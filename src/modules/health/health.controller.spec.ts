import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_GLOBAL_PREFIX } from '../../common/constants.js';
import { PrismaService } from '../../database/prisma.service.js';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';

describe('Health endpoints', () => {
  let app: INestApplication;
  const prisma = {
    $queryRaw: vi.fn(),
  };

  beforeEach(async () => {
    prisma.$queryRaw.mockReset();

    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [HealthService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix(API_GLOBAL_PREFIX);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /api/health returns 200 without checking the database', async () => {
    await request(app.getHttpServer())
      .get('/api/health')
      .expect(200)
      .expect({ status: 'ok' });

    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('GET /api/health/db returns 200 when SELECT 1 succeeds', async () => {
    prisma.$queryRaw.mockResolvedValue([{ result: 1 }]);

    await request(app.getHttpServer())
      .get('/api/health/db')
      .expect(200)
      .expect({ status: 'ok', database: 'up' });

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('GET /api/health/db returns 503 and hides connection details', async () => {
    prisma.$queryRaw.mockRejectedValue(
      new Error(
        'password authentication failed for postgresql://app:super-secret@db.internal:5432/pacificvido',
      ),
    );

    const response = await request(app.getHttpServer())
      .get('/api/health/db')
      .expect(503);

    expect(response.body).toEqual({
      status: 'error',
      database: 'unavailable',
    });
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('postgresql://');
    expect(serialized).not.toContain('password authentication');
  });
});
