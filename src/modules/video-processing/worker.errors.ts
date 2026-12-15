export const WorkerErrorCode = {
  INVALID_CONFIG: 'WORKER_INVALID_CONFIG',
  INVALID_JOB_ID: 'WORKER_INVALID_JOB_ID',
  INVALID_ATTEMPT: 'WORKER_INVALID_ATTEMPT',
  PATH_ESCAPE: 'WORKER_PATH_ESCAPE',
  TEMP_ROOT_FORBIDDEN: 'WORKER_TEMP_ROOT_FORBIDDEN',
  INSUFFICIENT_DISK: 'WORKER_INSUFFICIENT_DISK',
  PROCESS_SPAWN_FAILED: 'WORKER_PROCESS_SPAWN_FAILED',
  PROCESS_FAILED: 'WORKER_PROCESS_FAILED',
  PROCESS_TIMEOUT: 'WORKER_PROCESS_TIMEOUT',
  PROCESS_CANCELLED: 'WORKER_PROCESS_CANCELLED',
  PROCESS_ARGUMENTS: 'WORKER_PROCESS_ARGUMENTS',
  INPUT_TOO_LARGE: 'WORKER_INPUT_TOO_LARGE',
  INPUT_TOO_LONG: 'WORKER_INPUT_TOO_LONG',
  INPUT_RESOLUTION: 'WORKER_INPUT_RESOLUTION',
  INPUT_INVALID: 'WORKER_INPUT_INVALID',
  INPUT_PROTOCOL: 'WORKER_INPUT_PROTOCOL',
  CAPABILITY: 'WORKER_CAPABILITY',
} as const;

export type WorkerErrorCode =
  (typeof WorkerErrorCode)[keyof typeof WorkerErrorCode];

/**
 * Safe to surface later. The message is the code. Stderr, paths, and
 * command arguments stay off this object.
 */
export class WorkerError extends Error {
  readonly code: WorkerErrorCode;

  constructor(code: WorkerErrorCode) {
    super(code);
    this.name = 'WorkerError';
    this.code = code;
  }
}

export function isWorkerError(error: unknown): error is WorkerError {
  return error instanceof WorkerError;
}
