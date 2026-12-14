import { S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { R2Environment } from '../../config/env.validation.js';
import { STORAGE_REGION } from './storage.constants.js';

export interface ObjectStorageClient {
  send(
    command: object,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown>;
  presign(
    command: object,
    expiresIn: number,
    signContentLength: boolean,
  ): Promise<string>;
}

/**
 * One S3 client per process. Checksums stay off unless an operation requires
 * them: R2 rejects the default CRC32 headers added by AWS SDK v3.729+.
 * maxAttempts is 1 so the SDK cannot retry CreateMultipartUpload or
 * CompleteMultipartUpload after a timeout.
 */
export function createS3Client(r2: R2Environment): S3Client {
  return new S3Client({
    region: STORAGE_REGION,
    endpoint: r2.R2_ENDPOINT,
    credentials: {
      accessKeyId: r2.R2_ACCESS_KEY_ID,
      secretAccessKey: r2.R2_SECRET_ACCESS_KEY,
    },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 1,
  });
}

export class S3StorageClient implements ObjectStorageClient {
  constructor(private readonly client: S3Client) {}

  send(
    command: object,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown> {
    return this.client.send(command as never, options);
  }

  presign(
    command: object,
    expiresIn: number,
    signContentLength: boolean,
  ): Promise<string> {
    return getSignedUrl(this.client, command as never, {
      expiresIn,
      ...(signContentLength
        ? {
            signableHeaders: new Set(['content-length']),
            unhoistableHeaders: new Set(['content-length']),
          }
        : {}),
    });
  }
}
