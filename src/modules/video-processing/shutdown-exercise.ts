import path from 'node:path';
import { DEFAULT_WORKER_PORT } from './worker.constants.js';
import { SECRET_ENV_NAMES } from './ffmpeg/process-runner.js';

export interface ShutdownExerciseTarget {
  port: number;
  workerPort: number;
  subjectPid: number;
  callerPid: number;
  externalPidRequested: boolean;
}

/**
 * The exercise may signal only a process it spawned, on a port that is not
 * the running worker. It does not accept a pid from the command line.
 */
export function assertShutdownExercise(input: ShutdownExerciseTarget): void {
  if (input.externalPidRequested) {
    throw new Error('Refusing shutdown exercise: an external pid is not accepted');
  }
  if (input.port === input.workerPort || input.port === DEFAULT_WORKER_PORT) {
    throw new Error('Refusing shutdown exercise: port belongs to the worker');
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new Error('Refusing shutdown exercise: port is invalid');
  }
  if (input.subjectPid <= 0 || input.subjectPid === input.callerPid) {
    throw new Error('Refusing shutdown exercise: target is not a separate process');
  }
}

export function assertCleanupPath(target: string, workerTemp: string | undefined): void {
  const resolved = path.resolve(target);
  if (resolved === path.parse(resolved).root) {
    throw new Error('Refusing shutdown exercise: cleanup target is a filesystem root');
  }
  if (
    workerTemp !== undefined &&
    workerTemp.length > 0 &&
    path.resolve(workerTemp) === resolved
  ) {
    throw new Error('Refusing shutdown exercise: cleanup target is the worker temp directory');
  }
}

export function childEnvironHasSecret(environ: Buffer): boolean {
  const text = environ.toString('utf8');
  return SECRET_ENV_NAMES.some((name) => text.includes(`${name}=`));
}
