import { describe, expect, it } from 'vitest';
import {
  posterStorageKey,
  renditionStorageKey,
  thumbnailStorageKey,
} from '../../storage/storage-key.factory.js';
import { selectPublishedPlaybackFiles } from './playback-files.js';

const VIDEO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';
const BUCKET = 'pacificvido-dev-videos';

function published() {
  return [
    {
      videoId: VIDEO,
      kind: 'RENDITION',
      bucket: BUCKET,
      storageKey: renditionStorageKey(VIDEO, JOB, 2),
      mimeType: 'video/mp4',
    },
    {
      videoId: VIDEO,
      kind: 'THUMBNAIL',
      bucket: BUCKET,
      storageKey: thumbnailStorageKey(VIDEO, JOB, 2),
      mimeType: 'image/webp',
    },
    {
      videoId: VIDEO,
      kind: 'POSTER',
      bucket: BUCKET,
      storageKey: posterStorageKey(VIDEO, JOB, 2),
      mimeType: 'image/webp',
    },
  ];
}

describe('published playback files', () => {
  it('selects the coherent published rendition, thumbnail, and poster', () => {
    expect(selectPublishedPlaybackFiles(VIDEO, BUCKET, published())).toEqual({
      renditionKey: renditionStorageKey(VIDEO, JOB, 2),
      thumbnailKey: thumbnailStorageKey(VIDEO, JOB, 2),
      posterKey: posterStorageKey(VIDEO, JOB, 2),
    });
  });

  it('refuses a missing kind, the original, a foreign video, or another bucket', () => {
    const files = published();
    expect(
      selectPublishedPlaybackFiles(VIDEO, BUCKET, files.slice(0, 2)),
    ).toBeNull();
    expect(
      selectPublishedPlaybackFiles(VIDEO, BUCKET, [
        ...files,
        {
          videoId: VIDEO,
          kind: 'ORIGINAL',
          bucket: BUCKET,
          storageKey: `videos/${VIDEO}/original/${JOB}`,
          mimeType: 'video/mp4',
        },
      ]),
    ).toEqual({
      renditionKey: renditionStorageKey(VIDEO, JOB, 2),
      thumbnailKey: thumbnailStorageKey(VIDEO, JOB, 2),
      posterKey: posterStorageKey(VIDEO, JOB, 2),
    });
    expect(
      selectPublishedPlaybackFiles(
        VIDEO,
        BUCKET,
        files.map((file) =>
          file.kind === 'RENDITION' ? { ...file, videoId: OTHER } : file,
        ),
      ),
    ).toBeNull();
    expect(
      selectPublishedPlaybackFiles(
        VIDEO,
        BUCKET,
        files.map((file) =>
          file.kind === 'POSTER'
            ? { ...file, bucket: 'pacificvido-prod-videos' }
            : file,
        ),
      ),
    ).toBeNull();
  });

  it('refuses incoherent job identity and a guessed original key', () => {
    const files = published();
    expect(
      selectPublishedPlaybackFiles(
        VIDEO,
        BUCKET,
        files.map((file) =>
          file.kind === 'RENDITION'
            ? {
                ...file,
                storageKey: renditionStorageKey(VIDEO, OTHER, 2),
              }
            : file,
        ),
      ),
    ).toBeNull();
    expect(
      selectPublishedPlaybackFiles(
        VIDEO,
        BUCKET,
        files.map((file) =>
          file.kind === 'RENDITION'
            ? {
                ...file,
                storageKey: `videos/${VIDEO}/original/${JOB}`,
              }
            : file,
        ),
      ),
    ).toBeNull();
  });
});
