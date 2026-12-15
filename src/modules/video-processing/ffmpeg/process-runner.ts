/**
 * Spawns the configured FFmpeg or FFprobe. Arguments are an array, the shell
 * is off, and the child environment omits application secrets.
 * `protocol_whitelist=file` and the working-directory check do not replace
 * container isolation for untrusted media.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { assertProcessArguments } from './command-policy.js';
import {
  PROCESS_GRACE_MS,
  PROCESS_OUTPUT_LIMIT_BYTES,
} from '../worker.constants.js';
import { WorkerError, WorkerErrorCode } from '../worker.errors.js';
import { WorkerSettings } from '../worker.config.js';

export const SECRET_ENV_NAMES = [
  'DATABASE_URL',
  'WORKER_DATABASE_URL',
  'JWT_SECRET',
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
  'R2_ENDPOINT',
  'SMTP_PASSWORD',
  'SMTP_USER',
  'EMAIL_FROM',
] as const;

export interface ProcessRunRequest {
  executable: 'ffmpeg' | 'ffprobe';
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
}

export interface ProcessRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
}

export const PROCESS_RUNNER_OPTIONS = Symbol('PROCESS_RUNNER_OPTIONS');

export interface ProcessRunnerOptions {
  gracePeriodMs?: number;
  outputLimitBytes?: number;
  spawnImpl?: typeof spawn;
}

type StopReason = 'abort' | 'timeout' | 'shutdown';

@Injectable()
export class ProcessRunner {
  private readonly active = new Set<ManagedProcess>();
  private readonly gracePeriodMs: number;
  private readonly outputLimitBytes: number;
  private readonly spawnImpl: typeof spawn;

  constructor(
    private readonly settings: WorkerSettings,
    @Optional() @Inject(PROCESS_RUNNER_OPTIONS) options?: ProcessRunnerOptions,
  ) {
    this.gracePeriodMs = options?.gracePeriodMs ?? PROCESS_GRACE_MS;
    this.outputLimitBytes =
      options?.outputLimitBytes ?? PROCESS_OUTPUT_LIMIT_BYTES;
    this.spawnImpl = options?.spawnImpl ?? spawn;
  }

  get activeCount(): number {
    return this.active.size;
  }

  async run(request: ProcessRunRequest): Promise<ProcessRunResult> {
    assertProcessArguments(request.args);
    if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1) {
      throw new WorkerError(WorkerErrorCode.PROCESS_ARGUMENTS);
    }
    const executable = this.executableFor(request.executable);
    const cwd = await this.resolveCwd(request.cwd);
    const childEnv = buildChildEnv(cwd);
    assertChildEnvHasNoSecrets(childEnv);
    const started = Date.now();
    let child: ChildProcess;
    try {
      child = this.spawnImpl(executable, [...request.args], spawnOptions(cwd, childEnv));
    } catch {
      throw new WorkerError(WorkerErrorCode.PROCESS_SPAWN_FAILED);
    }
    const managed = new ManagedProcess(
      child,
      this.gracePeriodMs,
      this.outputLimitBytes,
    );
    this.active.add(managed);
    if (child.pid !== undefined) {
      request.onSpawn?.(child.pid);
    }
    const timeout = setTimeout(() => {
      void managed.cancel('timeout');
    }, request.timeoutMs);
    const onAbort = (): void => {
      void managed.cancel('abort');
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });
    if (request.signal?.aborted) {
      onAbort();
    }
    try {
      const outcome = await managed.completed;
      if (outcome.spawnFailed) {
        throw new WorkerError(WorkerErrorCode.PROCESS_SPAWN_FAILED);
      }
      if (outcome.stopReason === 'timeout') {
        throw new WorkerError(WorkerErrorCode.PROCESS_TIMEOUT);
      }
      if (
        outcome.stopReason === 'abort' ||
        outcome.stopReason === 'shutdown'
      ) {
        throw new WorkerError(WorkerErrorCode.PROCESS_CANCELLED);
      }
      if (outcome.exitCode !== 0) {
        throw new WorkerError(WorkerErrorCode.PROCESS_FAILED);
      }
      return {
        exitCode: 0,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        stdoutTruncated: outcome.stdoutTruncated,
        stderrTruncated: outcome.stderrTruncated,
        durationMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener('abort', onAbort);
      this.active.delete(managed);
    }
  }

  async stopAll(): Promise<void> {
    const pending = [...this.active].map((process) => process.cancel('shutdown'));
    await Promise.all(pending);
  }

  private executableFor(kind: 'ffmpeg' | 'ffprobe'): string {
    return kind === 'ffmpeg'
      ? this.settings.env.ffmpegPath
      : this.settings.env.ffprobePath;
  }

  private async resolveCwd(cwd: string): Promise<string> {
    if (!path.isAbsolute(cwd) || cwd.includes('..')) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
    let stats;
    try {
      stats = await lstat(cwd);
    } catch {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
    const [realCwd, realRoot] = await Promise.all([
      realpath(cwd),
      realpath(this.settings.env.videoTempDir),
    ]);
    if (!isInside(realRoot, realCwd)) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
    return realCwd;
  }
}

export function buildChildEnv(cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    TEMP: cwd,
    TMP: cwd,
  };
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    if (systemRoot !== undefined) {
      env.SystemRoot = systemRoot;
      env.SYSTEMROOT = systemRoot;
    }
    const windir = process.env.WINDIR ?? systemRoot;
    if (windir !== undefined) {
      env.WINDIR = windir;
    }
  }
  return env;
}

function assertChildEnvHasNoSecrets(env: NodeJS.ProcessEnv): void {
  for (const name of SECRET_ENV_NAMES) {
    if (env[name] !== undefined) {
      throw new WorkerError(WorkerErrorCode.PROCESS_SPAWN_FAILED);
    }
  }
}

function spawnOptions(cwd: string, env: NodeJS.ProcessEnv): SpawnOptions {
  return {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // A new process group on POSIX lets SIGTERM reach FFmpeg's children
    // without signalling the worker. Windows uses taskkill /T instead.
    detached: process.platform !== 'win32',
  };
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

interface ProcessOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stopReason: StopReason | null;
  spawnFailed: boolean;
}

class ManagedProcess {
  readonly completed: Promise<ProcessOutcome>;
  private stopReason: StopReason | null = null;
  private forceTimer: ReturnType<typeof setTimeout> | undefined;
  private settle: ((outcome: ProcessOutcome) => void) | undefined;

  constructor(
    private readonly child: ChildProcess,
    private readonly gracePeriodMs: number,
    outputLimitBytes: number,
  ) {
    const stdout = collectBounded(child.stdout, outputLimitBytes);
    const stderr = collectBounded(child.stderr, outputLimitBytes);
    this.completed = new Promise((resolve) => {
      this.settle = resolve;
      child.once('error', () => {
        this.finish({
          exitCode: null,
          stdout: stdout.text(),
          stderr: stderr.text(),
          stdoutTruncated: stdout.truncated(),
          stderrTruncated: stderr.truncated(),
          stopReason: this.stopReason,
          spawnFailed: this.stopReason === null,
        });
      });
      child.once('close', (exitCode) => {
        this.finish({
          exitCode,
          stdout: stdout.text(),
          stderr: stderr.text(),
          stdoutTruncated: stdout.truncated(),
          stderrTruncated: stderr.truncated(),
          stopReason: this.stopReason,
          spawnFailed: false,
        });
      });
    });
  }

  cancel(reason: StopReason): Promise<void> {
    if (this.stopReason === null && this.child.exitCode === null && this.child.signalCode === null) {
      this.stopReason = reason;
      this.signalTree(false);
      this.forceTimer = setTimeout(() => {
        this.signalTree(true);
      }, this.gracePeriodMs);
    }
    return this.completed.then(() => undefined);
  }

  private finish(outcome: ProcessOutcome): void {
    if (this.forceTimer !== undefined) {
      clearTimeout(this.forceTimer);
      this.forceTimer = undefined;
    }
    this.settle?.(outcome);
    this.settle = undefined;
  }

  private signalTree(force: boolean): void {
    const pid = this.child.pid;
    if (pid === undefined) {
      return;
    }
    if (process.platform === 'win32') {
      const args = force
        ? ['/F', '/T', '/PID', String(pid)]
        : ['/T', '/PID', String(pid)];
      const killer = spawn('taskkill', args, {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', () => undefined);
      return;
    }
    const signal = force ? 'SIGKILL' : 'SIGTERM';
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // The process already exited.
      }
    }
  }
}

function collectBounded(
  stream: NodeJS.ReadableStream | null,
  limit: number,
): { text: () => string; truncated: () => boolean } {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  if (stream !== null) {
    if ('resume' in stream && typeof stream.resume === 'function') {
      stream.resume();
    }
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (size >= limit) {
        truncated = true;
        return;
      }
      const room = limit - size;
      if (buffer.length > room) {
        chunks.push(buffer.subarray(0, room));
        size = limit;
        truncated = true;
        return;
      }
      chunks.push(buffer);
      size += buffer.length;
    });
  }
  return {
    text: () => Buffer.concat(chunks).toString('utf8'),
    truncated: () => truncated,
  };
}
