import { describe, expect, it } from 'vitest';
import {
  assertFfmpeg51Arguments,
  fitInside,
  imageArguments,
  planEncode,
  probeArguments,
  renditionArguments,
} from './encode-plan.js';
import type { MediaInspection } from './media-probe.js';

function media(overrides: Partial<MediaInspection> = {}): MediaInspection {
  return {
    byteSize: 1_000,
    durationSeconds: 2,
    formatName: 'mov,mp4',
    videoCodec: 'h264',
    codedWidth: 1920,
    codedHeight: 1080,
    displayWidth: 1920,
    displayHeight: 1080,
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
    ...overrides,
  };
}

describe('planEncode', () => {
  it('keeps 1920x1080 and does not raise 30 fps', () => {
    const plan = planEncode(media());
    expect(plan.outputWidth).toBe(1920);
    expect(plan.outputHeight).toBe(1080);
    expect(plan.frameRateCap).toBeNull();
    expect(plan.videoFilter).not.toContain('fps=');
    expect(plan.includeAudio).toBe(true);
  });

  it('keeps a portrait frame inside 1080x1920', () => {
    const plan = planEncode(
      media({
        codedWidth: 1080,
        codedHeight: 1920,
        displayWidth: 1080,
        displayHeight: 1920,
        hasAudio: false,
        audioCodec: null,
      }),
    );
    expect(plan.outputWidth).toBe(1080);
    expect(plan.outputHeight).toBe(1920);
    expect(plan.includeAudio).toBe(false);
    expect(renditionArguments(plan)).toContain('-an');
    expect(renditionArguments(plan)).not.toContain('aac');
  });

  it('does not upscale 640x360', () => {
    const plan = planEncode(
      media({
        codedWidth: 640,
        codedHeight: 360,
        displayWidth: 640,
        displayHeight: 360,
      }),
    );
    expect(plan.outputWidth).toBe(640);
    expect(plan.outputHeight).toBe(360);
    expect(plan.poster).toEqual({ width: 640, height: 360 });
  });

  it('scales 3840x2160 down to 1920x1080', () => {
    const plan = planEncode(
      media({
        codedWidth: 3840,
        codedHeight: 2160,
        displayWidth: 3840,
        displayHeight: 2160,
      }),
    );
    expect(plan).toMatchObject({ outputWidth: 1920, outputHeight: 1080 });
  });

  it('caps fps above 30 and preserves a lower source fps', () => {
    expect(planEncode(media({ frameRate: 60 })).frameRateCap).toBe(30);
    expect(planEncode(media({ frameRate: 12 })).frameRateCap).toBeNull();
    expect(planEncode(media({ frameRate: 60 })).videoFilter.startsWith('fps=30')).toBe(
      true,
    );
  });

  it('makes odd dimensions even without upscaling', () => {
    const plan = planEncode(
      media({
        codedWidth: 1919,
        codedHeight: 1080,
        displayWidth: 1919,
        displayHeight: 1080,
      }),
    );
    expect(plan.outputWidth).toBe(1918);
    expect(plan.outputHeight).toBe(1080);
    expect(plan.outputWidth % 2).toBe(0);
  });

  it('uses display size for a rotated landscape source', () => {
    const plan = planEncode(
      media({
        codedWidth: 1920,
        codedHeight: 1080,
        displayWidth: 1080,
        displayHeight: 1920,
        rotationDegrees: 90,
      }),
    );
    expect(plan.outputWidth).toBe(1080);
    expect(plan.outputHeight).toBe(1920);
  });

  it('builds libx264, aac, faststart, and webp arguments from the plan only', () => {
    const plan = planEncode(media());
    const rendition = renditionArguments(plan);
    expect(rendition).toEqual(
      expect.arrayContaining([
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-maxrate',
        '8M',
        '-bufsize',
        '16M',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
      ]),
    );
    expect(rendition).toContain('-protocol_whitelist');
    expect(rendition).toContain('-threads');
    const threadAt = rendition.indexOf('-threads');
    expect(rendition[threadAt + 1]).toBe('2');
    expect(rendition.filter((token) => token === '-threads').length).toBe(2);
    expect(imageArguments(plan, 'thumbnail')).toContain('libwebp');
    expect(imageArguments(plan, 'poster')).toContain('poster.webp');
    expect(fitInside(100, 100, 1920, 1080)).toEqual({ width: 100, height: 100 });
    expect(() => assertFfmpeg51Arguments(renditionArguments(plan, 2))).not.toThrow();
    expect(() => assertFfmpeg51Arguments(imageArguments(plan, 'thumbnail', { threads: 2 }))).not.toThrow();
    expect(() => assertFfmpeg51Arguments(probeArguments())).not.toThrow();
    expect(() => assertFfmpeg51Arguments(['-hwaccel', 'cuda'])).toThrow(/5\.1/);
  });
});
