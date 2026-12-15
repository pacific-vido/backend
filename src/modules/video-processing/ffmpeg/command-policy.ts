import { WorkerError, WorkerErrorCode } from '../worker.errors.js';
import { MAX_PROCESS_ARGUMENTS } from '../worker.constants.js';

const DENIED_FORMAT_FLAGS = new Set([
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

const PLAYLIST_EXTENSION = /\.(?:m3u8?|ffconcat|concat)$/i;

/**
 * Rejects argument strings that could open a network URL, a playlist, or a
 * path outside the working directory. This is not a container sandbox.
 */
export function assertProcessArguments(args: readonly string[]): void {
  if (args.length === 0 || args.length > MAX_PROCESS_ARGUMENTS) {
    throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
  }
  for (const arg of args) {
    if (!isSafeToken(arg)) {
      throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
    }
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];
    if (arg === '-f' && next !== undefined && DENIED_FORMAT_FLAGS.has(next.toLowerCase())) {
      throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
    }
    if (arg === '-protocol_whitelist' && next !== 'file') {
      throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
    }
    if (arg === '-safe' && next === '0') {
      throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
    }
    if (
      arg === '-filter_complex_script' ||
      arg === '-filter_script:v' ||
      arg === '-filter_script:a'
    ) {
      throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
    }
  }
  if (args.includes('-i')) {
    const whitelistAt = args.indexOf('-protocol_whitelist');
    if (args[whitelistAt + 1] !== 'file') {
      throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
    }
  }
}

function isSafeToken(arg: string): boolean {
  if (arg.length === 0 || arg.length > 1024) {
    return false;
  }
  if (arg.includes('\0') || arg.includes('\n') || arg.includes('\r')) {
    return false;
  }
  if (arg.includes('..') || arg.includes('://')) {
    return false;
  }
  if (arg.startsWith('/') || arg.startsWith('\\')) {
    return false;
  }
  if (/^[A-Za-z]:[\\/]/.test(arg)) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(arg)) {
    return false;
  }
  if (PLAYLIST_EXTENSION.test(arg)) {
    return false;
  }
  return true;
}
