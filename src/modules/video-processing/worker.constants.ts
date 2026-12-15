import { ORIGINAL_BYTE_LIMIT } from '../videos/domain/limits.js';

/**
 * The ordinary worker process does not claim jobs. A test queue opts in
 * through WorkerModule.forQueue after the local-database guard.
 */
export const PROCESSING_QUEUE_ENABLED = false as const;

/** One heavy encode per process until a load test says otherwise. */
export const WORKER_CONCURRENCY = 1;

export const DEFAULT_WORKER_PORT = 3010;
export const DEFAULT_LISTEN_HOST = '127.0.0.1';
export const DEFAULT_LEASE_SECONDS = 60;
export const DEFAULT_HEARTBEAT_SECONDS = 20;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_SHUTDOWN_TIMEOUT_SECONDS = 30;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const MAX_QUEUE_ERROR_BACKOFF_MS = 30_000;
export const QUEUE_LOCK_TIMEOUT_MS = 5_000;
export const RECOVERY_BATCH_SIZE = 10;
export const QUEUE_CONFIRM_VALUE = 'pacificvido-queue';
export const RETRY_BACKOFF_FIRST_SECONDS = 30;
export const RETRY_BACKOFF_SECOND_SECONDS = 120;
export const RETRY_BACKOFF_CAP_SECONDS = 86_400;
export const DEFAULT_PROBE_TIMEOUT_SECONDS = 60;
export const DEFAULT_ENCODE_TIMEOUT_SECONDS = 7_200;

export const PROCESS_GRACE_MS = 5_000;
export const PROCESS_OUTPUT_LIMIT_BYTES = 1_048_576;
export const MAX_PROCESS_ARGUMENTS = 64;

export const MAX_ATTEMPT_NUMBER = 10_000;
export const MAX_INPUT_BYTES = ORIGINAL_BYTE_LIMIT;
export const MAX_DURATION_SECONDS = 60 * 60;
export const MAX_LONG_SIDE_PX = 3840;
export const LANDSCAPE_BOX = { width: 1920, height: 1080 } as const;
export const PORTRAIT_BOX = { width: 1080, height: 1920 } as const;
export const MAX_OUTPUT_FPS = 30;
export const PROFILE_CRF = 23;
export const PROFILE_PRESET = 'veryfast';
export const PROFILE_MAXRATE = '8M';
export const PROFILE_BUFSIZE = '16M';
export const PROFILE_AUDIO_BITRATE = '128k';

/**
 * Preliminary cap for a 2 vCPU worker. The host CPU count is not the limit.
 * Not an Accepted encode setting.
 */
export const DEFAULT_FFMPEG_THREADS = 2;
export const MIN_FFMPEG_THREADS = 1;
export const MAX_FFMPEG_THREADS = 8;

/** Destructive orphan deletion stays off unless a separate confirmation is set. */
export const ORPHAN_SWEEP_CONFIRM_VALUE = 'pacificvido-orphan-sweep';
export const DEFAULT_ORPHAN_GRACE_SECONDS = 2 * 60 * 60;
export const ORPHAN_BATCH_LIMIT = 20;
/** One sweep walks this many pages, then the next sweep continues or wraps. */
export const ORPHAN_MAX_PAGES = 50;
/** Claim never raises attempts above the configured max. Wider rows are left untouched. */
export const ORPHAN_MAX_ATTEMPTS = 10;

export const THUMBNAIL_BOX = { width: 320, height: 180 } as const;
export const POSTER_BOX = { width: 1280, height: 720 } as const;

/**
 * Infrastructure readiness only checks that the disk can be measured and is
 * not already full. The multi-gigabyte job recommendation is separate.
 */
export const INFRASTRUCTURE_MIN_FREE_BYTES = 512 * 1024 * 1024;

export const VIDEO_BITRATE_CAP_BPS = 8_000_000;
export const AUDIO_BITRATE_CAP_BPS = 128_000;
export const DERIVATIVE_RESERVE_BYTES = 8 * 1024 * 1024;
export const DISK_SLACK_BYTES = 1024 * 1024 * 1024;

export const ATTEMPT_FILES = {
  input: 'original.input',
  rendition: 'rendition.mp4',
  thumbnail: 'thumbnail.webp',
  poster: 'poster.webp',
} as const;

export const LISTEN_HOSTS = ['127.0.0.1', '0.0.0.0'] as const;
export type ListenHost = (typeof LISTEN_HOSTS)[number];
