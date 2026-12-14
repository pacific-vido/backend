import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { parse } from 'dotenv';
import { readFileSync } from 'node:fs';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateEnv } from '../../src/config/env.validation.js';
import {
  DEV_VIDEO_BUCKET,
  PROD_VIDEO_BUCKET,
} from '../../src/modules/storage/storage.constants.js';
import { StorageError, StorageErrorCode } from '../../src/modules/storage/storage.errors.js';
import { createObjectStorage } from '../../src/modules/storage/storage.module.js';
import type { StorageService } from '../../src/modules/storage/storage.service.js';

const CONFIRMATION = 'confirm-pacificvido-dev-videos';
const PART_BYTES = 16 * 1024 * 1024;
const LAST_PART_BYTES = 1024 * 1024;
const STREAM_PUT_BYTES = 2 * 1024 * 1024;

const summary: Record<string, string | number | boolean | null> = {
  client: 'http',
  browser: false,
};

describe('development R2 storage', () => {
  const runId = randomUUID();
  const prefix = `videos/_pv006/${runId}/`;
  const keys = new Set<string>();
  const uploads = new Map<string, string>();
  let service: StorageService | undefined;
  let client: S3Client | undefined;

  beforeAll(() => {
    if (process.env.R2_DEV_INTEGRATION !== CONFIRMATION) {
      throw new Error(
        'Refusing R2 integration without R2_DEV_INTEGRATION=confirm-pacificvido-dev-videos',
      );
    }
    delete process.env.DATABASE_URL;
    const r2 = readDevelopmentR2();
    if (r2.R2_BUCKET !== DEV_VIDEO_BUCKET || r2.R2_BUCKET === PROD_VIDEO_BUCKET) {
      throw new Error(
        'Refusing R2 integration: bucket must be pacificvido-dev-videos',
      );
    }
    const opened = createObjectStorage(r2, {
      logger: { warn() {} },
    });
    service = opened.service;
    client = opened.client;
  });

  afterAll(async () => {
    if (service === undefined || client === undefined) {
      return;
    }
    const failures = await removeOwnedObjects(service, client, prefix, uploads);
    const left = await countOwned(client, prefix);
    summary.cleanupObjects = left.objects;
    summary.cleanupUploads = left.uploads;
    summary.cleanupFailures = failures;
    console.log(`PV-VIDEO-006 R2 summary ${JSON.stringify(summary)}`);
    if (failures > 0 || left.objects > 0 || left.uploads > 0) {
      throw new Error(
        `test prefix is not empty: ${left.objects} objects, ${left.uploads} uploads, ${failures} cleanup failures`,
      );
    }
  });

  it('uploads a 16 MiB part and a final part, then reads the object back', async () => {
    const storage = useService();
    const key = ownedKey(keys, prefix, 'multipart-object');
    const created = await storage.createMultipartUpload({
      storageKey: key,
      mimeType: 'application/octet-stream',
      sessionId: '22222222-2222-4222-8222-222222222222',
    });
    uploads.set(key, created.uploadId);
    expect(created.uploadId.length).toBeGreaterThan(0);

    const full = Buffer.alloc(PART_BYTES, 0x61);
    const short = Buffer.alloc(PART_BYTES - 1024, 0x62);
    const last = Buffer.alloc(LAST_PART_BYTES, 0x63);
    const signedFull = await storage.presignUploadPart({
      storageKey: key,
      uploadId: created.uploadId,
      partNumber: 1,
      contentLength: full.length,
    });
    expect(signedFull.signedHeaders).toContain('content-length');
    expect(signedFull.partNumber).toBe(1);
    expect(signedFull.expiresInSeconds).toBe(900);

    const rejected = await putBytes(signedFull.url, short);
    summary.wrongContentLengthStatus = rejected.status;
    expect(rejected.status).toBe(403);
    const afterReject = await storage.listParts({
      storageKey: key,
      uploadId: created.uploadId,
    });
    expect(afterReject.parts).toEqual([]);

    const accepted = await putBytes(signedFull.url, full);
    expect(accepted.status).toBe(200);
    const signedLast = await storage.presignUploadPart({
      storageKey: key,
      uploadId: created.uploadId,
      partNumber: 2,
      contentLength: last.length,
    });
    const acceptedLast = await putBytes(signedLast.url, last);
    expect(acceptedLast.status).toBe(200);

    const listed = await storage.listParts({
      storageKey: key,
      uploadId: created.uploadId,
    });
    expect(listed.parts.map((part) => part.partNumber)).toEqual([1, 2]);
    expect(listed.parts.map((part) => part.size)).toEqual([
      full.length,
      last.length,
    ]);
    expect(listed.parts[0]?.etag).toBe(accepted.etag);
    expect(listed.parts[1]?.etag).toBe(acceptedLast.etag);
    summary.partEtagsMatchList = true;

    const completed = await storage.completeMultipartUpload({
      storageKey: key,
      uploadId: created.uploadId,
      parts: listed.parts.map((part) => ({
        partNumber: part.partNumber,
        etag: part.etag,
      })),
    });
    expect(completed.etag.length).toBeGreaterThan(0);
    uploads.delete(key);

    const head = await storage.headObject({ storageKey: key });
    expect(head).toMatchObject({
      exists: true,
      byteSize: full.length + last.length,
      sessionId: '22222222-2222-4222-8222-222222222222',
    });
    summary.headBytes = full.length + last.length;

    const object = await storage.getObject({ storageKey: key });
    expect(object.stream).toBeInstanceOf(Readable);
    const streamed = await hashNodeStream(object.stream);
    const expected = sha256(Buffer.concat([full, last]));
    expect(streamed.bytes).toBe(full.length + last.length);
    expect(streamed.digest).toBe(expected);
    summary.streamBytes = streamed.bytes;
    summary.streamHashMatches = true;
    summary.getStreamChunks = streamed.chunks;

    const download = await storage.presignGetObject({ storageKey: key });
    expect(download.expiresInSeconds).toBe(300);
    const fetched = await getBytes(download.url);
    expect(fetched.status).toBe(200);
    expect(fetched.bytes).toBe(full.length + last.length);
    expect(fetched.digest).toBe(expected);
    summary.presignedGetStatus = fetched.status;
    summary.presignedGetHashMatches = true;

    await storage.deleteObject({ storageKey: key });
    await expect(storage.headObject({ storageKey: key })).resolves.toEqual({
      exists: false,
    });
    keys.delete(key);
  });

  it('aborts an upload and keeps the listed upload id opaque', async () => {
    const storage = useService();
    const bound = useClient();
    const key = ownedKey(keys, prefix, 'abort-object');
    const created = await storage.createMultipartUpload({
      storageKey: key,
      mimeType: 'application/octet-stream',
      sessionId: '22222222-2222-4222-8222-222222222222',
    });
    uploads.set(key, created.uploadId);
    const listed = await storage.listMultipartUploads({ prefix });
    const match = listed.uploads.find((upload) => upload.key === key);
    expect(match).toBeDefined();
    expect(match?.uploadId.length).toBeGreaterThan(0);
    summary.uploadIdByteEqual = match?.uploadId === created.uploadId;
    summary.listedUploadInitiated = match?.initiatedAt instanceof Date;

    const aborted = await storage.abortMultipartUpload({
      storageKey: key,
      uploadId: created.uploadId,
    });
    expect(aborted.outcome).toBe('ABORTED');
    summary.abortOutcome = aborted.outcome;
    await expect(storage.headObject({ storageKey: key })).resolves.toEqual({
      exists: false,
    });
    const again = await storage.abortMultipartUpload({
      storageKey: key,
      uploadId: created.uploadId,
    });
    summary.secondAbortOutcome = again.outcome;
    expect(['ABORTED', 'UPLOAD_NOT_FOUND']).toContain(again.outcome);
    const unknown = await storage.abortMultipartUpload({
      storageKey: key,
      uploadId: 'not-a-real-upload-id',
    });
    summary.unknownAbortOutcome = unknown.outcome;
    expect(unknown.outcome).toBe('UPLOAD_NOT_FOUND');
    uploads.delete(key);
    keys.delete(key);

    const remaining = await listUploadKeys(bound, prefix);
    expect(remaining).not.toContain(key);
  });

  it('puts a local file stream and reads it back as a stream', async () => {
    const storage = useService();
    const key = ownedKey(keys, prefix, 'stream-object');
    const directory = await mkdtemp(join(tmpdir(), 'pv006-'));
    const file = join(directory, 'synthetic.bin');
    const payload = Buffer.alloc(STREAM_PUT_BYTES, 0x71);
    await writeFile(file, payload);
    try {
      const source = createReadStream(file);
      const size = (await stat(file)).size;
      const put = await storage.putObject({
        storageKey: key,
        body: source,
        mimeType: 'application/octet-stream',
        contentLength: size,
      });
      expect(put.etag.length).toBeGreaterThan(0);
      const head = await storage.headObject({ storageKey: key });
      expect(head).toMatchObject({ exists: true, byteSize: size });
      const object = await storage.getObject({ storageKey: key });
      const streamed = await hashNodeStream(object.stream);
      expect(streamed.bytes).toBe(size);
      expect(streamed.digest).toBe(sha256(payload));
      summary.streamingPutBytes = streamed.bytes;
      await storage.deleteObject({ storageKey: key });
      keys.delete(key);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('probes If-None-Match on complete without enabling it by default', async () => {
    const storage = useService();
    const key = ownedKey(keys, prefix, 'conditional-object');
    const seed = Buffer.alloc(64 * 1024, 0x11);
    await storage.putObject({
      storageKey: key,
      body: seed,
      mimeType: 'application/octet-stream',
      contentLength: seed.length,
    });
    const before = await storage.headObject({ storageKey: key });
    const created = await storage.createMultipartUpload({
      storageKey: key,
      mimeType: 'application/octet-stream',
      sessionId: '22222222-2222-4222-8222-222222222222',
    });
    uploads.set(key, created.uploadId);
    const replacement = Buffer.alloc(64 * 1024, 0x22);
    const signed = await storage.presignUploadPart({
      storageKey: key,
      uploadId: created.uploadId,
      partNumber: 1,
      contentLength: replacement.length,
    });
    const uploaded = await putBytes(signed.url, replacement);
    expect(uploaded.status).toBe(200);
    const parts = await storage.listParts({
      storageKey: key,
      uploadId: created.uploadId,
    });
    let outcome = 'thrown';
    try {
      await storage.completeMultipartUpload({
        storageKey: key,
        uploadId: created.uploadId,
        parts: parts.parts.map((part) => ({
          partNumber: part.partNumber,
          etag: part.etag,
        })),
        ifNoneMatch: true,
      });
      outcome = 'accepted';
      uploads.delete(key);
    } catch (error: unknown) {
      outcome =
        error instanceof StorageError ? error.code : 'thrown';
    }
    const after = await storage.headObject({ storageKey: key });
    const preserved =
      before.exists === true &&
      after.exists === true &&
      before.byteSize === seed.length &&
      after.byteSize === seed.length &&
      before.etag === after.etag;
    summary.conditionalComplete = outcome;
    summary.conditionalPreservedObject = preserved;
    if (uploads.has(key)) {
      await storage.abortMultipartUpload({
        storageKey: key,
        uploadId: created.uploadId,
      });
      uploads.delete(key);
    }
    expect(['accepted', StorageErrorCode.PRECONDITION_FAILED, StorageErrorCode.INVALID_REQUEST]).toContain(
      outcome,
    );
  });

  it.skipIf(process.env.R2_BROWSER_PUT !== '1')(
    'puts one part from a browser at http://localhost:3001',
    async () => {
      const storage = useService();
      const key = ownedKey(keys, prefix, 'browser-object');
      const created = await storage.createMultipartUpload({
        storageKey: key,
        mimeType: 'application/octet-stream',
        sessionId: '22222222-2222-4222-8222-222222222222',
      });
      uploads.set(key, created.uploadId);
      const length = 64 * 1024;
      const signed = await storage.presignUploadPart({
        storageKey: key,
        uploadId: created.uploadId,
        partNumber: 1,
        contentLength: length,
      });
      const observed = await browserPut(signed.url, length);
      summary.browser = true;
      summary.browserStatus = observed.status;
      summary.browserEtagPresent = observed.etagPresent;
      expect(observed.status).toBe(200);
      expect(observed.etagPresent).toBe(true);
      const listed = await storage.listParts({
        storageKey: key,
        uploadId: created.uploadId,
      });
      expect(listed.parts.map((part) => part.size)).toEqual([length]);
      await storage.abortMultipartUpload({
        storageKey: key,
        uploadId: created.uploadId,
      });
      uploads.delete(key);
      keys.delete(key);
    },
  );

  function useService(): StorageService {
    if (service === undefined) {
      throw new Error('Storage service was not opened');
    }
    return service;
  }

  function useClient(): S3Client {
    if (client === undefined) {
      throw new Error('Storage client was not opened');
    }
    return client;
  }
});

function readDevelopmentR2() {
  const file = parse(readFileSync(new URL('../../.env', import.meta.url)));
  const values: Record<string, string> = {};
  for (const field of [
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET',
    'R2_ENDPOINT',
  ]) {
    const fromShell = process.env[field];
    const value =
      typeof fromShell === 'string' && fromShell.length > 0
        ? fromShell
        : file[field];
    if (typeof value === 'string') {
      values[field] = value;
    }
  }
  if (values.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error(
      'Refusing R2 integration: bucket must be pacificvido-dev-videos',
    );
  }
  const validated = validateEnv({
    NODE_ENV: 'development',
    PORT: '3000',
    DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/not_used',
    FRONTEND_URL: 'http://localhost:3001',
    EMAIL_FROM: 'noreply@example.com',
    EMAIL_PROVIDER: 'log',
    JWT_SECRET: 'test-jwt-signing-key-9f3c2a7b1e8d4c6f',
    ...values,
  });
  if (validated.r2 === null || validated.r2.R2_BUCKET !== DEV_VIDEO_BUCKET) {
    throw new Error(
      'Refusing R2 integration: bucket must be pacificvido-dev-videos',
    );
  }
  return validated.r2;
}

function ownedKey(keys: Set<string>, prefix: string, name: string): string {
  const key = `${prefix}${name}`;
  if (!key.startsWith(prefix)) {
    throw new Error('Refusing to use a key outside the test prefix');
  }
  keys.add(key);
  return key;
}

async function putBytes(
  url: string,
  body: Buffer,
): Promise<{ status: number; etag: string | null }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'PUT',
      body,
      redirect: 'manual',
    });
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : 'Error';
    throw new Error(`upload part failed (${name})`);
  }
  await response.arrayBuffer().catch(() => undefined);
  return { status: response.status, etag: response.headers.get('etag') };
}

