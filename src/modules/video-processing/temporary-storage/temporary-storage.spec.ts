import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TemporaryStorage,
  type DirectoryOps,
  type StatFsFn,
} from './temporary-storage.js';
import { WorkerError, WorkerErrorCode } from '../worker.errors.js';
import type { WorkerSettings } from '../worker.config.js';

function settings(root: string): WorkerSettings {
  return {
    env: {
      NODE_ENV: 'test',
      ffmpegPath: process.execPath,
      ffprobePath: process.execPath,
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

const JOB = '6f1c2a40-7b3e-4d5a-8c9f-123456789abc';

function linkStats(): Awaited<ReturnType<typeof lstat>> {
  return {
    isSymbolicLink: () => true,
    isDirectory: () => false,
  } as Awaited<ReturnType<typeof lstat>>;
}

function directoryStats(): Awaited<ReturnType<typeof lstat>> {
  return {
    isSymbolicLink: () => false,
    isDirectory: () => true,
  } as Awaited<ReturnType<typeof lstat>>;
}

describe('TemporaryStorage', () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root !== undefined) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it('creates server-owned names and cleans a missing attempt twice', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pv-temp-'));
    const storage = new TemporaryStorage(settings(root));
    const attempt = await storage.createAttempt(JOB, 2);
    expect(attempt.input.endsWith(`${path.sep}original.input`)).toBe(true);
    expect(attempt.rendition.endsWith(`${path.sep}rendition.mp4`)).toBe(true);
    expect(attempt.thumbnail.endsWith(`${path.sep}thumbnail.webp`)).toBe(true);
    expect(attempt.poster.endsWith(`${path.sep}poster.webp`)).toBe(true);
    expect(attempt.directory.includes(path.join(JOB, 'attempt-2'))).toBe(true);
    await writeFile(attempt.input, 'bytes');
    await storage.cleanupAttempt(JOB, 2);
    await storage.cleanupAttempt(JOB, 2);
    await expect(readFile(attempt.input)).rejects.toThrow();
  });

  it('rejects traversal, bad attempts, and deletion of the temp root', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pv-temp-'));
    const storage = new TemporaryStorage(settings(root));
    const sentinel = path.join(root, 'keep.txt');
    await writeFile(sentinel, 'keep');
    const rejected = [
      () => storage.createAttempt(`../${JOB}`, 1),
      () => storage.createAttempt(`${JOB}/../../windows`, 1),
      () => storage.createAttempt('..', 1),
      () => storage.createAttempt(JOB, 0),
      () => storage.createAttempt(JOB, -1),
      () => storage.createAttempt(JOB, 1.5),
      () => storage.createAttempt(JOB, 10_001),
      () => storage.cleanupAttempt('../..', 1),
    ];
    for (const call of rejected) {
      await expect(call()).rejects.toBeInstanceOf(WorkerError);
    }
    await expect(readFile(sentinel, 'utf8')).resolves.toBe('keep');
    expect(() => new TemporaryStorage(settings(path.parse(root as string).root))).toThrow(
      WorkerError,
    );
  });

  it('does not follow a link or a resolved path outside the temp root', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pv-temp-'));
    const outside = await mkdtemp(path.join(tmpdir(), 'pv-outside-'));
    try {
      const keep = path.join(outside, 'keep.txt');
      await writeFile(keep, 'keep');
      const created = await new TemporaryStorage(settings(root)).createAttempt(JOB, 1);
      const linked = path.join(created.directory, 'linked');
      const removed: string[] = [];
      const walked: string[] = [];
      const childLink: DirectoryOps = {
        lstat: async (target) => (target === linked ? linkStats() : lstat(target)),
        readlink: async (target) => (target === linked ? outside : readlink(target)),
        realpath: async (target) => {
          if (target === linked) {
            throw new Error('realpath followed a link');
          }
          return realpath(target);
        },
        readdir: async (target) => {
          walked.push(target);
          if (target === linked || target === outside) {
            throw new Error('readdir left the attempt');
          }
          const entries = await readdir(target);
          return target === created.directory ? [...entries, 'linked'] : entries;
        },
        rmdir: async (target) => {
          removed.push(`dir:${String(target)}`);
          if (target === linked || target === outside) {
            return;
          }
          await rmdir(target);
        },
        unlink: async (target) => {
          removed.push(`file:${String(target)}`);
          if (target === linked || target.startsWith(outside)) {
            return;
          }
          await unlink(target);
        },
      };
      await new TemporaryStorage(settings(root), undefined, childLink).cleanupAttempt(JOB, 1);
      expect(removed).toContain(`file:${linked}`);
      expect(walked).not.toContain(linked);
      expect(walked).not.toContain(outside);
      await expect(readFile(keep, 'utf8')).resolves.toBe('keep');

      const attemptDir = path.join(root as string, JOB, 'attempt-1');
      const removedAttempt: string[] = [];
      const attemptLink: DirectoryOps = {
        lstat: async (target) => (target === attemptDir ? linkStats() : lstat(target)),
        readlink: async () => outside,
        realpath: async () => {
          throw new Error('realpath followed a link');
        },
        readdir: async () => {
          throw new Error('readdir followed a link');
        },
        rmdir: async (target) => {
          removedAttempt.push(target);
        },
        unlink: async (target) => {
          removedAttempt.push(target);
        },
      };
      await new TemporaryStorage(settings(root), undefined, attemptLink).cleanupAttempt(
        JOB,
        1,
      );
      expect(removedAttempt).toEqual([attemptDir]);
      await expect(readFile(keep, 'utf8')).resolves.toBe('keep');

      const escaped: string[] = [];
      const escapeOps: DirectoryOps = {
        lstat: async () => directoryStats(),
        readlink: async () => {
          throw Object.assign(new Error('not a link'), { code: 'EINVAL' });
        },
        realpath: async () => outside,
        readdir: async () => {
          throw new Error('readdir followed an escaped path');
        },
        rmdir: async (target) => {
          escaped.push(target);
        },
        unlink: async (target) => {
          escaped.push(target);
        },
      };
      const escaping = new TemporaryStorage(settings(root), undefined, escapeOps);
      await expect(escaping.cleanupAttempt(JOB, 1)).rejects.toMatchObject({
        code: WorkerErrorCode.PATH_ESCAPE,
      });
      expect(escaped).toEqual([]);
      await expect(readFile(keep, 'utf8')).resolves.toBe('keep');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('reports insufficient space from statfs without deleting the root', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pv-temp-'));
    const sentinel = path.join(root, 'keep.txt');
    await writeFile(sentinel, 'keep');
    const statfsImpl = (async () => ({
      bavail: 1,
      bsize: 1,
    })) as unknown as StatFsFn;
    const storage = new TemporaryStorage(settings(root), statfsImpl);
    await expect(storage.assertInfrastructureDisk()).rejects.toMatchObject({
      code: WorkerErrorCode.INSUFFICIENT_DISK,
    });
    const real = new TemporaryStorage(settings(root));
    await expect(real.availableBytes()).resolves.toBeGreaterThan(0);
    await expect(readFile(sentinel, 'utf8')).resolves.toBe('keep');
    await mkdir(path.join(root, 'nested'), { recursive: true });
  });
});
