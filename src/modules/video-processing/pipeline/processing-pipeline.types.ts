import type { DerivativeObjectMetadata } from '../../storage/storage.types.js';

export interface DerivativeRecord {
  bucket: string;
  storageKey: string;
  byteSize: bigint;
  mimeType: string;
  widthPx: number;
  heightPx: number;
  codec: string | null;
  durationMs: number | null;
  identity: DerivativeObjectMetadata;
}

export interface PipelineTimings {
  originalBytes: number;
  durationSeconds: number;
  width: number;
  height: number;
  sourceCodec: string;
  renditionBytes: number;
  thumbnailBytes: number;
  posterBytes: number;
  downloadMs: number;
  probeMs: number;
  encodeMs: number;
  imageMs: number;
  uploadMs: number;
  totalMs: number;
  peakTempBytes: number;
  workerRssBytes: number | null;
}

export const PIPELINE_CONFIRM_VALUE = 'pacificvido-pipeline';