function browserPut(
  url: string,
  length: number,
): Promise<{ status: number; etagPresent: boolean }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.closeAllConnections();
      server.close();
      reject(new Error('browser put timed out'));
    }, 60_000);
    const finish = (value: { status: number; etagPresent: boolean }): void => {
      clearTimeout(timer);
      server.closeAllConnections();
      server.close(() => resolve(value));
    };
    const server = createServer((request, response) => {
      handleBrowserRequest(request, response, url, length, finish);
    });
    server.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === 'EADDRINUSE') {
        reject(new Error('browser origin http://localhost:3001 is unavailable'));
        return;
      }
      reject(error);
    });
    server.listen(3001, '127.0.0.1');
  });
}

function handleBrowserRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: string,
  length: number,
  finish: (value: { status: number; etagPresent: boolean }) => void,
): void {
  if (request.url === '/') {
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(BROWSER_PAGE);
    return;
  }
  if (request.url === '/target') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ url, length }));
    return;
  }
  if (request.url === '/result' && request.method === 'POST') {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      response.writeHead(204);
      response.end();
      const payload = readBrowserResult(Buffer.concat(chunks).toString('utf8'));
      finish(payload);
    });
    return;
  }
  response.writeHead(404);
  response.end();
}

function readBrowserResult(raw: string): { status: number; etagPresent: boolean } {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) {
    return { status: 0, etagPresent: false };
  }
  const status = (parsed as { status?: unknown }).status;
  const etagPresent = (parsed as { etagPresent?: unknown }).etagPresent;
  return {
    status: typeof status === 'number' ? status : 0,
    etagPresent: etagPresent === true,
  };
}

