import {
  ACTIVE_UPLOAD_STATUSES,
  MAX_PART_BYTES,
  MAX_PART_COUNT,
  MIN_MULTIPART_PART_BYTES,
  ORIGINAL_BYTE_LIMIT,
  TERMINAL_UPLOAD_STATUSES,
  UPLOAD_ERROR_STATUSES,
  UPLOAD_OPERATION_STATUSES,
  UPLOAD_STATUSES_REQUIRING_UPLOAD_ID,
  isDeclaredVideoMime,
  isErrorCode,
  isSha256Hex,
  isUploadStorageKey,
} from './limits.js';

export type UploadSessionStatus =
  | (typeof ACTIVE_UPLOAD_STATUSES)[number]
  | (typeof TERMINAL_UPLOAD_STATUSES)[number];

const TRANSITIONS: Record<UploadSessionStatus, readonly UploadSessionStatus[]> =
  {
    INITIALIZING: ['OPEN', 'FAILED'],
    OPEN: ['COMPLETING', 'ABORTING', 'EXPIRED'],
    // OPEN is a recovery when a complete attempt stops before any R2 complete.
    COMPLETING: ['COMPLETED', 'FAILED', 'OPEN'],
    ABORTING: ['ABORTED', 'FAILED'],
    COMPLETED: [],
    ABORTED: [],
    EXPIRED: [],
    FAILED: [],
  };

export type UploadSessionDraft = {
  status: UploadSessionStatus;
  bucket: string;
  storageKey: string;
  uploadId: string | null;
  declaredByteSize: bigint;
  partSizeBytes: number;
  partCount: number;
  mimeType: string;
  fileFingerprint: string;
  expiresAt: Date;
  fence: number;
  operationId: string | null;
  leaseUntil: Date | null;
  errorCode: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
  idempotencyKey: string | null;
  requestHash: string | null;
};

export function canTransitionUpload(
  from: UploadSessionStatus,
  to: UploadSessionStatus,
): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminalUpload(status: UploadSessionStatus): boolean {
  return (TERMINAL_UPLOAD_STATUSES as readonly string[]).includes(status);
}

export function uploadSessionViolations(row: UploadSessionDraft): string[] {
  const violations: string[] = [];
  if (
    row.declaredByteSize < 1n ||
    row.declaredByteSize > ORIGINAL_BYTE_LIMIT
  ) {
    violations.push('DECLARED_BYTE_SIZE');
  }
  if (row.partCount < 1 || row.partCount > MAX_PART_COUNT) {
    violations.push('PART_COUNT');
  }
  if (!partShapeValid(row.declaredByteSize, row.partSizeBytes, row.partCount)) {
    violations.push('PART_SHAPE');
  }
  if (!(row.expiresAt > row.createdAt)) {
    violations.push('EXPIRES_AT');
  }
  if (!Number.isInteger(row.fence) || row.fence < 0) {
    violations.push('FENCE');
  }
  if (row.bucket.length < 1 || row.bucket.length > 255 || row.bucket.includes(' ')) {
    violations.push('BUCKET');
  }
  if (!isUploadStorageKey(row.storageKey)) {
    violations.push('STORAGE_KEY');
  }
  if (!isDeclaredVideoMime(row.mimeType)) {
    violations.push('MIME');
  }
  if (!isSha256Hex(row.fileFingerprint)) {
    violations.push('FINGERPRINT');
  }
  const hashPresent = row.requestHash !== null;
  if (hashPresent && !isSha256Hex(row.requestHash ?? '')) {
    violations.push('REQUEST_HASH');
  }
  if ((row.idempotencyKey === null) !== (row.requestHash === null)) {
    violations.push('IDEMPOTENCY_PAIR');
  }
  const uploadRequired = (
    UPLOAD_STATUSES_REQUIRING_UPLOAD_ID as readonly string[]
  ).includes(row.status);
  if (uploadRequired && !presentText(row.uploadId, 1024)) {
    violations.push('UPLOAD_ID');
  }
  if (!uploadRequired && row.uploadId !== null && !presentText(row.uploadId, 1024)) {
    violations.push('UPLOAD_ID');
  }
  const operation = (UPLOAD_OPERATION_STATUSES as readonly string[]).includes(
    row.status,
  );
  const operationSet = row.operationId !== null || row.leaseUntil !== null;
  if (operation) {
    if (row.operationId === null || row.leaseUntil === null || !(row.leaseUntil > row.createdAt)) {
      violations.push('OPERATION_LEASE');
    }
  } else if (operationSet) {
    violations.push('OPERATION_LEASE');
  }
  if (isTerminalUpload(row.status)) {
    if (row.resolvedAt === null || row.resolvedAt < row.createdAt) {
      violations.push('RESOLVED_AT');
    }
  } else if (row.resolvedAt !== null) {
    violations.push('RESOLVED_AT');
  }
  const errorStatus = (UPLOAD_ERROR_STATUSES as readonly string[]).includes(
    row.status,
  );
  if (row.errorCode !== null && (!errorStatus || !isErrorCode(row.errorCode))) {
    violations.push('ERROR_CODE');
  }
  return violations;
}

export function canCommitUploadOperation(input: {
  fence: number;
  operationId: string;
  expectedFence: number;
  expectedOperationId: string;
  videoDeleted: boolean;
  ownerDisabled: boolean;
}): boolean {
  return (
    input.fence === input.expectedFence &&
    input.operationId === input.expectedOperationId &&
    !input.videoDeleted &&
    !input.ownerDisabled
  );
}

export function heartbeatUploadLease(input: {
  fence: number;
  requestFence: number;
  attempts: number;
}): { extended: boolean; attempts: number } {
  if (input.fence !== input.requestFence) {
    return { extended: false, attempts: input.attempts };
  }
  return { extended: true, attempts: input.attempts };
}

function partShapeValid(
  declared: bigint,
  partSize: number,
  partCount: number,
): boolean {
  if (!Number.isInteger(partSize) || !Number.isInteger(partCount)) {
    return false;
  }
  if (partCount < 1 || partSize < 1) {
    return false;
  }
  const size = BigInt(partSize);
  const count = BigInt(partCount);
  if (declared <= (count - 1n) * size || declared > count * size) {
    return false;
  }
  if (partCount === 1) {
    return partSize <= MAX_PART_BYTES;
  }
  return partSize >= MIN_MULTIPART_PART_BYTES && partSize <= MAX_PART_BYTES;
}

function presentText(value: string | null, max: number): boolean {
  return value !== null && value.length >= 1 && value.length <= max;
}
