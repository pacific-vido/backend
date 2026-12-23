import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../storage/storage-key.factory.js';
import { StorageError, StorageErrorCode } from '../storage/storage.errors.js';
import { StorageService } from '../storage/storage.service.js';
import { PlaybackService } from './playback.service.js';

const VIDEO = '11111111-1111-4111-8111-111111111111';
const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ROOM = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const JOB = '33333333-3333-4333-8333-333333333333';
const BUCKET = 'pacificvido-dev-videos';

function readyVideo(overrides: Record<string, unknown> = {}) {
  return {
    id: VIDEO,
    ownerId: OWNER,
    deletedAt: null,
    moderationStatus: 'CLEAR',
    processingStatus: 'READY',
    visibility: 'PRIVATE',
    ...overrides,
  };
}

function files() {
  return [
    {
      videoId: VIDEO,
      kind: 'RENDITION',
      bucket: BUCKET,
      storageKey: renditionStorageKey(VIDEO, JOB, 1),
      mimeType: 'video/mp4',
    },
    {
      videoId: VIDEO,
      kind: 'THUMBNAIL',
      bucket: BUCKET,
      storageKey: thumbnailStorageKey(VIDEO, JOB, 1),
      mimeType: 'image/webp',
    },
    {
      videoId: VIDEO,
      kind: 'POSTER',
      bucket: BUCKET,
      storageKey: posterStorageKey(VIDEO, JOB, 1),
      mimeType: 'image/webp',
    },
  ];
}

