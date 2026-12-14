import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_GLOBAL_PREFIX } from './common/constants.js';
import { configureHttp } from './configure-http.js';

@Controller('videos')
class VideosProbeController {
  @Get()
  list(): { ok: true } {
    return { ok: true };
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      load: [() => ({ FRONTEND_URL: 'http://localhost:3001/' })],
    }),
  ],
  controllers: [VideosProbeController],
})
class CorsProbeModule {}

describe('HTTP CORS', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [CorsProbeModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix(API_GLOBAL_PREFIX);
    configureHttp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('allows Idempotency-Key on preflight and keeps Authorization and Content-Type', async () => {
    const response = await request(app.getHttpServer())
      .options('/api/videos')
      .set('Origin', 'http://localhost:3001')
      .set('Access-Control-Request-Method', 'POST')
      .set(
        'Access-Control-Request-Headers',
        'authorization,content-type,idempotency-key',
      )
      .expect(204);

    const allowHeaders = String(response.headers['access-control-allow-headers']);
    expect(allowHeaders.toLowerCase()).toContain('authorization');
    expect(allowHeaders.toLowerCase()).toContain('content-type');
    expect(allowHeaders.toLowerCase()).toContain('idempotency-key');
    expect(response.headers['access-control-allow-origin']).toBe(
      'http://localhost:3001',
    );
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(allowHeaders).not.toContain('*');
    expect(response.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('does not reflect a foreign origin when credentials are enabled', async () => {
    const denied = await request(app.getHttpServer())
      .options('/api/videos')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'idempotency-key');

    expect(denied.headers['access-control-allow-origin']).toBe(
      'http://localhost:3001',
    );
    expect(denied.headers['access-control-allow-origin']).not.toBe(
      'https://evil.example',
    );
    expect(denied.headers['access-control-allow-origin']).not.toBe('*');
    expect(JSON.stringify(denied.headers)).not.toContain('*');

    const allowed = await request(app.getHttpServer())
      .get('/api/videos')
      .set('Origin', 'http://localhost:3001')
      .expect(200);
    expect(allowed.headers['access-control-allow-origin']).toBe(
      'http://localhost:3001',
    );
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
  });
});
