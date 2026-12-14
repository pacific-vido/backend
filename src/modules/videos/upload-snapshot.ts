import type {
  VideoModerationStatus,
  VideoProcessingStatus,
  VideoUploadSessionStatus,
  VideoVisibility,
} from '../../generated/prisma/client.js';

export interface UploadSnapshot {
  videoId: string;
  sessionId: string;
  ownerId: string;
  status: VideoUploadSessionStatus;
  processingStatus: VideoProcessingStatus;
  moderationStatus: VideoModerationStatus;
  visibility: VideoVisibility;
  title: string;
  description: string;
  deletedAt: Date | null;
  disabledAt: Date | null;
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
  uploadId: string | null;
  storageKey: string;
  bucket: string;
  createdAt: Date;
  resolvedAt: Date | null;
}

export interface UploadPartUrl {
  partNumber: number;
  url: string;
  contentLength: string;
}

export interface UploadCreatedBody {
  videoId: string;
  sessionId: string;
  status: VideoUploadSessionStatus;
  processingStatus: VideoProcessingStatus;
  partSize: string;
  partCount: number;
  expiresAt: string;
  failureCode: string | null;
  parts: UploadPartUrl[];
}

export interface UploadSessionBody {
  sessionId: string;
  videoId: string;
  status: VideoUploadSessionStatus;
  processingStatus: VideoProcessingStatus;
  declaredByteSize: string;
  partSize: string;
  partCount: number;
  expiresAt: string;
  resumable: boolean;
  confirmedParts: { partNumber: number; etag: string; size: string }[];
  confirmedByteSize: string;
  progress: string;
  failureCode: string | null;
}

export interface UploadTerminalBody {
  videoId: string;
  sessionId: string;
  status: VideoUploadSessionStatus;
  processingStatus: VideoProcessingStatus;
  failureCode: string | null;
}

export function decimal(value: bigint | number): string {
  return value.toString();
}

export function progressRatio(confirmed: bigint, declared: bigint): string {
  if (declared <= 0n || confirmed <= 0n) {
    return '0.0000';
  }
  if (confirmed >= declared) {
    return '1.0000';
  }
  const scaled = (confirmed * 10_000n) / declared;
  const whole = scaled / 10_000n;
  const fraction = (scaled % 10_000n).toString().padStart(4, '0');
  return `${whole.toString()}.${fraction}`;
}
