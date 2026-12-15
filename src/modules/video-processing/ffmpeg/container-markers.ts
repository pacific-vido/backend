export type FastStartState = 'yes' | 'no' | 'unknown';

/** True when a top-level `moov` box appears before `mdat`. */
export function mp4FastStart(buffer: Buffer): FastStartState {
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const size32 = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (!/^[a-zA-Z0-9 ]{4}$/.test(type)) {
      return 'unknown';
    }
    if (type === 'moov') {
      return 'yes';
    }
    if (type === 'mdat') {
      return 'no';
    }
    let size = size32;
    if (size32 === 1) {
      if (offset + 16 > buffer.length) {
        return 'unknown';
      }
      const large = buffer.readBigUInt64BE(offset + 8);
      if (large > BigInt(buffer.length)) {
        return 'unknown';
      }
      size = Number(large);
    } else if (size32 === 0) {
      return 'unknown';
    }
    if (size < 8) {
      return 'unknown';
    }
    offset += size;
  }
  return 'unknown';
}

export function isWebp(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  );
}
