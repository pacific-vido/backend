import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_GLOBAL_PREFIX } from '../../common/constants.js';
import { AppModule } from '../../app.module.js';
import { PrismaService } from '../../database/prisma.service.js';
import { StorageErrorCode } from './storage.errors.js';
import { StorageService } from './storage.service.js';

describe('StorageModule without R2 credentials', () => {
  let app: INestApplication;

  afterEach(async () => {
    await app.close();
  });

  it('starts the existing API and keeps storage calls local', async () => {
    const prisma = {
      $connect: vi.fn(),
      $disconnect: vi.fn(),
      $queryRaw: vi.fn(),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix(API_GLOBAL_PREFIX);
    await app.init();

    await request(app.getHttpServer())
      .get('/api/health')
      .expect(200)
      .expect({ status: 'ok' });

    const storage = app.get(StorageService);
    expect(storage.isEnabled()).toBe(false);
    await expect(
      storage.headObject({
        storageKey: 'videos/11111111-1111-4111-8111-111111111111/original/x',
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.NOT_CONFIGURED });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
