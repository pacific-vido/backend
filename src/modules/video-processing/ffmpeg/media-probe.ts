import { WorkerErrorCode } from '../worker.errors.js';
import {
  MAX_DURATION_SECONDS,
  MAX_INPUT_BYTES,
  MAX_LONG_SIDE_PX,
} from '../worker.constants.js';

const DENIED_FORMATS = new Set([
  'concat',
  'hls',
  'dash',
  'rtsp',
  'rtp',
  'srtp',
  'mmsh',
  'mmst',
  'rtmp',
  'data',
  'subfile',
]);

/** MP4 and MOV share the mov demuxer. Matroska and WebM are the other local inputs. */
const SUPPORTED_FORMATS = new Set([
  'mov',
  'mp4',
  'm4a',
  '3gp',
  '3g2',
  'mj2',
  'matroska',
  'webm',
]);

export interface MediaInspection {
  byteSize: number;
  durationSeconds: number;
  formatName: string;
  videoCodec: string;
  videoStreamIndex: number;
  codedWidth: number;
  codedHeight: number;
  displayWidth: number;
  displayHeight: number;
  rotationDegrees: number;
  frameRate: number;
  pixelFormat: string;
  hasAudio: boolean;
  audioCodec: string | null;
  audioStreamIndex: number | null;
  videoStreams: number;
  audioStreams: number;
  otherStreams: number;
}

export function parseProbeJson(
  payload: unknown,
  byteSize: number,
): MediaInspection | WorkerErrorCode {
  if (!isRecord(payload)) {
    return WorkerErrorCode.INPUT_INVALID;
  }
  const format = isRecord(payload.format) ? payload.format : undefined;
  const streams = Array.isArray(payload.streams) ? payload.streams : [];
  const formatName = typeof format?.format_name === 'string' ? format.format_name : '';
  if (formatName.length === 0 || hasDeniedFormat(formatName)) {
    return WorkerErrorCode.INPUT_PROTOCOL;
  }
  if (!hasSupportedFormat(formatName)) {
    return WorkerErrorCode.INPUT_INVALID;
  }
  const selected = selectPrimaryVideo(streams);
  if (selected === null) {
    return WorkerErrorCode.INPUT_INVALID;
  }
  const video = selected.stream;
  const codedWidth = asPositiveInt(video.width);
  const codedHeight = asPositiveInt(video.height);
  if (codedWidth === undefined || codedHeight === undefined) {
    return WorkerErrorCode.INPUT_INVALID;
  }
  const rotationDegrees = readRotation(video);
  const sarWidth = applySampleAspect(codedWidth, video.sample_aspect_ratio);
  const swapped = rotationDegrees === 90 || rotationDegrees === 270;
  const displayWidth = swapped ? codedHeight : sarWidth;
  const displayHeight = swapped ? sarWidth : codedHeight;
  const durationSeconds = readDuration(format?.duration, video.duration);
  const frameRate = readFrameRate(video.avg_frame_rate, video.r_frame_rate);
  if (
    durationSeconds === undefined ||
    frameRate === undefined ||
    displayWidth < 2 ||
    displayHeight < 2
  ) {
    return WorkerErrorCode.INPUT_INVALID;
  }
  const audio = selectPrimaryAudio(streams);
  const audioCodec =
    audio !== null && typeof audio.stream.codec_name === 'string'
      ? audio.stream.codec_name
      : null;
  const counts = countStreams(streams, selected.index, audio?.index ?? null);
  if (videoCodecEmpty(video)) {
    return WorkerErrorCode.INPUT_INVALID;
  }
  return {
    byteSize,
    durationSeconds,
    formatName,
    videoCodec: video.codec_name as string,
    videoStreamIndex: selected.index,
    codedWidth,
    codedHeight,
    displayWidth,
    displayHeight,
    rotationDegrees,
    frameRate,
    pixelFormat: typeof video.pix_fmt === 'string' ? video.pix_fmt : '',
    hasAudio: audioCodec !== null,
    audioCodec,
    audioStreamIndex: audio === null || audioCodec === null ? null : audio.index,
    videoStreams: counts.video,
    audioStreams: counts.audio,
    otherStreams: counts.other,
  };
}

export function inputRejection(
  media: MediaInspection,
): WorkerErrorCode | null {
  if (media.byteSize > Number(MAX_INPUT_BYTES)) {
    return WorkerErrorCode.INPUT_TOO_LARGE;
  }
  if (media.durationSeconds > MAX_DURATION_SECONDS) {
    return WorkerErrorCode.INPUT_TOO_LONG;
  }
  const longSide = Math.max(media.displayWidth, media.displayHeight);
  if (longSide > MAX_LONG_SIDE_PX) {
    return WorkerErrorCode.INPUT_RESOLUTION;
  }
  if (hasDeniedFormat(media.formatName)) {
    return WorkerErrorCode.INPUT_PROTOCOL;
  }
  return null;
}

