import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessRunner } from './ffmpeg/process-runner.js';
import { WorkerModule } from './video-processing.module.js';
import { PROCESSING_QUEUE_ENABLED } from './worker.constants.js';

const fixture = fileURLToPath(
  new URL('./ffmpeg/fixtures/child-fixture.mjs', import.meta.url),
);
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function productionSources(): Promise<string[]> {
  const root = fileURLToPath(new URL('./', import.meta.url));
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.spec.ts') &&
        !entry.name.endsWith('.ffmpeg.spec.ts')
      ) {
        files.push(full);
      }
    }
  };
  await walk(root);
  files.push(fileURLToPath(new URL('../../worker.ts', import.meta.url)));
  return files;
}

describe('Worker boundaries', () => {
  it('does not import the API, Prisma, or the upload sweeper', async () => {
    const moduleSource = await readFile(
      fileURLToPath(new URL('./video-processing.module.ts', import.meta.url)),
      'utf8',
    );
    expect(moduleSource).toContain('ConfigModule');
    expect(moduleSource).not.toContain('AppModule');
    expect(moduleSource).not.toContain('DatabaseModule');
    expect(moduleSource).not.toContain('AuthModule');
    expect(moduleSource).not.toContain('RoomsModule');
    expect(moduleSource).not.toContain('VideosModule');
    expect(moduleSource).toContain('static forRoot');
    const appSource = await readFile(
      fileURLToPath(new URL('../../app.module.ts', import.meta.url)),
      'utf8',
    );
    expect(appSource).not.toContain('WorkerModule');
    expect(PROCESSING_QUEUE_ENABLED).toBe(false);
    const root = fileURLToPath(new URL('./', import.meta.url));
    for (const file of await productionSources()) {
      const source = await readFile(file, 'utf8');
      const normalized = path.relative(root, file).split(path.sep).join('/');
      expect(source).not.toContain('PrismaService');
      expect(source).not.toContain('DatabaseModule');
      expect(source).not.toContain('UploadSweeper');
      expect(source).not.toContain('setInterval');
      expect(source).not.toContain('AppModule');
      expect(source).not.toContain('VideosModule');
      expect(source).not.toContain('AuthModule');
      expect(source).not.toContain('RoomsModule');
      if (!normalized.startsWith('queue/')) {
        expect(source).not.toContain('generated/prisma');
      }
    }
  });
});

describe('Worker lifecycle', () => {
  const previous = new Map<string, string | undefined>();
  let directory: string | undefined;

  afterEach(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    previous.clear();
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
      directory = undefined;
    }
  });

  it(
    'boots apart from the API, does not claim jobs, and stops child processes',
    async () => {
      vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      directory = await mkdtemp(path.join(tmpdir(), 'pv-worker-life-'));
      const port = 20000 + Math.floor(Math.random() * 20000);
      const values: Record<string, string> = {
        NODE_ENV: 'test',
        FFMPEG_PATH: process.execPath,
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: directory,
        WORKER_PORT: String(port),
        WORKER_LISTEN_HOST: '127.0.0.1',
      };
      for (const [key, value] of Object.entries(values)) {
        previous.set(key, process.env[key]);
        process.env[key] = value;
      }

      const app = await NestFactory.create(WorkerModule.forRoot(), {
        logger: false,
        abortOnError: false,
      });
      app.enableShutdownHooks();
      await app.listen(port, '127.0.0.1');
      try {
        await request(app.getHttpServer()).get('/live').expect(200).expect({ live: true });
        const ready = await request(app.getHttpServer()).get('/ready').expect(503);
        expect(ready.body).toEqual({
          infrastructureReady: false,
          processingReady: false,
        });
        expect(JSON.stringify(ready.body)).not.toContain(directory);
        await request(app.getHttpServer()).get('/api/health').expect(404);

        const runner = app.get(ProcessRunner);
        await copyFile(fixture, path.join(directory, 'child-fixture.mjs'));
        let pid = 0;
        const pending = runner
          .run({
            executable: 'ffmpeg',
            args: ['child-fixture.mjs', 'sleep'],
            cwd: directory,
            timeoutMs: 30_000,
            onSpawn: (childPid) => {
              pid = childPid;
            },
          })
          .then(
            () => null,
            (error: unknown) => error,
          );
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(pid).not.toBe(0);
        expect(runner.activeCount).toBe(1);
        await app.close();
        await pending;
        expect(runner.activeCount).toBe(0);
        expect(isAlive(pid)).toBe(false);
      } finally {
        await app.close().catch(() => undefined);
      }
    },
    20_000,
  );
});