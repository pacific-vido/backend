import { Readable, PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { R2Environment } from '../../config/env.validation.js';
import { originalStorageKey } from './storage-key.factory.js';
import type { ObjectStorageClient } from './storage.client.js';
import { DEV_VIDEO_BUCKET } from './storage.constants.js';
import { storageRuntimeOptions } from './storage.config.js';
import { StorageError, StorageErrorCode } from './storage.errors.js';
import { createObjectStorage } from './storage.module.js';
import { StorageService } from './storage.service.js';

const VIDEO = '11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const KEY = originalStorageKey(VIDEO, SESSION);
const ACCOUNT = '0123456789abcdef0123456789abcdef';

describe('StorageService', () => {
  it('creates a multipart upload and keeps a missing upload id uncertain', async () => {
    const fake = fakeClient();
    fake.send
      .mockResolvedValueOnce(ok({ UploadId: 'Ab+/=xyz' }))
      .mockResolvedValueOnce(ok({}));
    const service = serviceWith(fake);

    await expect(
      service.createMultipartUpload({
        storageKey: KEY,
        mimeType: 'video/mp4',
        sessionId: SESSION,
      }),
    ).resolves.toEqual({ uploadId: 'Ab+/=xyz' });
    await expect(
      service.createMultipartUpload({
        storageKey: KEY,
        mimeType: 'video/mp4',
        sessionId: SESSION,
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.OPERATION_UNCERTAIN });
    expect(fake.send).toHaveBeenCalledTimes(2);
    expect(commandInput(fake.send.mock.calls[0][0]).Bucket).toBe(DEV_VIDEO_BUCKET);
    expect(commandInput(fake.send.mock.calls[0][0]).Key).toBe(KEY);
    expect(commandInput(fake.send.mock.calls[0][0]).Metadata).toEqual({
      'pv-session': SESSION,
    });
  });

  it('reads a session id from object metadata and ignores other values', async () => {
    const fake = fakeClient();
    fake.send
      .mockResolvedValueOnce(
        ok({
          ContentLength: 4,
          ContentType: 'video/mp4',
          ETag: '"abc"',
          Metadata: {
            'pv-session': SESSION.toUpperCase(),
            fingerprint: 'ab'.repeat(32),
          },
        }),
      )
      .mockResolvedValueOnce(
        ok({
          ContentLength: 4,
          Metadata: { 'pv-session': '../not-a-session' },
        }),
      );
    const service = serviceWith(fake);

    await expect(service.headObject({ storageKey: KEY })).resolves.toMatchObject({
      exists: true,
      sessionId: SESSION,
    });
    await expect(service.headObject({ storageKey: KEY })).resolves.toMatchObject({
      exists: true,
      sessionId: null,
    });
    await expect(
      service.createMultipartUpload({
        storageKey: KEY,
        mimeType: 'video/mp4',
        sessionId: 'client-fingerprint',
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.INVALID_REQUEST });
  });

  it('does not retry create or complete after a transport failure', async () => {
    const fake = fakeClient();
    fake.send.mockRejectedValue(transportError());
    const service = serviceWith(fake);

    await expect(
      service.createMultipartUpload({
        storageKey: KEY,
        mimeType: 'video/mp4',
        sessionId: SESSION,
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.OPERATION_UNCERTAIN });
    await expect(
      service.completeMultipartUpload({
        storageKey: KEY,
        uploadId: 'upload-1',
        parts: [{ partNumber: 1, etag: '"abc"' }],
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.OPERATION_UNCERTAIN });
    expect(fake.send).toHaveBeenCalledTimes(2);
    expect(fake.sleep).not.toHaveBeenCalled();
  });

  it('signs content-length, part number, upload id, and the part TTL', async () => {
    const { service } = configuredService();
    const signed = await service.presignUploadPart({
      storageKey: KEY,
      uploadId: 'opaque-upload-id',
      partNumber: 7,
      contentLength: 16_777_216,
    });
    const parsed = new URL(signed.url);

    expect(signed.expiresInSeconds).toBe(900);
    expect(signed.contentLength).toBe(16_777_216);
    expect(signed.partNumber).toBe(7);
    expect(signed.signedHeaders).toContain('content-length');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(parsed.searchParams.get('partNumber')).toBe('7');
    expect(parsed.searchParams.get('uploadId')).toBe('opaque-upload-id');
    expect(parsed.pathname).toBe(`/${KEY}`);
    expect(parsed.hostname.startsWith(`${DEV_VIDEO_BUCKET}.`)).toBe(true);
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toContain(
      'content-length',
    );
  });

  it('rejects a part number, content length, or TTL outside the allowed range', async () => {
    const fake = fakeClient();
    const service = serviceWith(fake);

    await expect(
      service.presignUploadPart({
        storageKey: KEY,
        uploadId: 'upload-1',
        partNumber: 0,
        contentLength: 10,
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.INVALID_REQUEST });
    await expect(
      service.presignUploadPart({
        storageKey: KEY,
        uploadId: 'upload-1',
        partNumber: 10_001,
        contentLength: 10,
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.INVALID_REQUEST });
    await expect(
      service.presignUploadPart({
        storageKey: KEY,
        uploadId: 'upload-1',
        partNumber: 1,
        contentLength: 0,
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.INVALID_REQUEST });
    await expect(
      service.presignUploadPart({
        storageKey: KEY,
        uploadId: 'upload-1',
        partNumber: 1,
        contentLength: 10,
        expiresInSeconds: 901,
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.INVALID_REQUEST });
    expect(fake.presign).not.toHaveBeenCalled();
  });

  it('follows every ListParts page and preserves ETag quotes', async () => {
    const fake = fakeClient();
    fake.send
      .mockResolvedValueOnce(
        ok({
          IsTruncated: true,
          NextPartNumberMarker: '1',
          Parts: [{ PartNumber: 1, Size: 16, ETag: '"abc"' }],
        }),
      )
      .mockResolvedValueOnce(
        ok({
          IsTruncated: false,
          Parts: [{ PartNumber: 2, Size: 4, ETag: '"def"' }],
        }),
      );
    const service = serviceWith(fake);

    await expect(
      service.listParts({ storageKey: KEY, uploadId: 'upload-1' }),
    ).resolves.toEqual({
      parts: [
        { partNumber: 1, size: 16, etag: '"abc"' },
        { partNumber: 2, size: 4, etag: '"def"' },
      ],
    });
    expect(fake.send).toHaveBeenCalledTimes(2);
  });

  it('does not treat one truncated page as the full part list', async () => {
    const fake = fakeClient();
    fake.send.mockResolvedValue(
      ok({
        IsTruncated: true,
        Parts: [{ PartNumber: 1, Size: 16, ETag: '"abc"' }],
      }),
    );
    const service = serviceWith(fake);

    await expect(
      service.listParts({ storageKey: KEY, uploadId: 'upload-1' }),
    ).rejects.toMatchObject({
      code: StorageErrorCode.PAGINATION_INCOMPLETE,
    });
  });

  it('sorts complete parts, rejects duplicates, and can omit If-None-Match', async () => {
    const fake = fakeClient();
    fake.send.mockResolvedValue(ok({ ETag: '"final"' }));
    const service = serviceWith(fake);

    await expect(
      service.completeMultipartUpload({
        storageKey: KEY,
        uploadId: 'upload-1',
        parts: [
          { partNumber: 2, etag: '"second"' },
          { partNumber: 1, etag: '"first"' },
        ],
      }),
    ).resolves.toEqual({ etag: '"final"' });

    const parts = (
      commandInput(fake.send.mock.calls[0][0]).MultipartUpload as {
        Parts: { PartNumber: number; ETag: string }[];
      }
    ).Parts;
    expect(parts).toEqual([
      { PartNumber: 1, ETag: '"first"' },
      { PartNumber: 2, ETag: '"second"' },
    ]);
    expect(commandInput(fake.send.mock.calls[0][0]).IfNoneMatch).toBeUndefined();

    await expect(
      service.completeMultipartUpload({
        storageKey: KEY,
        uploadId: 'upload-1',
        parts: [
          { partNumber: 1, etag: '"a"' },
          { partNumber: 1, etag: '"b"' },
        ],
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.INVALID_REQUEST });
    expect(fake.send).toHaveBeenCalledTimes(1);
  });

  it('treats a complete response without an ETag as uncertain', async () => {
    const fake = fakeClient();
    fake.send.mockResolvedValue(ok({ Key: KEY }));
    const service = serviceWith(fake);

    await expect(
      service.completeMultipartUpload({
        storageKey: KEY,
        uploadId: 'upload-1',
        parts: [{ partNumber: 1, etag: '"abc"' }],
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.OPERATION_UNCERTAIN });
    expect(fake.send).toHaveBeenCalledTimes(1);
  });

  it('sends If-None-Match only when the caller asks for it', async () => {
    const fake = fakeClient();
    fake.send.mockResolvedValue(ok({ ETag: '"final"' }));
    const service = serviceWith(fake);

    await service.completeMultipartUpload({
      storageKey: KEY,
      uploadId: 'upload-1',
      parts: [{ partNumber: 1, etag: '"abc"' }],
      ifNoneMatch: true,
    });

    expect(commandInput(fake.send.mock.calls[0][0]).IfNoneMatch).toBe('*');
  });

  it('distinguishes an accepted abort from NoSuchUpload', async () => {
    const fake = fakeClient();
    fake.send
      .mockResolvedValueOnce(ok({}))
      .mockRejectedValueOnce(namedError('NoSuchUpload', 404));
    const service = serviceWith(fake);

    await expect(
      service.abortMultipartUpload({ storageKey: KEY, uploadId: 'upload-1' }),
    ).resolves.toEqual({ outcome: 'ABORTED' });
    await expect(
      service.abortMultipartUpload({ storageKey: KEY, uploadId: 'upload-1' }),
    ).resolves.toEqual({ outcome: 'UPLOAD_NOT_FOUND' });
  });

  it('pages multipart uploads and returns each upload id unchanged', async () => {
    const fake = fakeClient();
    const listedId = '  Zz+/=  ';
    fake.send
      .mockResolvedValueOnce(
        ok({
          IsTruncated: true,
          NextKeyMarker: 'videos/a/',
          NextUploadIdMarker: 'page-1',
          Uploads: [
            {
              Key: 'videos/abc/one',
              UploadId: listedId,
              Initiated: new Date('2026-12-11T00:00:00.000Z'),
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        ok({
          IsTruncated: false,
          Uploads: [
            {
              Key: 'videos/abc/one-extra',
              UploadId: 'second-form',
              Initiated: null,
            },
          ],
        }),
      );
    const service = serviceWith(fake);

    const listed = await service.listMultipartUploads({
      prefix: 'videos/abc/',
    });

    expect(listed.uploads.map((upload) => upload.uploadId)).toEqual([
      listedId,
      'second-form',
    ]);
    expect(listed.uploads.map((upload) => upload.key)).toEqual([
      'videos/abc/one',
      'videos/abc/one-extra',
    ]);
    expect(fake.send).toHaveBeenCalledTimes(2);
  });

  it('returns head metadata and does not turn 403 or 500 into a missing object', async () => {
    const fake = fakeClient();
    const modified = new Date('2026-12-11T00:00:00.000Z');
    fake.send
      .mockResolvedValueOnce(
        ok({
          ContentLength: 42,
          ContentType: 'video/mp4',
          ETag: '"abc"',
          LastModified: modified,
        }),
      )
      .mockRejectedValueOnce(namedError('NotFound', 404))
      .mockRejectedValueOnce(namedError('AccessDenied', 403))
      .mockRejectedValue(namedError('InternalError', 500));
    const service = serviceWith(fake);

    await expect(service.headObject({ storageKey: KEY })).resolves.toEqual({
      exists: true,
      byteSize: 42,
      mimeType: 'video/mp4',
      etag: '"abc"',
      lastModified: modified,
      sessionId: null,
      derivative: null,
    });
    await expect(service.headObject({ storageKey: KEY })).resolves.toEqual({
      exists: false,
    });
    await expect(service.headObject({ storageKey: KEY })).rejects.toMatchObject({
      code: StorageErrorCode.ACCESS_DENIED,
    });
    await expect(service.headObject({ storageKey: KEY })).rejects.toMatchObject({
      code: StorageErrorCode.UNAVAILABLE,
    });
    expect(fake.send).toHaveBeenCalledTimes(6);
  });

  it('returns the object stream without buffering it and aborts that stream', async () => {
    const fake = fakeClient();
    const stream = Readable.from(['ab', 'c']);
    const transform = vi.fn();
    Object.assign(stream, { transformToByteArray: transform });
    fake.send.mockResolvedValue(
      ok({
        Body: stream,
        ContentLength: 3,
        ContentType: 'video/mp4',
        ETag: '"abc"',
      }),
    );
    const service = serviceWith(fake);
    const result = await service.getObject({ storageKey: KEY });

    expect(result.stream).toBe(stream);
    expect(Buffer.isBuffer(result.stream)).toBe(false);
    expect(transform).not.toHaveBeenCalled();
    await expect(readText(result.stream)).resolves.toBe('abc');

    const cancellable = new PassThrough();
    fake.send.mockResolvedValue(ok({ Body: cancellable, ContentLength: 1 }));
    const controller = new AbortController();
    const second = await service.getObject({
      storageKey: KEY,
      abortSignal: controller.signal,
    });
    controller.abort();
    expect(second.stream.destroyed).toBe(true);
  });

  it('puts a stream or a buffer with the configured bucket and content length', async () => {
    const fake = fakeClient();
    fake.send.mockResolvedValue(ok({ ETag: '"put"' }));
    const service = serviceWith(fake);
    const stream = Readable.from(['hello']);

    await service.putObject({
      storageKey: KEY,
      body: stream,
      mimeType: 'video/mp4',
      contentLength: 5,
    });
    expect(commandInput(fake.send.mock.calls[0][0]).Body).toBe(stream);
    expect(commandInput(fake.send.mock.calls[0][0]).ContentLength).toBe(5);
    expect(commandInput(fake.send.mock.calls[0][0]).Bucket).toBe(DEV_VIDEO_BUCKET);

    const image = Buffer.from('webp');
    await service.putObject({
      storageKey: KEY,
      body: image,
      mimeType: 'image/webp',
      contentLength: image.length,
    });
    expect(commandInput(fake.send.mock.calls[1][0]).Body).toBe(image);

    await expect(
      service.putObject({
        storageKey: KEY,
        body: image,
        mimeType: 'image/webp',
        contentLength: image.length + 1,
      }),
    ).rejects.toMatchObject({ code: StorageErrorCode.INVALID_REQUEST });
  });

  it('deletes only the configured bucket and key', async () => {
    const fake = fakeClient();
    fake.send.mockResolvedValue(ok({}));
    const service = serviceWith(fake);
    const key = 'videos/pacificvido-prod-videos/file';

    await expect(service.deleteObject({ storageKey: key })).resolves.toEqual({
      deleted: true,
    });
    expect(commandInput(fake.send.mock.calls[0][0])).toMatchObject({
      Bucket: DEV_VIDEO_BUCKET,
      Key: key,
    });
    expect('Bucket' in { storageKey: key }).toBe(false);
  });

  it('presigns a get for the playback TTL', async () => {
    const { service, logger } = configuredService();
    const signed = await service.presignGetObject({ storageKey: KEY });
    const parsed = new URL(signed.url);

    expect(signed.expiresInSeconds).toBe(300);
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(parsed.pathname).toBe(`/${KEY}`);
    expect(parsed.hostname.startsWith(`${DEV_VIDEO_BUCKET}.`)).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('uses the fixed bucket and keeps credentials and presigned URLs out of logs', async () => {
    const fake = fakeClient();
    const secret = 'super-secret-access-key';
    const leakedUrl =
      'https://evil.example/video?X-Amz-Signature=abc&X-Amz-Credential=AKIASECRET';
    fake.send.mockRejectedValue(namedError('InternalError', 503, `${secret} ${leakedUrl}`));
    const service = serviceWith(fake);

    let message = '';
    try {
      await service.headObject({ storageKey: KEY });
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain(StorageErrorCode.UNAVAILABLE);
    expect(message).not.toContain(secret);
    expect(message).not.toContain(leakedUrl);
    expect(fake.logger.warn).toHaveBeenCalled();
    const logged = fake.logger.warn.mock.calls.flat().join(' ');
    expect(logged).toContain(StorageErrorCode.UNAVAILABLE);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('X-Amz-Signature');
    expect(logged).not.toContain(leakedUrl);
  });

  it('fails closed when storage is not configured and does not call the network', async () => {
    const fake = fakeClient();
    const service = new StorageService(null, storageRuntimeOptions(''), {
      sleep: fake.sleep,
      logger: fake.logger,
    });

    expect(service.isEnabled()).toBe(false);
    await expect(service.headObject({ storageKey: KEY })).rejects.toMatchObject({
      code: StorageErrorCode.NOT_CONFIGURED,
    });
    await expect(
      service.createMultipartUpload({
        storageKey: KEY,
        mimeType: 'video/mp4',
        sessionId: SESSION,
      }),
    ).rejects.toBeInstanceOf(StorageError);
    expect(fake.send).not.toHaveBeenCalled();
    expect(await service.pingBucket()).toBe(false);
  });

  it('reports bucket reachability without logging the endpoint', async () => {
    const fake = fakeClient();
    const service = serviceWith(fake);
    fake.send.mockResolvedValueOnce(ok({}));
    await expect(service.pingBucket()).resolves.toBe(true);
    expect(commandInput(fake.send.mock.calls[0]?.[0] as object).Bucket).toBe(DEV_VIDEO_BUCKET);

    const secret = 'https://secret.example/r2-endpoint';
    fake.send.mockRejectedValueOnce(new Error(secret));
    await expect(service.pingBucket()).resolves.toBe(false);
    expect(fake.logger.warn).not.toHaveBeenCalled();
  });
});

function serviceWith(fake: ReturnType<typeof fakeClient>): StorageService {
  return new StorageService(
    fake.client,
    storageRuntimeOptions(DEV_VIDEO_BUCKET),
    { sleep: fake.sleep, logger: fake.logger },
  );
}

function configuredService(): {
  service: StorageService;
  logger: { warn: ReturnType<typeof vi.fn> };
} {
  const logger = { warn: vi.fn() };
  const r2: R2Environment = {
    R2_ACCOUNT_ID: ACCOUNT,
    R2_ACCESS_KEY_ID: 'r2testaccesskey0123456789abcd',
    R2_SECRET_ACCESS_KEY: 'r2-test-secret-value-0123456789abcd',
    R2_BUCKET: DEV_VIDEO_BUCKET,
    R2_ENDPOINT: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
  };
  return {
    logger,
    service: createObjectStorage(r2, { logger }).service,
  };
}

function fakeClient() {
  const send = vi.fn();
  const presign = vi.fn();
  const client: ObjectStorageClient = { send, presign };
  return {
    client,
    send,
    presign,
    sleep: vi.fn(() => Promise.resolve()),
    logger: { warn: vi.fn() },
  };
}

function ok(body: Record<string, unknown>): Record<string, unknown> {
  return { $metadata: { httpStatusCode: 200 }, ...body };
}

function namedError(name: string, status: number, message = 'hidden'): Error {
  const error = new Error(message);
  error.name = name;
  return Object.assign(error, { $metadata: { httpStatusCode: status } });
}

function transportError(): Error {
  const error = new Error('https://secret.example/presigned');
  return Object.assign(error, { code: 'ECONNRESET' });
}

function commandInput(command: object): Record<string, unknown> {
  return (command as { input: Record<string, unknown> }).input;
}

async function readText(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}
