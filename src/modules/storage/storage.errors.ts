export const StorageErrorCode = {
  NOT_CONFIGURED: 'STORAGE_NOT_CONFIGURED',
  ACCESS_DENIED: 'STORAGE_ACCESS_DENIED',
  OBJECT_NOT_FOUND: 'STORAGE_OBJECT_NOT_FOUND',
  UPLOAD_NOT_FOUND: 'STORAGE_UPLOAD_NOT_FOUND',
  INVALID_REQUEST: 'STORAGE_INVALID_REQUEST',
  UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  OPERATION_UNCERTAIN: 'STORAGE_OPERATION_UNCERTAIN',
  CANCELLED: 'STORAGE_CANCELLED',
  PRECONDITION_FAILED: 'STORAGE_PRECONDITION_FAILED',
  PAGINATION_INCOMPLETE: 'STORAGE_PAGINATION_INCOMPLETE',
} as const;

export type StorageErrorCode =
  (typeof StorageErrorCode)[keyof typeof StorageErrorCode];

const MULTIPART_OPERATIONS = new Set([
  'createMultipartUpload',
  'listParts',
  'completeMultipartUpload',
  'abortMultipartUpload',
  'listMultipartUploads',
]);

const ACCESS_DENIED_NAMES = new Set([
  'AccessDenied',
  'Forbidden',
  'AllAccessDisabled',
  'AccountProblem',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'NotSignedUp',
]);

const INVALID_REQUEST_NAMES = new Set([
  'InvalidArgument',
  'InvalidPart',
  'InvalidPartOrder',
  'EntityTooSmall',
  'EntityTooLarge',
  'MalformedXML',
  'BadDigest',
  'InvalidRequest',
  'KeyTooLongError',
  'MethodNotAllowed',
  'InvalidURI',
  'AuthorizationHeaderMalformed',
  'MissingContentLength',
  'NotImplemented',
]);

const TRANSPORT_NAMES = new Set([
  'TimeoutError',
  'AbortError',
  'NetworkingError',
  'RequestAbortedError',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EPIPE',
]);

const TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  readonly operation: string;

  constructor(code: StorageErrorCode, operation: string) {
    super(`${operation} failed: ${code}`);
    this.name = 'StorageError';
    this.code = code;
    this.operation = operation;
  }
}

export function isStorageError(error: unknown): error is StorageError {
  return error instanceof StorageError;
}

interface FailureShape {
  name: string;
  status: number | undefined;
}

export function classifyStorageFailure(
  error: unknown,
  operation: string,
  kind: 'read' | 'mutation',
): StorageError {
  const failure = readFailure(error);
  if (failure.name === 'NoSuchUpload') {
    return new StorageError(StorageErrorCode.UPLOAD_NOT_FOUND, operation);
  }
  if (failure.name === 'NoSuchKey' || failure.name === 'NotFound') {
    return new StorageError(StorageErrorCode.OBJECT_NOT_FOUND, operation);
  }
  if (failure.status === 404) {
    const code = MULTIPART_OPERATIONS.has(operation)
      ? StorageErrorCode.UPLOAD_NOT_FOUND
      : StorageErrorCode.OBJECT_NOT_FOUND;
    return new StorageError(code, operation);
  }
  if (
    failure.status === 401 ||
    failure.status === 403 ||
    ACCESS_DENIED_NAMES.has(failure.name)
  ) {
    return new StorageError(StorageErrorCode.ACCESS_DENIED, operation);
  }
  if (
    failure.status === 412 ||
    failure.status === 409 ||
    failure.name === 'PreconditionFailed' ||
    failure.name === 'ConditionalRequestConflict'
  ) {
    return new StorageError(StorageErrorCode.PRECONDITION_FAILED, operation);
  }
  if (
    failure.status === 400 ||
    failure.status === 501 ||
    INVALID_REQUEST_NAMES.has(failure.name)
  ) {
    return new StorageError(StorageErrorCode.INVALID_REQUEST, operation);
  }
  if (kind === 'mutation') {
    return new StorageError(StorageErrorCode.OPERATION_UNCERTAIN, operation);
  }
  return new StorageError(StorageErrorCode.UNAVAILABLE, operation);
}

function readFailure(error: unknown): FailureShape {
  if (typeof error !== 'object' || error === null) {
    return { name: 'Error', status: undefined };
  }
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const name = typeof candidate.name === 'string' ? candidate.name : 'Error';
  const code = typeof candidate.code === 'string' ? candidate.code : undefined;
  const status =
    typeof candidate.$metadata?.httpStatusCode === 'number'
      ? candidate.$metadata.httpStatusCode
      : undefined;
  if (
    status === undefined &&
    (TRANSPORT_NAMES.has(name) ||
      (code !== undefined && TRANSPORT_CODES.has(code)))
  ) {
    return { name, status: undefined };
  }
  return { name, status };
}
