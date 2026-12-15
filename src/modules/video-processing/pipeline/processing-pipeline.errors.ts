import { isStorageError, StorageErrorCode } from '../../storage/storage.errors.js';
import { isWorkerError, WorkerErrorCode } from '../worker.errors.js';
import type { ProcessorOutcome } from '../queue/processing-queue.types.js';

export type PipelineFailureKind =
  | 'permanent'
  | 'retryable'
  | 'lost'
  | 'uncertain'
  | 'cancel';

/**
 * Safe processing failure. The message is a code. Stderr, SQL, and SDK
 * text stay off this object.
 */
export class PipelineError extends Error {
  readonly failure: PipelineFailureKind;
  readonly errorCode: string;

  constructor(failure: PipelineFailureKind, errorCode: string) {
    super(errorCode);
    this.name = 'PipelineError';
    this.failure = failure;
    this.errorCode = errorCode;
  }
}

export function isPipelineError(error: unknown): error is PipelineError {
  return error instanceof PipelineError;
}

export function outcomeFromPipelineError(
  error: PipelineError,
): ProcessorOutcome {
  if (error.failure === 'permanent') {
    return { kind: 'PERMANENT_FAILURE', errorCode: error.errorCode };
  }
  if (error.failure === 'cancel') {
    return { kind: 'CANCEL' };
  }
  if (error.failure === 'lost') {
    return { kind: 'LOST' };
  }
  if (error.failure === 'uncertain') {
    return { kind: 'UNCERTAIN' };
  }
  return { kind: 'RETRY', errorCode: error.errorCode };
}

export function classifyProcessingError(
  error: unknown,
  signalAborted: boolean,
): ProcessorOutcome {
  if (signalAborted) {
    return { kind: 'LOST' };
  }
  if (isPipelineError(error)) {
    return outcomeFromPipelineError(error);
  }
  if (isWorkerError(error)) {
    return classifyWorkerError(error.code, signalAborted);
  }
  if (isStorageError(error)) {
    if (
      error.code === StorageErrorCode.CANCELLED ||
      signalAborted
    ) {
      return { kind: 'LOST' };
    }
    if (error.code === StorageErrorCode.OPERATION_UNCERTAIN) {
      return { kind: 'UNCERTAIN' };
    }
    return { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' };
  }
  return { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' };
}

function classifyWorkerError(
  code: WorkerErrorCode,
  signalAborted: boolean,
): ProcessorOutcome {
  if (code === WorkerErrorCode.PROCESS_CANCELLED || signalAborted) {
    return { kind: 'LOST' };
  }
  if (code === WorkerErrorCode.INPUT_TOO_LONG) {
    return { kind: 'PERMANENT_FAILURE', errorCode: 'MEDIA_DURATION_EXCEEDED' };
  }
  if (code === WorkerErrorCode.INPUT_RESOLUTION) {
    return { kind: 'PERMANENT_FAILURE', errorCode: 'MEDIA_RESOLUTION_EXCEEDED' };
  }
  if (
    code === WorkerErrorCode.INPUT_INVALID ||
    code === WorkerErrorCode.INPUT_PROTOCOL ||
    code === WorkerErrorCode.INPUT_TOO_LARGE
  ) {
    return { kind: 'PERMANENT_FAILURE', errorCode: 'MEDIA_UNREADABLE' };
  }
  return { kind: 'RETRY', errorCode: 'PROCESSING_TEMPORARY' };
}
