import { describe, expect, it } from 'vitest';
import { assertProcessArguments } from './command-policy.js';
import { planEncode, renditionArguments } from './encode-plan.js';
import type { MediaInspection } from './media-probe.js';
import { WorkerError, WorkerErrorCode } from '../worker.errors.js';

const media: MediaInspection = {
  byteSize: 1000,
  durationSeconds: 2,
  formatName: 'mov,mp4',
  videoCodec: 'h264',
  codedWidth: 1280,
  codedHeight: 720,
  displayWidth: 1280,
  displayHeight: 720,
  rotationDegrees: 0,
  frameRate: 30,
  pixelFormat: 'yuv420p',
  hasAudio: true,
  audioCodec: 'aac',
  videoStreamIndex: 0,
  audioStreamIndex: 1,
  videoStreams: 1,
  audioStreams: 1,
  otherStreams: 0,
};

describe('assertProcessArguments', () => {
  it('allows the server-built rendition command', () => {
    expect(() =>
      assertProcessArguments(renditionArguments(planEncode(media))),
    ).not.toThrow();
  });

  it('rejects urls, playlists, concat, and paths outside the working directory', () => {
    const rejected = [
      ['-i', 'http://example.com/video.mp4'],
      ['-i', 'https://example.com/a'],
      ['-i', 'concat:a.mp4|b.mp4'],
      ['-f', 'concat', '-i', 'list.txt'],
      ['-protocol_whitelist', 'file,http', '-i', 'original.input'],
      ['-safe', '0', '-i', 'original.input'],
      ['-i', 'playlist.m3u8'],
      ['-i', '..\\original.input'],
      ['-i', 'D:\\secret\\original.input'],
      ['-i', '/etc/passwd'],
      ['-filter_complex_script', 'filter.txt', '-i', 'original.input'],
    ];
    for (const args of rejected) {
      expect(() => assertProcessArguments(args)).toThrow(WorkerError);
      try {
        assertProcessArguments(args);
      } catch (error) {
        expect(error).toMatchObject({
          code: WorkerErrorCode.PROCESS_ARGUMENTS,
        });
        expect((error as Error).message).toBe(WorkerErrorCode.PROCESS_ARGUMENTS);
      }
    }
  });
});