function hasDeniedFormat(formatName: string): boolean {
  return formatTokens(formatName).some((token) => DENIED_FORMATS.has(token));
}

function hasSupportedFormat(formatName: string): boolean {
  return formatTokens(formatName).some((token) => SUPPORTED_FORMATS.has(token));
}

function formatTokens(formatName: string): string[] {
  return formatName.split(',').map((token) => token.trim().toLowerCase());
}

function selectPrimaryVideo(
  streams: readonly unknown[],
): { stream: Record<string, unknown>; index: number } | null {
  let best: { stream: Record<string, unknown>; index: number; area: number } | null =
    null;
  for (let index = 0; index < streams.length; index += 1) {
    const stream = streams[index];
    if (!isRecord(stream) || stream.codec_type !== 'video' || isAttachedPicture(stream)) {
      continue;
    }
    const width = asPositiveInt(stream.width) ?? 0;
    const height = asPositiveInt(stream.height) ?? 0;
    const area = width * height;
    if (best === null || area > best.area) {
      best = { stream, index, area };
    }
  }
  return best === null ? null : { stream: best.stream, index: best.index };
}

function selectPrimaryAudio(
  streams: readonly unknown[],
): { stream: Record<string, unknown>; index: number } | null {
  for (let index = 0; index < streams.length; index += 1) {
    const stream = streams[index];
    if (isRecord(stream) && stream.codec_type === 'audio' && !isAttachedPicture(stream)) {
      return { stream, index };
    }
  }
  return null;
}

function isAttachedPicture(stream: Record<string, unknown>): boolean {
  const disposition = isRecord(stream.disposition) ? stream.disposition : undefined;
  return disposition?.attached_pic === 1 || disposition?.attached_pic === true;
}

function countStreams(
  streams: readonly unknown[],
  videoIndex: number,
  audioIndex: number | null,
): { video: number; audio: number; other: number } {
  let video = 0;
  let audio = 0;
  let other = 0;
  streams.forEach((stream, index) => {
    if (!isRecord(stream)) {
      other += 1;
      return;
    }
    if (stream.codec_type === 'video' && !isAttachedPicture(stream)) {
      video += 1;
      return;
    }
    if (stream.codec_type === 'audio' && !isAttachedPicture(stream)) {
      audio += 1;
      return;
    }
    if (index !== videoIndex && index !== audioIndex) {
      other += 1;
    }
  });
  return { video, audio, other };
}

function videoCodecEmpty(stream: Record<string, unknown>): boolean {
  return typeof stream.codec_name !== 'string' || stream.codec_name.length === 0;
}

function readRotation(stream: Record<string, unknown>): number {
  const tags = isRecord(stream.tags) ? stream.tags : undefined;
  const tagged = tags?.rotate;
  if (typeof tagged === 'string' && /^-?\d+$/.test(tagged)) {
    return normalizeRotation(Number(tagged));
  }
  if (typeof tagged === 'number') {
    return normalizeRotation(tagged);
  }
  const sideData = Array.isArray(stream.side_data_list)
    ? stream.side_data_list
    : [];
  for (const item of sideData) {
    if (isRecord(item) && typeof item.rotation === 'number') {
      return normalizeRotation(item.rotation);
    }
  }
  return 0;
}

function normalizeRotation(value: number): number {
  const turned = ((Math.round(value) % 360) + 360) % 360;
  if (turned === 90 || turned === 180 || turned === 270) {
    return turned;
  }
  return 0;
}

function applySampleAspect(width: number, sar: unknown): number {
  if (typeof sar !== 'string' || sar === '1:1' || sar === '0:1' || sar === 'N/A') {
    return width;
  }
  const [rawNum, rawDen] = sar.split(':');
  const num = Number(rawNum);
  const den = Number(rawDen);
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    return width;
  }
  return Math.max(2, Math.round((width * num) / den));
}

function readDuration(formatDuration: unknown, streamDuration: unknown): number | undefined {
  const value = asPositiveNumber(formatDuration) ?? asPositiveNumber(streamDuration);
  return value;
}

function readFrameRate(avg: unknown, raw: unknown): number | undefined {
  return parseRatio(avg) ?? parseRatio(raw);
}

function parseRatio(value: unknown): number | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const [rawNum, rawDen] = value.split('/');
  const num = Number(rawNum);
  const den = Number(rawDen);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) {
    return undefined;
  }
  return num / den;
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function asPositiveNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
