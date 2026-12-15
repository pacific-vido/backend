import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateEnv } from '../../config/env.validation.js';
import { validateWorkerEnv } from './worker.config.js';

const apiConfig = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/pacificvido_test',
  FRONTEND_URL: 'http://localhost:3001/',
  EMAIL_FROM: 'noreply@example.com',
  EMAIL_PROVIDER: 'log',
  JWT_SECRET: 'test-jwt-signing-key-9f3c2a7b1e8d4c6f',
};

describe('validateWorkerEnv', () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
      directory = undefined;
    }
  });

  it('applies the preliminary defaults and ignores API secrets', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'pv-worker-config-'));
    const result = validateWorkerEnv({
      NODE_ENV: 'test',
      FFMPEG_PATH: process.execPath,
      FFPROBE_PATH: process.execPath,
      VIDEO_TEMP_DIR: directory,
      DATABASE_URL: 'postgresql://prod:secret@db.example/railway',
      JWT_SECRET: 'super-secret-value-should-not-leak',
      R2_SECRET_ACCESS_KEY: 'secret-access-key-value',
      PORT: '3000',
    });

    expect(result.port).toBe(3010);
    expect(result.listenHost).toBe('127.0.0.1');
    expect(result.concurrency).toBe(1);
    expect(result.leaseSeconds).toBe(60);
    expect(result.heartbeatSeconds).toBe(20);
    expect(result.maxAttempts).toBe(3);
    expect(result.pollIntervalMs).toBe(1000);
    expect(result.ffmpegThreads).toBe(2);
    expect(result).not.toHaveProperty('DATABASE_URL');
    expect(result).not.toHaveProperty('JWT_SECRET');
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('railway');
  });

  it('rejects a relative executable, a missing file, and a directory', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'pv-worker-config-'));
    expect(() =>
      validateWorkerEnv({
        NODE_ENV: 'test',
        FFMPEG_PATH: 'ffmpeg',
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: directory,
      }),
    ).toThrow(/FFMPEG_PATH/);
    expect(() =>
      validateWorkerEnv({
        NODE_ENV: 'test',
        FFMPEG_PATH: path.join(directory as string, 'missing.exe'),
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: directory,
      }),
    ).toThrow(/FFMPEG_PATH/);
    expect(() =>
      validateWorkerEnv({
        NODE_ENV: 'test',
        FFMPEG_PATH: directory,
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: directory,
      }),
    ).toThrow(/FFMPEG_PATH/);
  });

  it('rejects a filesystem root and concurrency above one', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'pv-worker-config-'));
    const root = path.parse(directory).root;
    expect(() =>
      validateWorkerEnv({
        NODE_ENV: 'test',
        FFMPEG_PATH: process.execPath,
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: root,
      }),
    ).toThrow(/VIDEO_TEMP_DIR/);
    expect(() =>
      validateWorkerEnv({
        NODE_ENV: 'test',
        FFMPEG_PATH: process.execPath,
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: directory,
        WORKER_CONCURRENCY: '2',
      }),
    ).toThrow(/WORKER_CONCURRENCY/);
    expect(() =>
      validateWorkerEnv({
        NODE_ENV: 'test',
        FFMPEG_PATH: process.execPath,
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: directory,
        WORKER_HEARTBEAT_SECONDS: '60',
        WORKER_LEASE_SECONDS: '60',
      }),
    ).toThrow(/WORKER_HEARTBEAT_SECONDS/);
    expect(() =>
      validateWorkerEnv({
        NODE_ENV: 'test',
        FFMPEG_PATH: process.execPath,
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: directory,
        WORKER_SHUTDOWN_TIMEOUT_SECONDS: '30',
        RAILWAY_DEPLOYMENT_DRAINING_SECONDS: '30',
      }),
    ).toThrow(/DRAINING/);
    expect(() =>
      validateWorkerEnv({
        NODE_ENV: 'test',
        FFMPEG_PATH: process.execPath,
        FFPROBE_PATH: process.execPath,
        VIDEO_TEMP_DIR: directory,
        FFMPEG_THREADS: '32',
      }),
    ).toThrow(/FFMPEG_THREADS/);
  });

  it('does not change API environment validation', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'pv-worker-config-'));
    mkdirSync(directory, { recursive: true });
    const withoutWorker = validateEnv(apiConfig);
    const withWorker = validateEnv({
      ...apiConfig,
      FFMPEG_PATH: process.execPath,
      FFPROBE_PATH: process.execPath,
      VIDEO_TEMP_DIR: directory,
      WORKER_PORT: '3010',
      WORKER_CONCURRENCY: '1',
    });
    expect(withWorker).toEqual(withoutWorker);
    expect(withWorker).not.toHaveProperty('ffmpegPath');
  });
});
