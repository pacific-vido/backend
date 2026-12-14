import { describe, expect, it } from 'vitest';
import {
  originalStorageKey,
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from './storage-key.factory.js';
import { StorageError, StorageErrorCode } from './storage.errors.js';

const VIDEO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('storage key factory', () => {
  it('builds an original key from the video and session ids', () => {
    expect(originalStorageKey(VIDEO, OTHER)).toBe(
      `videos/${VIDEO}/original/${OTHER}`,
    );
  });

  it('builds rendition, thumbnail, and poster keys for an attempt', () => {
    expect(renditionStorageKey(VIDEO, OTHER, 2)).toBe(
      `videos/${VIDEO}/renditions/${OTHER}/attempt-2.mp4`,
    );
    expect(thumbnailStorageKey(VIDEO, OTHER, 1)).toBe(
      `videos/${VIDEO}/thumbnails/${OTHER}/attempt-1.webp`,
    );
    expect(posterStorageKey(VIDEO, OTHER, 10_000)).toBe(
      `videos/${VIDEO}/posters/${OTHER}/attempt-10000.webp`,
    );
  });

  it('lowercases uuid letters and keeps the key inside the database check', () => {
    const key = originalStorageKey(VIDEO.toUpperCase(), OTHER);
    expect(key).toBe(`videos/${VIDEO}/original/${OTHER}`);
    expect(key.startsWith('/')).toBe(false);
    expect(key.includes('..')).toBe(false);
    expect(key.includes('://')).toBe(false);
    expect(key.includes('\\')).toBe(false);
    expect(key.startsWith('videos/')).toBe(true);
    expect(key.length).toBeLessThanOrEqual(1024);
  });

  it('rejects a uuid, an attempt, and a traversal value without echoing them', () => {
    const secret = '../super-secret-path';
    for (const value of [secret, 'not-a-uuid', `${VIDEO} `, VIDEO.slice(0, -1)]) {
      let message = '';
      try {
        originalStorageKey(value, OTHER);
      } catch (error: unknown) {
        message = error instanceof Error ? error.message : '';
        expect(error).toBeInstanceOf(StorageError);
        expect((error as StorageError).code).toBe(
          StorageErrorCode.INVALID_REQUEST,
        );
      }
      expect(message).not.toContain(secret);
      expect(message.length).toBeGreaterThan(0);
    }

    expect(() => renditionStorageKey(VIDEO, OTHER, 0)).toThrow(StorageError);
    expect(() => thumbnailStorageKey(VIDEO, OTHER, -1)).toThrow(StorageError);
    expect(() => posterStorageKey(VIDEO, OTHER, 1.5)).toThrow(StorageError);
    expect(() => renditionStorageKey(VIDEO, OTHER, 10_001)).toThrow(StorageError);
  });
});
