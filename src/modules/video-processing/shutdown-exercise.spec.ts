import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SECRET_ENV_NAMES } from './ffmpeg/process-runner.js';
import {
  assertCleanupPath,
  assertShutdownExercise,
  childEnvironHasSecret,
} from './shutdown-exercise.js';

describe('shutdown exercise', () => {
  it('signals only a separate process on a port that is not the worker', () => {
    expect(() =>
      assertShutdownExercise({
        port: 3099,
        workerPort: 3010,
        subjectPid: 20,
        callerPid: 10,
        externalPidRequested: false,
      }),
    ).not.toThrow();
    expect(() =>
      assertShutdownExercise({
        port: 3010,
        workerPort: 3010,
        subjectPid: 20,
        callerPid: 10,
        externalPidRequested: false,
      }),
    ).toThrow(/port belongs to the worker/);
    expect(() =>
      assertShutdownExercise({
        port: 3099,
        workerPort: 3010,
        subjectPid: 10,
        callerPid: 10,
        externalPidRequested: false,
      }),
    ).toThrow(/separate process/);
    expect(() =>
      assertShutdownExercise({
        port: 3099,
        workerPort: 3010,
        subjectPid: 20,
        callerPid: 10,
        externalPidRequested: true,
      }),
    ).toThrow(/external pid/);
  });

  it('does not clean the worker temp directory or a filesystem root', () => {
    expect(() => assertCleanupPath('C:\\temp\\exercise', 'C:\\temp\\worker')).not.toThrow();
    expect(() => assertCleanupPath('/tmp/pacificvido-sigterm-exercise', '/tmp/pacificvido-worker')).not.toThrow();
    expect(() => assertCleanupPath('/tmp/pacificvido-worker', '/tmp/pacificvido-worker')).toThrow(
      /worker temp directory/,
    );
    expect(() => assertCleanupPath('/', undefined)).toThrow(/filesystem root/);
  });

  it('detects secret names in a child environment without returning the values', () => {
    const clean = Buffer.from('TEMP=/tmp\0TMP=/tmp\0');
    const dirty = Buffer.from('TEMP=/tmp\0DATABASE_URL=postgresql://prod:canary@db.example/railway\0');
    expect(childEnvironHasSecret(clean)).toBe(false);
    expect(childEnvironHasSecret(dirty)).toBe(true);
    expect(SECRET_ENV_NAMES).toContain('WORKER_DATABASE_URL');
    expect(SECRET_ENV_NAMES).toContain('R2_SECRET_ACCESS_KEY');
  });

  it('does not accept an external pid in the exercise script', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../../worker-shutdown-check.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain('--subject');
    expect(source).toContain('external-pid');
    expect(source).not.toContain('pkill');
    expect(source).not.toContain('killall');
    const verify = await readFile(
      fileURLToPath(new URL('../../ffmpeg-runtime-verify.ts', import.meta.url)),
      'utf8',
    );
    expect(verify).not.toContain('queue-database');
    expect(verify).not.toContain('storage.service');
    expect(verify).not.toContain('generated/prisma');
    expect(verify).toContain('planEncode');
    expect(verify).toContain('ProcessRunner');
    expect(verify).toContain('MediaValidationService');
  });
});