const BROWSER_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>storage check</title>
<p id="result">working</p>
<script>
fetch('/target').then((response) => response.json()).then(async (target) => {
  const body = new Uint8Array(target.length);
  body.fill(7);
  const uploaded = await fetch(target.url, { method: 'PUT', body });
  const etagPresent = uploaded.headers.get('etag') !== null;
  document.querySelector('#result').textContent =
    'status:' + uploaded.status + ' etag:' + (etagPresent ? 'present' : 'missing');
  await fetch('/result', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: uploaded.status, etagPresent }),
  });
}).catch(async () => {
  document.querySelector('#result').textContent = 'status:error';
  await fetch('/result', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 0, etagPresent: false }),
  });
});
</script>`;

async function getBytes(
  url: string,
): Promise<{ status: number; bytes: number; digest: string }> {
  let response: Response;
  try {
    response = await fetch(url, { method: 'GET', redirect: 'manual' });
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : 'Error';
    throw new Error(`download failed (${name})`);
  }
  if (response.body === null) {
    return { status: response.status, bytes: 0, digest: '' };
  }
  const hashed = await hashWebStream(response.body);
  return { status: response.status, ...hashed };
}

async function removeOwnedObjects(
  service: StorageService,
  client: S3Client,
  prefix: string,
  uploads: Map<string, string>,
): Promise<number> {
  let failures = 0;
  for (const [key, uploadId] of uploads) {
    if (!key.startsWith(prefix)) {
      failures += 1;
      continue;
    }
    try {
      await service.abortMultipartUpload({ storageKey: key, uploadId });
    } catch (error: unknown) {
      if (!isGone(error)) {
        failures += 1;
      }
    }
  }
  const listedUploads = await listUploads(client, prefix);
  for (const upload of listedUploads) {
    if (!upload.key.startsWith(prefix)) {
      failures += 1;
      continue;
    }
    try {
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: DEV_VIDEO_BUCKET,
          Key: upload.key,
          UploadId: upload.uploadId,
        }),
      );
    } catch (error: unknown) {
      if (!isGone(error)) {
        failures += 1;
      }
    }
  }
  const keys = new Set(await listObjectKeys(client, prefix));
  for (const key of keys) {
    if (!key.startsWith(prefix)) {
      failures += 1;
      continue;
    }
    try {
      await service.deleteObject({ storageKey: key });
    } catch {
      try {
        await client.send(
          new DeleteObjectCommand({
            Bucket: DEV_VIDEO_BUCKET,
            Key: key,
          }),
        );
      } catch {
        failures += 1;
      }
    }
  }
  return failures;
}

async function countOwned(
  client: S3Client,
  prefix: string,
): Promise<{ objects: number; uploads: number }> {
  const objects = (await listObjectKeys(client, prefix)).filter((key) =>
    key.startsWith(prefix),
  );
  const uploads = (await listUploads(client, prefix)).filter((upload) =>
    upload.key.startsWith(prefix),
  );
  return { objects: objects.length, uploads: uploads.length };
}

async function listObjectKeys(
  client: S3Client,
  prefix: string,
): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const output = await client.send(
      new ListObjectsV2Command({
        Bucket: DEV_VIDEO_BUCKET,
        Prefix: prefix,
        ContinuationToken: token,
      }),
    );
    for (const object of output.Contents ?? []) {
      if (typeof object.Key === 'string' && object.Key.startsWith(prefix)) {
        keys.push(object.Key);
      }
    }
    if (output.IsTruncated !== true || output.NextContinuationToken === undefined) {
      return keys;
    }
    token = output.NextContinuationToken;
  }
  throw new Error('object list pagination did not finish');
}

async function listUploadKeys(client: S3Client, prefix: string): Promise<string[]> {
  const uploads = await listUploads(client, prefix);
  return uploads.map((upload) => upload.key);
}

async function listUploads(
  client: S3Client,
  prefix: string,
): Promise<{ key: string; uploadId: string }[]> {
  const uploads: { key: string; uploadId: string }[] = [];
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const output = await client.send(
      new ListMultipartUploadsCommand({
        Bucket: DEV_VIDEO_BUCKET,
        Prefix: prefix,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadIdMarker,
      }),
    );
    for (const upload of output.Uploads ?? []) {
      if (
        typeof upload.Key === 'string' &&
        upload.Key.startsWith(prefix) &&
        typeof upload.UploadId === 'string'
      ) {
        uploads.push({ key: upload.Key, uploadId: upload.UploadId });
      }
    }
    if (
      output.IsTruncated !== true ||
      output.NextKeyMarker === undefined ||
      output.NextUploadIdMarker === undefined
    ) {
      return uploads;
    }
    keyMarker = output.NextKeyMarker;
    uploadIdMarker = output.NextUploadIdMarker;
  }
  throw new Error('upload list pagination did not finish');
}

function isGone(error: unknown): boolean {
  return (
    error instanceof StorageError &&
    (error.code === StorageErrorCode.UPLOAD_NOT_FOUND ||
      error.code === StorageErrorCode.OBJECT_NOT_FOUND)
  );
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function hashNodeStream(
  stream: Readable,
): Promise<{ bytes: number; digest: string; chunks: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  let chunks = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    chunks += 1;
    hash.update(buffer);
  }
  return { bytes, digest: hash.digest('hex'), chunks };
}

async function hashWebStream(
  stream: ReadableStream<Uint8Array>,
): Promise<{ bytes: number; digest: string }> {
  const hash = createHash('sha256');
  const reader = stream.getReader();
  let bytes = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) {
      break;
    }
    bytes += step.value.byteLength;
    hash.update(step.value);
  }
  return { bytes, digest: hash.digest('hex') };
}
