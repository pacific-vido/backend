import { describe, expect, it } from 'vitest';
import { listHasName } from './ffmpeg-capabilities.js';

const ENCODERS = `
Encoders:
 V..... libx264              libx264 H.264 / AVC
 A..... aac                  AAC (Advanced Audio Coding)
 A..... libfdk_aac           AAC (not this build)
 V..... libwebp              libwebp WebP image
`;

const FILTERS = `
Filters:
 TS scale            V->V       Scale the input video size
 T. fps              V->V       Force constant framerate
 .. format           V->V       Convert the input video
`;

const MUXERS = `
File formats:
  E mov,mp4,m4a,3gp,3g2,mj2 QuickTime / MOV
`;

const DEMUXERS = `
File formats:
 D  mov,mp4,m4a,3gp,3g2,mj2 QuickTime / MOV
 D  matroska,webm           Matroska / WebM
`;

describe('listHasName', () => {
  it('matches encoder, filter, muxer, and demuxer names', () => {
    expect(listHasName(ENCODERS, 'libx264')).toBe(true);
    expect(listHasName(ENCODERS, 'aac')).toBe(true);
    expect(listHasName(ENCODERS, 'libfdk_aac')).toBe(true);
    expect(listHasName(ENCODERS, 'libwebp')).toBe(true);
    expect(listHasName(FILTERS, 'scale')).toBe(true);
    expect(listHasName(FILTERS, 'fps')).toBe(true);
    expect(listHasName(FILTERS, 'format')).toBe(true);
    expect(listHasName(MUXERS, 'mp4')).toBe(true);
    expect(listHasName(DEMUXERS, 'webm')).toBe(true);
    expect(listHasName(DEMUXERS, 'mov')).toBe(true);
  });

  it('does not treat a description as the tool name', () => {
    expect(listHasName(' V..... h264_nvenc NVIDIA H264', 'libx264')).toBe(false);
  });
});
