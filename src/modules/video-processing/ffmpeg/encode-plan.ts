import {
  DEFAULT_FFMPEG_THREADS,
  LANDSCAPE_BOX,
  MAX_FFMPEG_THREADS,
  MAX_OUTPUT_FPS,
  MIN_FFMPEG_THREADS,
  PORTRAIT_BOX,
  POSTER_BOX,
  PROFILE_AUDIO_BITRATE,
  PROFILE_BUFSIZE,
  PROFILE_CRF,
  PROFILE_MAXRATE,
  PROFILE_PRESET,
  THUMBNAIL_BOX,
} from '../worker.constants.js';
import { WorkerError, WorkerErrorCode } from '../worker.errors.js';
import type { MediaInspection } from './media-probe.js';

export interface FrameSize {
  width: number;
  height: number;
}

export interface EncodePlan {
  outputWidth: number;
  outputHeight: number;
  frameRateCap: number | null;
  includeAudio: boolean;
  videoMap: string;
  audioMap: string | null;
  videoFilter: string;
  thumbnail: FrameSize;
  poster: FrameSize;
}

const IMAGE_SOURCES = new Set(['original.input', 'rendition.mp4']);

export function planEncode(media: MediaInspection): EncodePlan {
  const landscape = media.displayWidth >= media.displayHeight;
  const box = landscape ? LANDSCAPE_BOX : PORTRAIT_BOX;
  const output = fitInside(
    media.displayWidth,
    media.displayHeight,
    box.width,
    box.height,
  );
  const frameRateCap = media.frameRate > MAX_OUTPUT_FPS + 0.05 ? MAX_OUTPUT_FPS : null;
  const thumbnailBox = landscape
    ? THUMBNAIL_BOX
    : { width: THUMBNAIL_BOX.height, height: THUMBNAIL_BOX.width };
  const posterBox = landscape
    ? POSTER_BOX
    : { width: POSTER_BOX.height, height: POSTER_BOX.width };
  const filters = [
    frameRateCap === null ? null : `fps=${frameRateCap}`,
    `scale=${output.width}:${output.height}:flags=lanczos`,
    'format=yuv420p',
  ].filter((part): part is string => part !== null);
  const videoMap = streamMap(media.videoStreamIndex);
  const audioMap =
    media.hasAudio && media.audioStreamIndex !== null
      ? streamMap(media.audioStreamIndex)
      : null;
  return {
    outputWidth: output.width,
    outputHeight: output.height,
    frameRateCap,
    includeAudio: media.hasAudio && audioMap !== null,
    videoMap,
    audioMap,
    videoFilter: filters.join(','),
    thumbnail: fitInside(
      media.displayWidth,
      media.displayHeight,
      thumbnailBox.width,
      thumbnailBox.height,
    ),
    poster: fitInside(
      media.displayWidth,
      media.displayHeight,
      posterBox.width,
      posterBox.height,
    ),
  };
}

export function fitInside(
  sourceWidth: number,
  sourceHeight: number,
  boxWidth: number,
  boxHeight: number,
): FrameSize {
  const scale = Math.min(1, boxWidth / sourceWidth, boxHeight / sourceHeight);
  let width = Math.floor(sourceWidth * scale);
  let height = Math.floor(sourceHeight * scale);
  width -= width % 2;
  height -= height % 2;
  return {
    width: Math.max(2, width),
    height: Math.max(2, height),
  };
}

