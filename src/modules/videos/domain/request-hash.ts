import { createHash } from 'node:crypto';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function videoCreateRequestHash(input: {
  title: string;
  description: string;
  declaredByteSize: bigint;
  mimeType: string;
  fileFingerprint: string;
  roomId: string | null;
}): string {
  return sha256Hex(
    canonical({
      declaredByteSize: input.declaredByteSize.toString(),
      description: input.description,
      fileFingerprint: input.fileFingerprint,
      mimeType: input.mimeType,
      roomId: input.roomId,
      title: input.title,
    }),
  );
}

export function uploadCreateRequestHash(input: {
  videoId: string;
  declaredByteSize: bigint;
  mimeType: string;
  fileFingerprint: string;
}): string {
  return sha256Hex(
    canonical({
      declaredByteSize: input.declaredByteSize.toString(),
      fileFingerprint: input.fileFingerprint,
      mimeType: input.mimeType,
      videoId: input.videoId,
    }),
  );
}

function canonical(value: Record<string, string | null>): string {
  const keys = Object.keys(value).sort();
  const ordered: Record<string, string | null> = {};
  for (const key of keys) {
    const field = value[key];
    ordered[key] = field === undefined ? null : field;
  }
  return JSON.stringify(ordered);
}