function setup(options?: {
  video?: Record<string, unknown> | null;
  files?: ReturnType<typeof files>;
  roomGrant?: boolean;
  headExists?: boolean;
  presignError?: StorageError;
}) {
  const prisma = {
    video: {
      findUnique: vi.fn().mockResolvedValue(
        options?.video === undefined ? readyVideo() : options.video,
      ),
    },
    videoFile: {
      findMany: vi.fn().mockResolvedValue(options?.files ?? files()),
    },
    roomVideo: {
      findMany: vi.fn().mockResolvedValue(
        options?.roomGrant
          ? [
              {
                roomId: ROOM,
                room: { ownerId: OTHER, members: [{ userId: OTHER }] },
              },
            ]
          : [],
      ),
    },
    roomVideoRestriction: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  const storage = {
    isEnabled: vi.fn().mockReturnValue(true),
    configuredBucket: vi.fn().mockReturnValue(BUCKET),
    headObject: vi.fn().mockResolvedValue({
      exists: options?.headExists ?? true,
    }),
    presignGetObject: vi.fn().mockImplementation(async (input: { storageKey: string }) => {
      if (options?.presignError) {
        throw options.presignError;
      }
      return {
        url: `https://playback.test/${input.storageKey}`,
        expiresInSeconds: 300,
      };
    }),
  };
  const service = new PlaybackService(
    prisma as unknown as PrismaService,
    storage as unknown as StorageService,
  );
  return { service, prisma, storage };
}

async function statusOf(promise: Promise<unknown>): Promise<{
  status: number;
  code: string;
  body: string;
}> {
  try {
    await promise;
    throw new Error('expected failure');
  } catch (error: unknown) {
    if (!(error instanceof HttpException)) {
      throw error;
    }
    const body = error.getResponse() as { code: string };
    return {
      status: error.getStatus(),
      code: body.code,
      body: JSON.stringify(body),
    };
  }
}

describe('PlaybackService', () => {
  it('signs published derivatives for the READY owner and never the original', async () => {
    const { service, storage } = setup();
    const result = await service.issueDirect(OWNER, VIDEO);
    expect(result.renditionUrl).toContain('/renditions/');
    expect(result.thumbnailUrl).toContain('/thumbnails/');
    expect(result.posterUrl).toContain('/posters/');
    expect(result.renditionUrl).not.toContain('/original/');
    expect(storage.presignGetObject).toHaveBeenCalledTimes(3);
    expect(
      storage.presignGetObject.mock.calls.map(
        (call) => (call[0] as { storageKey: string }).storageKey,
      ),
    ).toEqual([
      renditionStorageKey(VIDEO, JOB, 1),
      thumbnailStorageKey(VIDEO, JOB, 1),
      posterStorageKey(VIDEO, JOB, 1),
    ]);
    const expires = Date.parse(result.expiresAt) - Date.now();
    expect(expires).toBeGreaterThan(0);
    expect(expires).toBeLessThanOrEqual(300_000);
  });

  it('returns 409 NOT_READY for the owner before READY and does not sign', async () => {
    const { service, storage } = setup({
      video: readyVideo({ processingStatus: 'PROCESSING' }),
    });
    await expect(statusOf(service.issueDirect(OWNER, VIDEO))).resolves.toMatchObject({
      status: 409,
      code: 'NOT_READY',
    });
    expect(storage.presignGetObject).not.toHaveBeenCalled();
    expect(storage.headObject).not.toHaveBeenCalled();
  });

  it('hides a private video from a stranger, moderator path, and anonymous caller', async () => {
    const { service, storage } = setup();
    for (const actor of [OTHER, null]) {
      const denied = await statusOf(service.issueDirect(actor, VIDEO));
      expect(denied).toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expect(denied.body).not.toContain(VIDEO);
      expect(denied.body).not.toContain('PRIVATE');
    }
    expect(storage.presignGetObject).not.toHaveBeenCalled();
  });

  it('allows a READY PRIVATE video when the server finds a room grant', async () => {
    const { service, storage } = setup({ roomGrant: true });
    await expect(service.issueDirect(OTHER, VIDEO)).resolves.toMatchObject({
      renditionUrl: expect.stringContaining('https://playback.test/'),
    });
    expect(storage.presignGetObject).toHaveBeenCalledTimes(3);
  });

  it('refuses deleted, blocked, missing publication, and storage failure without signing a partial set', async () => {
    const deleted = setup({ video: readyVideo({ deletedAt: new Date() }) });
    await expect(statusOf(deleted.service.issueDirect(OWNER, VIDEO))).resolves.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(deleted.storage.presignGetObject).not.toHaveBeenCalled();

    const blocked = setup({
      video: readyVideo({ moderationStatus: 'PLAYBACK_BLOCKED' }),
    });
    await expect(statusOf(blocked.service.issueDirect(OWNER, VIDEO))).resolves.toMatchObject({
      status: 404,
    });

    const missing = setup({ files: files().slice(0, 2) });
    await expect(statusOf(missing.service.issueDirect(OWNER, VIDEO))).resolves.toMatchObject({
      status: 503,
      code: 'STORAGE_UNAVAILABLE',
    });
    expect(missing.storage.presignGetObject).not.toHaveBeenCalled();

    const absent = setup({ headExists: false });
    await expect(statusOf(absent.service.issueDirect(OWNER, VIDEO))).resolves.toMatchObject({
      status: 503,
    });
    expect(absent.storage.presignGetObject).not.toHaveBeenCalled();

    const failed = setup({
      presignError: new StorageError(StorageErrorCode.UNAVAILABLE, 'presignGetObject'),
    });
    const failure = await statusOf(failed.service.issueDirect(OWNER, VIDEO));
    expect(failure.status).toBe(503);
    expect(failure.body).not.toContain('https://');
  });

  it('rejects a malformed video id before reading storage', async () => {
    const { service, prisma, storage } = setup();
    await expect(statusOf(service.issueDirect(OWNER, 'not-a-uuid'))).resolves.toMatchObject({
      status: 400,
      code: 'VALIDATION',
    });
    expect(prisma.video.findUnique).not.toHaveBeenCalled();
    expect(storage.presignGetObject).not.toHaveBeenCalled();
  });
});
