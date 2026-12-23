import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { CompleteUploadDto } from './complete-upload.dto.js';
import { CreateUploadDto } from './create-upload.dto.js';
import { CreateVideoDto } from './create-video.dto.js';
import { IssuePartsDto } from './issue-parts.dto.js';
import { ListVideosQueryDto } from './list-videos-query.dto.js';
import { PlaybackBodyDto, PlaybackQueryDto } from './playback.dto.js';

const fingerprint = 'ab'.repeat(32);
const pipe = createAppValidationPipe();

async function transform<T>(
  metatype: new () => T,
  payload: object,
): Promise<T> {
  return pipe.transform(payload, { type: 'body', metatype });
}

describe('video upload DTOs', () => {
  it('accepts a library video and trims text', async () => {
    const result = await transform(CreateVideoDto, {
      title: '  Lesson  ',
      description: '  Notes  ',
      declaredByteSize: '1024',
      mimeType: 'video/mp4',
      fileFingerprint: fingerprint,
    });
    expect(result.title).toBe('Lesson');
    expect(result.description).toBe('Notes');
    expect(result.declaredByteSize).toBe('1024');
  });

  it('accepts quicktime and webm and rejects another mime', async () => {
    await expect(
      transform(CreateUploadDto, {
        declaredByteSize: 2048,
        mimeType: 'video/quicktime',
        fileFingerprint: fingerprint,
      }),
    ).resolves.toMatchObject({ mimeType: 'video/quicktime', declaredByteSize: '2048' });
    await expect(
      transform(CreateVideoDto, {
        title: 'Lesson',
        declaredByteSize: '10',
        mimeType: 'video/x-msvideo',
        fileFingerprint: fingerprint,
      }),
    ).rejects.toThrow();
  });

  it('rejects client storage fields, owner ids, and a bad fingerprint', async () => {
    await expect(
      transform(CreateVideoDto, {
        title: 'Lesson',
        declaredByteSize: '10',
        mimeType: 'video/webm',
        fileFingerprint: fingerprint,
        ownerId: '11111111-1111-4111-8111-111111111111',
        bucket: 'pacificvido-prod-videos',
        storageKey: 'videos/secret',
        uploadId: 'upload',
        partSize: 16,
        processingStatus: 'READY',
      }),
    ).rejects.toThrow();
    await expect(
      transform(CreateVideoDto, {
        title: 'Lesson',
        declaredByteSize: '10',
        mimeType: 'video/mp4',
        fileFingerprint: 'AB'.repeat(32),
      }),
    ).rejects.toThrow();
  });

  it('validates part numbers and complete parts', async () => {
    await expect(
      transform(IssuePartsDto, { partNumbers: [1, 2] }),
    ).resolves.toMatchObject({ partNumbers: [1, 2] });
    await expect(
      transform(IssuePartsDto, { partNumbers: [] }),
    ).rejects.toThrow();
    await expect(
      transform(CompleteUploadDto, {
        parts: [{ partNumber: 1, etag: '"abc"' }],
      }),
    ).resolves.toMatchObject({ parts: [{ partNumber: 1, etag: '"abc"' }] });
  });

  it('accepts a processing status filter and the page bounds', async () => {
    const queryPipe = createAppValidationPipe();
    const result = await queryPipe.transform(
      { page: '2', limit: '100', processingStatus: 'UPLOADING' },
      { type: 'query', metatype: ListVideosQueryDto },
    );
    expect(result).toMatchObject({
      page: 2,
      limit: 100,
      processingStatus: 'UPLOADING',
    });
  });

  it('accepts an empty playback body and rejects roomId', async () => {
    await expect(transform(PlaybackBodyDto, {})).resolves.toEqual({});
    await expect(
      transform(PlaybackBodyDto, { roomId: '11111111-1111-4111-8111-111111111111' }),
    ).rejects.toThrow();
    const queryPipe = createAppValidationPipe();
    await expect(
      queryPipe.transform(
        { roomId: '11111111-1111-4111-8111-111111111111' },
        { type: 'query', metatype: PlaybackQueryDto },
      ),
    ).rejects.toThrow();
  });
});