export function renditionArguments(
  plan: EncodePlan,
  threads: number = DEFAULT_FFMPEG_THREADS,
): string[] {
  const threadCount = readThreadCount(threads);
  return [
    '-hide_banner',
    '-nostdin',
    '-filter_threads',
    String(threadCount),
    '-threads',
    String(threadCount),
    '-protocol_whitelist',
    'file',
    '-y',
    '-i',
    'original.input',
    '-map',
    plan.videoMap,
    ...(plan.includeAudio && plan.audioMap !== null
      ? ['-map', plan.audioMap, '-c:a', 'aac', '-b:a', PROFILE_AUDIO_BITRATE]
      : ['-an']),
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-vf',
    plan.videoFilter,
    '-c:v',
    'libx264',
    '-threads',
    String(threadCount),
    '-preset',
    PROFILE_PRESET,
    '-crf',
    String(PROFILE_CRF),
    '-maxrate',
    PROFILE_MAXRATE,
    '-bufsize',
    PROFILE_BUFSIZE,
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    'rendition.mp4',
  ];
}

/** About 10% of the duration, kept inside the file. Very short inputs use the first frame. */
export function stillFrameOffsetSeconds(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0.25) {
    return 0;
  }
  const target = durationSeconds * 0.1;
  const latest = Math.max(0, durationSeconds - 0.05);
  return Math.min(target, latest);
}

export function imageArguments(
  plan: EncodePlan,
  kind: 'thumbnail' | 'poster',
  options?: { source?: string; seekSeconds?: number; threads?: number },
): string[] {
  const source = options?.source ?? 'original.input';
  const threadCount = readThreadCount(options?.threads ?? DEFAULT_FFMPEG_THREADS);
  if (!IMAGE_SOURCES.has(source)) {
    throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
  }
  const size = kind === 'thumbnail' ? plan.thumbnail : plan.poster;
  const filename = kind === 'thumbnail' ? 'thumbnail.webp' : 'poster.webp';
  const seek = options?.seekSeconds ?? 0;
  const seekArgs =
    Number.isFinite(seek) && seek > 0 ? ['-ss', seek.toFixed(3)] : [];
  return [
    '-hide_banner',
    '-nostdin',
    '-filter_threads',
    String(threadCount),
    '-threads',
    String(threadCount),
    '-protocol_whitelist',
    'file',
    '-y',
    ...seekArgs,
    '-i',
    source,
    '-map',
    plan.videoMap,
    '-frames:v',
    '1',
    '-vf',
    `scale=${size.width}:${size.height}:flags=lanczos,format=yuv420p`,
    '-an',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-c:v',
    'libwebp',
    '-threads',
    String(threadCount),
    '-quality',
    '75',
    '-f',
    'webp',
    filename,
  ];
}

export function probeArguments(filename = 'original.input'): string[] {
  if (filename !== 'original.input' && filename !== 'rendition.mp4' && filename !== 'thumbnail.webp' && filename !== 'poster.webp') {
    throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
  }
  return [
    '-hide_banner',
    '-v',
    'error',
    '-protocol_whitelist',
    'file',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filename,
  ];
}

/** Options that the pipeline must not grow into. FFmpeg 5.1 is the Railway binary. */
const FFMPEG_51_BANNED_ARGUMENTS = [
  '-hwaccel',
  '-hwaccel_output_format',
  '-vaapi_device',
  '-filter_complex',
  '-filter_complex_script',
  '-fps_mode',
] as const;

export function assertFfmpeg51Arguments(args: readonly string[]): void {
  for (const arg of args) {
    if (FFMPEG_51_BANNED_ARGUMENTS.some((banned) => arg === banned)) {
      throw new Error('FFmpeg argument is not in the 5.1 pipeline');
    }
  }
  const inputAt = args.indexOf('-i');
  if (inputAt >= 0) {
    const whitelistAt = args.indexOf('-protocol_whitelist');
    if (whitelistAt < 0 || whitelistAt > inputAt || args[whitelistAt + 1] !== 'file') {
      throw new Error('FFmpeg input is missing protocol_whitelist file');
    }
  }
}

function readThreadCount(value: number): number {
  if (
    !Number.isInteger(value) ||
    value < MIN_FFMPEG_THREADS ||
    value > MAX_FFMPEG_THREADS
  ) {
    throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
  }
  return value;
}

function streamMap(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > 64) {
    throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
  }
  return `0:${index}`;
}
