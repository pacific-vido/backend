import { describe, expect, it } from 'vitest';
import { isWebp, mp4FastStart } from './container-markers.js';

function box(type: string, payload = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, payload]);
}

describe('container markers', () => {
  it('detects moov before mdat and rejects the opposite order', () => {
    expect(mp4FastStart(Buffer.concat([box('ftyp', Buffer.from('mp42')), box('moov'), box('mdat')]))).toBe(
      'yes',
    );
    expect(mp4FastStart(Buffer.concat([box('ftyp', Buffer.from('mp42')), box('mdat'), box('moov')]))).toBe(
      'no',
    );
  });

  it('recognises a WebP header', () => {
    const webp = Buffer.alloc(12);
    webp.write('RIFF', 0, 'latin1');
    webp.write('WEBP', 8, 'latin1');
    expect(isWebp(webp)).toBe(true);
    expect(isWebp(Buffer.from('not-webp'))).toBe(false);
  });
});
