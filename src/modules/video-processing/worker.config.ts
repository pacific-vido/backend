import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NodeEnv } from '../../config/env.validation.js';
import {
  DEFAULT_ENCODE_TIMEOUT_SECONDS,
  DEFAULT_FFMPEG_THREADS,
  DEFAULT_HEARTBEAT_SECONDS,
  DEFAULT_LEASE_SECONDS,
  DEFAULT_LISTEN_HOST,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_PROBE_TIMEOUT_SECONDS,
  DEFAULT_SHUTDOWN_TIMEOUT_SECONDS,
  DEFAULT_WORKER_PORT,
  LISTEN_HOSTS,
  MAX_FFMPEG_THREADS,
  MIN_FFMPEG_THREADS,
  WORKER_CONCURRENCY,
  type ListenHost,
} from './worker.constants.js';
import { WorkerError, WorkerErrorCode } from './worker.errors.js';

const NODE_ENVS = ['development', 'test', 'production'] as const;

export interface WorkerEnvironment {
  NODE_ENV: NodeEnv;
  ffmpegPath: string;
  ffprobePath: string;
  videoTempDir: string;
  port: number;
  listenHost: ListenHost;
  concurrency: typeof WORKER_CONCURRENCY;
  leaseSeconds: number;
  heartbeatSeconds: number;
  maxAttempts: number;
  shutdownTimeoutSeconds: number;
  pollIntervalMs: number;
  probeTimeoutSeconds: number;
  encodeTimeoutSeconds: number;
  /** Preliminary. A large host CPU count must not raise this by itself. */
  ffmpegThreads: number;
}

@Injectable()
export class WorkerSettings {
  readonly env: WorkerEnvironment;

  constructor(config: ConfigService) {
    this.env = readWorkerEnvironment(config);
  }
}

