import { spawn, type SpawnOptions } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildChildEnv, ProcessRunner } from './process-runner.js';
import { WorkerError, WorkerErrorCode } from '../worker.errors.js';
import type { WorkerSettings } from '../worker.config.js';

const fixture = fileURLToPath(
  new URL('./fixtures/child-fixture.mjs', import.meta.url),
);

function settings(root: string, ffmpeg = process.execPath): WorkerSettings {
  return {
    env: {
      NODE_ENV: 'test',
      ffmpegPath: ffmpeg,
      ffprobePath: ffmpeg,
      videoTempDir: root,
      port: 3010,
      listenHost: '127.0.0.1',
      concurrency: 1,
      leaseSeconds: 60,
      heartbeatSeconds: 20,
      maxAttempts: 3,
      shutdownTimeoutSeconds: 30,
      probeTimeoutSeconds: 60,
      encodeTimeoutSeconds: 7200,
    },
  } as WorkerSettings;
}

async function waitUntil(check: () => Promise<boolean> | boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('condition was not met');
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

async function removeTree(directory: string): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error: unknown) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? error.code
          : undefined;
      if ((code !== 'EBUSY' && code !== 'EPERM') || Date.now() - started > 5_000) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('ProcessRunner', () => {
  let root: string | undefined;
  const previous = {
    DATABASE_URL: process.env.DATABASE_URL,
    WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL,
    JWT_SECRET: process.env.JWT_SECRET,
    R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
  };

  afterEach(async () => {
    restoreEnv('DATABASE_URL', previous.DATABASE_URL);
    restoreEnv('WORKER_DATABASE_URL', previous.WORKER_DATABASE_URL);
    restoreEnv('JWT_SECRET', previous.JWT_SECRET);
    restoreEnv('R2_SECRET_ACCESS_KEY', previous.R2_SECRET_ACCESS_KEY);
    if (root !== undefined) {
      await removeTree(root);
      root = undefined;
    }
  });

  it('spawns without a shell and hides secrets from the child', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pv-run-'));
    await copyFile(fixture, path.join(root, 'child-fixture.mjs'));
    process.env.DATABASE_URL = 'postgresql://prod:canary-db@db.example/railway';
    process.env.WORKER_DATABASE_URL = 'postgresql://prod:canary-worker@db.example/railway';
    process.env.JWT_SECRET = 'canary-jwt-secret';
    process.env.R2_SECRET_ACCESS_KEY = 'canary-r2-secret';
    let observed: SpawnOptions | undefined;
    const spawnImpl: typeof spawn = ((
      command: string,
      args: readonly string[],
      options: SpawnOptions,
    ) => {
      observed = options;
      return spawn(command, args, options);
    }) as typeof spawn;
    const runner = new ProcessRunner(settings(root), { spawnImpl });
    const result = await runner.run({
      executable: 'ffmpeg',
      args: ['child-fixture.mjs', 'env'],
      cwd: root,
      timeoutMs: 5_000,
    });
    expect(observed?.shell).toBe(false);
    expect(observed?.detached).toBe(process.platform !== 'win32');
    expect(observed?.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    expect(observed?.env).not.toHaveProperty('DATABASE_URL');
    expect(observed?.env).not.toHaveProperty('WORKER_DATABASE_URL');
    expect(observed?.env).not.toHaveProperty('JWT_SECRET');
    expect(observed?.env).not.toHaveProperty('R2_SECRET_ACCESS_KEY');
    expect(result.stdout).not.toContain('canary-db');
    expect(result.stdout).not.toContain('canary-jwt-secret');
    expect(result.stdout).not.toContain('canary-r2-secret');
    expect(result.stdout.split('\n')).not.toContain('DATABASE_URL');
    expect(buildChildEnv(root).PATH).toBeUndefined();
  }, 20_000);

  it('bounds stdout and reports a non-zero exit without the stderr text', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pv-run-'));
    await copyFile(fixture, path.join(root, 'child-fixture.mjs'));
    const runner = new ProcessRunner(settings(root), {
      outputLimitBytes: 4_096,
    });
    const bounded = await runner.run({
      executable: 'ffmpeg',
      args: ['child-fixture.mjs', 'spam'],
      cwd: root,
      timeoutMs: 5_000,
    });
    expect(bounded.stdoutTruncated).toBe(true);
    expect(bounded.stdout.length).toBeLessThanOrEqual(4_096);
    await expect(
      runner.run({
        executable: 'ffmpeg',
        args: ['child-fixture.mjs', 'fail'],
        cwd: root,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({
      code: WorkerErrorCode.PROCESS_FAILED,
      message: WorkerErrorCode.PROCESS_FAILED,
    });
  }, 15_000);

  it('stops a process on timeout and on AbortSignal', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pv-run-'));
    await copyFile(fixture, path.join(root, 'child-fixture.mjs'));
    const runner = new ProcessRunner(settings(root), { gracePeriodMs: 200 });
    let timedOutPid = 0;
    await expect(
      runner.run({
        executable: 'ffmpeg',
        args: ['child-fixture.mjs', 'sleep'],
        cwd: root,
        timeoutMs: 300,
        onSpawn: (pid) => {
          timedOutPid = pid;
        },
      }),
    ).rejects.toMatchObject({ code: WorkerErrorCode.PROCESS_TIMEOUT });
    await waitUntil(() => !isAlive(timedOutPid));

    const controller = new AbortController();
    let abortedPid = 0;
    const pending = runner.run({
      executable: 'ffmpeg',
      args: ['child-fixture.mjs', 'sleep'],
      cwd: root,
      timeoutMs: 10_000,
      signal: controller.signal,
      onSpawn: (pid) => {
        abortedPid = pid;
      },
    });
    await waitUntil(() => abortedPid !== 0);
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: WorkerErrorCode.PROCESS_CANCELLED,
    });
    await waitUntil(() => !isAlive(abortedPid));
    expect(runner.activeCount).toBe(0);
  });

  it('kills the child tree on shutdown and rejects unsafe arguments before spawn', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pv-run-'));
    await copyFile(fixture, path.join(root, 'child-fixture.mjs'));
    const runner = new ProcessRunner(settings(root), { gracePeriodMs: 200 });
    let parentPid = 0;
    const pending = runner
      .run({
        executable: 'ffmpeg',
        args: ['child-fixture.mjs', 'tree'],
        cwd: root,
        timeoutMs: 10_000,
        onSpawn: (pid) => {
          parentPid = pid;
        },
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    const pidFile = path.join(root, 'grandchild.pid');
    await waitUntil(async () => {
      try {
        await readFile(pidFile, 'utf8');
        return true;
      } catch {
        return false;
      }
    });
    const grandchildPid = Number(await readFile(pidFile, 'utf8'));
    await runner.stopAll();
    await expect(pending).resolves.toBeInstanceOf(WorkerError);
    await waitUntil(() => !isAlive(parentPid) && !isAlive(grandchildPid));
    expect(runner.activeCount).toBe(0);

    await expect(
      runner.run({
        executable: 'ffmpeg',
        args: ['-i', 'http://example.com/video.mp4'],
        cwd: root,
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ code: WorkerErrorCode.PROCESS_ARGUMENTS });
    await expect(
      new ProcessRunner(settings(root, path.join(root, 'missing.exe'))).run({
        executable: 'ffmpeg',
        args: ['-version'],
        cwd: root,
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ code: WorkerErrorCode.PROCESS_SPAWN_FAILED });
  });
});
