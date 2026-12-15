import { describe, expect, it } from 'vitest';
import { MAX_INPUT_BYTES } from '../worker.constants.js';
import { WorkerErrorCode } from '../worker.errors.js';
import { inputRejection, parseProbeJson, type MediaInspection } from './media-probe.js';

function probe(overrides: Record<string, unknown> = {}): unknown {
  return {
    format: { format_name: 'mov,mp4,m4a', duration: '2.0', ...overrides },
    streams: [
      {
        codec_type: 'video',
        codec_name: 'h264',
        width: 1280,
        height: 720,
        pix_fmt: 'yuv420p',
        avg_frame_rate: '30/1',
        duration: '2.0',
      },
      { codec_type: 'audio', codec_name: 'aac' },
    ],
  };
}

describe('parseProbeJson', () => {
  it('reads display size, fps, and audio', () => {
    const media = parseProbeJson(probe(), 1000);
    expect(media).toMatchObject({
      displayWidth: 1280,
      displayHeight: 720,
      frameRate: 30,
      hasAudio: true,
      rotationDegrees: 0,
    });
  });

  it('swaps dimensions for rotation metadata', () => {
    const payload = probe();
    const streams = (payload as { streams: Array<Record<string, unknown>> }).streams;
    streams[0].tags = { rotate: '-90' };
    const media = parseProbeJson(payload, 1000);
    expect(media).toMatchObject({
      rotationDegrees: 270,
      displayWidth: 720,
      displayHeight: 1280,
    });
  });

  it('uses the real video stream and skips an attached picture', () => {
    const media = parseProbeJson(
      {
        format: { format_name: 'mov,mp4,m4a', duration: '2.0' },
        streams: [
          {
            codec_type: 'video',
            codec_name: 'mjpeg',
            width: 160,
            height: 90,
            disposition: { attached_pic: 1 },
            avg_frame_rate: '1/1',
          },
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 1280,
            height: 720,
            pix_fmt: 'yuv420p',
            avg_frame_rate: '24/1',
            duration: '2.0',
          },
          { codec_type: 'audio', codec_name: 'aac' },
          { codec_type: 'subtitle', codec_name: 'mov_text' },
        ],
      },
      1000,
    );
    expect(media).toMatchObject({
      videoCodec: 'h264',
      videoStreamIndex: 1,
      displayWidth: 1280,
      displayHeight: 720,
      audioStreamIndex: 2,
      otherStreams: 2,
    });
  });

  it('rejects an unsupported container and a picture-only file', () => {
    expect(parseProbeJson(probe({ format_name: 'avi' }), 1000)).toBe(
      WorkerErrorCode.INPUT_INVALID,
    );
    expect(
      parseProbeJson(
        {
          format: { format_name: 'mov,mp4', duration: '1' },
          streams: [
            {
              codec_type: 'video',
              codec_name: 'mjpeg',
              width: 100,
              height: 100,
              disposition: { attached_pic: 1 },
              avg_frame_rate: '1/1',
            },
          ],
        },
        10,
      ),
    ).toBe(WorkerErrorCode.INPUT_INVALID);
  });

  it('rejects concat and a missing video stream before encode', () => {
    expect(parseProbeJson(probe({ format_name: 'concat' }), 1000)).toBe(
      WorkerErrorCode.INPUT_PROTOCOL,
    );
    expect(
      parseProbeJson(
        { format: { format_name: 'mov,mp4', duration: '1' }, streams: [] },
        10,
      ),
    ).toBe(WorkerErrorCode.INPUT_INVALID);
  });
});

describe('inputRejection', () => {
  const accepted: MediaInspection = {
    byteSize: Number(MAX_INPUT_BYTES),
    durationSeconds: 3600,
    formatName: 'mov,mp4',
    videoCodec: 'h264',
    codedWidth: 3840,
    codedHeight: 2160,
    displayWidth: 3840,
    displayHeight: 2160,
    rotationDegrees: 0,
    frameRate: 24,
    pixelFormat: 'yuv420p',
    hasAudio: false,
    audioCodec: null,
    videoStreamIndex: 0,
    audioStreamIndex: null,
    videoStreams: 1,
    audioStreams: 0,
    otherStreams: 0,
  };

  it('allows the preliminary maximums', () => {
    expect(inputRejection(accepted)).toBeNull();
  });

  it('rejects a longer side than 3840, a longer duration, and a larger file', () => {
    expect(inputRejection({ ...accepted, displayWidth: 3841 })).toBe(
      WorkerErrorCode.INPUT_RESOLUTION,
    );
    expect(inputRejection({ ...accepted, durationSeconds: 3600.01 })).toBe(
      WorkerErrorCode.INPUT_TOO_LONG,
    );
    expect(inputRejection({ ...accepted, byteSize: Number(MAX_INPUT_BYTES) + 1 })).toBe(
      WorkerErrorCode.INPUT_TOO_LARGE,
    );
  });
});