export function validateWorkerEnv(
  config: Record<string, unknown>,
): WorkerEnvironment {
  const errors: string[] = [];
  const nodeEnv = readNodeEnv(config.NODE_ENV, errors);
  const ffmpegPath = readExecutable(config.FFMPEG_PATH, 'FFMPEG_PATH', errors);
  const ffprobePath = readExecutable(
    config.FFPROBE_PATH,
    'FFPROBE_PATH',
    errors,
  );
  const videoTempDir = readTempDir(config.VIDEO_TEMP_DIR, errors);
  const port = readInteger(
    config.WORKER_PORT,
    'WORKER_PORT',
    1,
    65535,
    DEFAULT_WORKER_PORT,
    errors,
  );
  const listenHost = readListenHost(config.WORKER_LISTEN_HOST, errors);
  const concurrency = readConcurrency(config.WORKER_CONCURRENCY, errors);
  const leaseSeconds = readInteger(
    config.WORKER_LEASE_SECONDS,
    'WORKER_LEASE_SECONDS',
    30,
    600,
    DEFAULT_LEASE_SECONDS,
    errors,
  );
  const heartbeatSeconds = readInteger(
    config.WORKER_HEARTBEAT_SECONDS,
    'WORKER_HEARTBEAT_SECONDS',
    5,
    600,
    DEFAULT_HEARTBEAT_SECONDS,
    errors,
  );
  const maxAttempts = readInteger(
    config.WORKER_MAX_ATTEMPTS,
    'WORKER_MAX_ATTEMPTS',
    1,
    10,
    DEFAULT_MAX_ATTEMPTS,
    errors,
  );
  const shutdownTimeoutSeconds = readInteger(
    config.WORKER_SHUTDOWN_TIMEOUT_SECONDS,
    'WORKER_SHUTDOWN_TIMEOUT_SECONDS',
    5,
    120,
    DEFAULT_SHUTDOWN_TIMEOUT_SECONDS,
    errors,
  );
  const pollIntervalMs = readInteger(
    config.WORKER_POLL_INTERVAL_MS,
    'WORKER_POLL_INTERVAL_MS',
    100,
    60_000,
    DEFAULT_POLL_INTERVAL_MS,
    errors,
  );
  const probeTimeoutSeconds = readInteger(
    config.VIDEO_PROBE_TIMEOUT_SECONDS,
    'VIDEO_PROBE_TIMEOUT_SECONDS',
    5,
    600,
    DEFAULT_PROBE_TIMEOUT_SECONDS,
    errors,
  );
  const encodeTimeoutSeconds = readInteger(
    config.VIDEO_ENCODE_TIMEOUT_SECONDS,
    'VIDEO_ENCODE_TIMEOUT_SECONDS',
    30,
    86_400,
    DEFAULT_ENCODE_TIMEOUT_SECONDS,
    errors,
  );
  const ffmpegThreads = readInteger(
    config.FFMPEG_THREADS,
    'FFMPEG_THREADS',
    MIN_FFMPEG_THREADS,
    MAX_FFMPEG_THREADS,
    DEFAULT_FFMPEG_THREADS,
    errors,
  );
  const drainingSeconds = readOptionalInteger(
    config.RAILWAY_DEPLOYMENT_DRAINING_SECONDS,
    'RAILWAY_DEPLOYMENT_DRAINING_SECONDS',
    1,
    3600,
    errors,
  );

  if (
    heartbeatSeconds !== undefined &&
    leaseSeconds !== undefined &&
    heartbeatSeconds >= leaseSeconds
  ) {
    errors.push(
      'WORKER_HEARTBEAT_SECONDS must be lower than WORKER_LEASE_SECONDS',
    );
  }
  if (
    drainingSeconds !== undefined &&
    shutdownTimeoutSeconds !== undefined &&
    shutdownTimeoutSeconds >= drainingSeconds
  ) {
    errors.push(
      'WORKER_SHUTDOWN_TIMEOUT_SECONDS must be lower than RAILWAY_DEPLOYMENT_DRAINING_SECONDS',
    );
  }

  if (errors.length > 0 || nodeEnv === undefined) {
    throw new Error(`Invalid worker environment: ${errors.join('; ')}`);
  }

  return {
    NODE_ENV: nodeEnv,
    ffmpegPath: ffmpegPath as string,
    ffprobePath: ffprobePath as string,
    videoTempDir: videoTempDir as string,
    port: port as number,
    listenHost,
    concurrency: concurrency as typeof WORKER_CONCURRENCY,
    leaseSeconds: leaseSeconds as number,
    heartbeatSeconds: heartbeatSeconds as number,
    maxAttempts: maxAttempts as number,
    shutdownTimeoutSeconds: shutdownTimeoutSeconds as number,
    pollIntervalMs: pollIntervalMs as number,
    probeTimeoutSeconds: probeTimeoutSeconds as number,
    encodeTimeoutSeconds: encodeTimeoutSeconds as number,
    ffmpegThreads: ffmpegThreads as number,
  };
}

function readWorkerEnvironment(config: ConfigService): WorkerEnvironment {
  const nodeEnv = config.get<NodeEnv>('NODE_ENV');
  const ffmpegPath = config.get<string>('ffmpegPath');
  const ffprobePath = config.get<string>('ffprobePath');
  const videoTempDir = config.get<string>('videoTempDir');
  const port = config.get<number>('port');
  const listenHost = config.get<ListenHost>('listenHost');
  const concurrency = config.get<number>('concurrency');
  const leaseSeconds = config.get<number>('leaseSeconds');
  const heartbeatSeconds = config.get<number>('heartbeatSeconds');
  const maxAttempts = config.get<number>('maxAttempts');
  const shutdownTimeoutSeconds = config.get<number>('shutdownTimeoutSeconds');
  const pollIntervalMs = config.get<number>('pollIntervalMs');
  const probeTimeoutSeconds = config.get<number>('probeTimeoutSeconds');
  const encodeTimeoutSeconds = config.get<number>('encodeTimeoutSeconds');
  const ffmpegThreads = config.get<number>('ffmpegThreads');
  if (
    nodeEnv === undefined ||
    ffmpegPath === undefined ||
    ffprobePath === undefined ||
    videoTempDir === undefined ||
    port === undefined ||
    listenHost === undefined ||
    concurrency !== WORKER_CONCURRENCY ||
    leaseSeconds === undefined ||
    heartbeatSeconds === undefined ||
    maxAttempts === undefined ||
    shutdownTimeoutSeconds === undefined ||
    pollIntervalMs === undefined ||
    probeTimeoutSeconds === undefined ||
    encodeTimeoutSeconds === undefined ||
    ffmpegThreads === undefined
  ) {
    throw new WorkerError(WorkerErrorCode.INVALID_CONFIG);
  }
  return {
    NODE_ENV: nodeEnv,
    ffmpegPath,
    ffprobePath,
    videoTempDir,
    port,
    listenHost,
    concurrency,
    leaseSeconds,
    heartbeatSeconds,
    maxAttempts,
    shutdownTimeoutSeconds,
    pollIntervalMs,
    probeTimeoutSeconds,
    encodeTimeoutSeconds,
    ffmpegThreads,
  };
}

function readNodeEnv(value: unknown, errors: string[]): NodeEnv | undefined {
  const matched = NODE_ENVS.find((env) => env === value);
  if (matched === undefined) {
    errors.push('NODE_ENV must be one of: development, test, production');
    return undefined;
  }
  return matched;
}

function readExecutable(
  value: unknown,
  name: string,
  errors: string[],
): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push(`${name} must be an absolute path to a file`);
    return undefined;
  }
  if (value !== value.trim() || hasControlCharacter(value) || value.includes('..')) {
    errors.push(`${name} must be an absolute path to a file`);
    return undefined;
  }
  if (!path.isAbsolute(value)) {
    errors.push(`${name} must be an absolute path to a file`);
    return undefined;
  }
  let stats;
  try {
    stats = lstatSync(value);
  } catch {
    errors.push(`${name} must be an absolute path to a file`);
    return undefined;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    errors.push(`${name} must be an absolute path to a file`);
    return undefined;
  }
  return path.resolve(value);
}

function readTempDir(value: unknown, errors: string[]): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push('VIDEO_TEMP_DIR must be an absolute directory path');
    return undefined;
  }
  if (value !== value.trim() || hasControlCharacter(value) || value.includes('..')) {
    errors.push('VIDEO_TEMP_DIR must be an absolute directory path');
    return undefined;
  }
  if (!path.isAbsolute(value)) {
    errors.push('VIDEO_TEMP_DIR must be an absolute directory path');
    return undefined;
  }
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) {
    errors.push('VIDEO_TEMP_DIR must not be a filesystem root');
    return undefined;
  }
  if (existsSync(resolved)) {
    let stats;
    try {
      stats = lstatSync(resolved);
    } catch {
      errors.push('VIDEO_TEMP_DIR must be an absolute directory path');
      return undefined;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      errors.push('VIDEO_TEMP_DIR must be an absolute directory path');
      return undefined;
    }
  }
  return resolved;
}

function readListenHost(value: unknown, errors: string[]): ListenHost {
  if (value === undefined || value === '') {
    return DEFAULT_LISTEN_HOST;
  }
  const matched = LISTEN_HOSTS.find((host) => host === value);
  if (matched !== undefined) {
    return matched;
  }
  errors.push('WORKER_LISTEN_HOST must be 127.0.0.1 or 0.0.0.0');
  return DEFAULT_LISTEN_HOST;
}

function readConcurrency(
  value: unknown,
  errors: string[],
): typeof WORKER_CONCURRENCY | undefined {
  if (value === undefined || value === '') {
    return WORKER_CONCURRENCY;
  }
  const parsed = readRawInteger(value);
  if (parsed !== WORKER_CONCURRENCY) {
    errors.push('WORKER_CONCURRENCY must be 1 until a load test allows more');
    return undefined;
  }
  return WORKER_CONCURRENCY;
}

function readInteger(
  value: unknown,
  name: string,
  min: number,
  max: number,
  fallback: number,
  errors: string[],
): number | undefined {
  if (value === undefined || value === '') {
    return fallback;
  }
  const parsed = readRawInteger(value);
  if (parsed === undefined || parsed < min || parsed > max) {
    errors.push(`${name} must be an integer from ${min} to ${max}`);
    return undefined;
  }
  return parsed;
}

function readOptionalInteger(
  value: unknown,
  name: string,
  min: number,
  max: number,
  errors: string[],
): number | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  const parsed = readRawInteger(value);
  if (parsed === undefined || parsed < min || parsed > max) {
    errors.push(`${name} must be an integer from ${min} to ${max}`);
    return undefined;
  }
  return parsed;
}

function readRawInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : undefined;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
}
