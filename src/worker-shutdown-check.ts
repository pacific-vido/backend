import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planEncode, probeArguments, renditionArguments } from './modules/video-processing/ffmpeg/encode-plan.js';
import { parseProbeJson } from './modules/video-processing/ffmpeg/media-probe.js';
import { ProcessRunner } from './modules/video-processing/ffmpeg/process-runner.js';
import {
  assertCleanupPath,
  assertShutdownExercise,
  childEnvironHasSecret,
} from './modules/video-processing/shutdown-exercise.js';
import { TemporaryStorage } from './modules/video-processing/temporary-storage/temporary-storage.js';
import { validateWorkerEnv } from './modules/video-processing/worker.config.js';
import type { WorkerSettings } from './modules/video-processing/worker.config.js';
import { DEFAULT_WORKER_PORT } from './modules/video-processing/worker.constants.js';
import { isWorkerError, WorkerErrorCode } from './modules/video-processing/worker.errors.js';

/**
 * Linux SIGTERM exercise for a child process this script spawns.
 * It does not accept an external pid and it does not signal the worker on
 * WORKER_PORT. Run it from a Railway shell:
 *
 *   node dist/worker-shutdown-check.js
 *
 * Exit 0 when the child FFmpeg group is gone, the attempt directory is
 * removed, and the child environment had no application secrets.
 * Exit 2 on Windows or when the exercise is refused before any signal.
 */

const EXERCISE_BUDGET_MS = 20_000;

async function main(): Promise<number> {
  if (process.argv.includes('--subject')) {
    return subject();
  }
  if (process.argv.some((arg) => arg === '--pid' || arg.startsWith('--pid='))) {
    console.log('fail external-pid');
    return 2;
  }
  if (process.platform !== 'linux') {
    console.log('skip linux-sigterm not-linux');
    console.log('No process was signaled.');
    return 2;
  }
  return parent();
}

async function parent(): Promise<number> {
  const exercise = await mkdtemp(path.join(tmpdir(), 'pacificvido-sigterm-exercise-'));
  const work = path.join(exercise, 'work');
  await mkdir(work);
  try {
    assertCleanupPath(exercise, process.env.VIDEO_TEMP_DIR);
    const port = await freePort();
    const ffmpeg = findBinary('ffmpeg');
    const ffprobe = findBinary('ffprobe');
    const source = path.join(exercise, 'source.mp4');
    await synthesize(ffmpeg, source);
    const readyFile = path.join(exercise, 'ready.txt');
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        '--subject',
        `--port=${port}`,
        `--work=${work}`,
        `--source=${source}`,
        `--ffmpeg=${ffmpeg}`,
        `--ffprobe=${ffprobe}`,
        `--ready=${readyFile}`,
      ],
      {
        shell: false,
        stdio: 'ignore',
        env: {
          ...process.env,
          DATABASE_URL: 'postgresql://prod:canary-shutdown@db.example/railway',
          WORKER_DATABASE_URL: 'postgresql://prod:canary-worker@db.example/railway',
          JWT_SECRET: 'canary-jwt-secret',
          R2_SECRET_ACCESS_KEY: 'canary-r2-secret',
          R2_ACCESS_KEY_ID: 'canary-r2-access',
          R2_ACCOUNT_ID: 'canary-r2-account',
        },
      },
    );
    if (child.pid === undefined) {
      console.log('fail subject-pid');
      return 1;
    }
    assertShutdownExercise({
      port,
      workerPort: workerPort(),
      subjectPid: child.pid,
      callerPid: process.pid,
      externalPidRequested: false,
    });
    const ready = await waitForReady(readyFile);
    const ffmpegPid = Number(ready[0]);
    const attemptDir = ready[2] ?? '';
    if (!Number.isInteger(ffmpegPid) || ffmpegPid <= 0 || attemptDir.length === 0) {
      console.log('fail ready');
      child.kill('SIGKILL');
      return 1;
    }
    const environ = await readFile(`/proc/${ffmpegPid}/environ`).catch(() => null);
    if (environ === null || childEnvironHasSecret(environ)) {
      console.log('fail child-environment');
      child.kill('SIGTERM');
      return 1;
    }
    const group = await processGroup(ffmpegPid);
    const started = Date.now();
    child.kill('SIGTERM');
    const exitCode = await waitForExit(child, EXERCISE_BUDGET_MS);
    const elapsed = Date.now() - started;
    const ffmpegAlive = isAlive(ffmpegPid);
    const groupLeft = group === null ? [] : await pidsInGroup(group);
    const attemptLeft = existsSync(attemptDir);
    if (
      exitCode !== 0 ||
      elapsed >= EXERCISE_BUDGET_MS ||
      ffmpegAlive ||
      groupLeft.length > 0 ||
      attemptLeft
    ) {
      console.log(
        `fail sigterm exit=${exitCode ?? 'none'} elapsed=${elapsed} ffmpeg=${ffmpegAlive} group=${groupLeft.length} attempt=${attemptLeft}`,
      );
      if (isAlive(child.pid)) {
        child.kill('SIGKILL');
      }
      return 1;
    }
    console.log(`pass sigterm elapsed=${elapsed}`);
    console.log('pass process-group');
    console.log('pass cleanup');
    console.log('pass child-environment');
    return 0;
  } finally {
    assertCleanupPath(exercise, process.env.VIDEO_TEMP_DIR);
    await rm(exercise, { recursive: true, force: true });
  }
}

async function subject(): Promise<number> {
  const port = readArgNumber('port');
  const work = readArg('work');
  const source = readArg('source');
  const ffmpeg = readArg('ffmpeg');
  const ffprobe = readArg('ffprobe');
  const readyFile = readArg('ready');
  if (
    port === undefined ||
    work === undefined ||
    source === undefined ||
    ffmpeg === undefined ||
    ffprobe === undefined ||
    readyFile === undefined
  ) {
    return 1;
  }
  assertShutdownExercise({
    port,
    workerPort: workerPort(),
    subjectPid: process.pid,
    callerPid: process.ppid,
    externalPidRequested: false,
  });
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const env = validateWorkerEnv({
    NODE_ENV: 'production',
    FFMPEG_PATH: ffmpeg,
    FFPROBE_PATH: ffprobe,
    VIDEO_TEMP_DIR: work,
    WORKER_PORT: String(port),
    WORKER_LISTEN_HOST: '127.0.0.1',
    FFMPEG_THREADS: '2',
    VIDEO_ENCODE_TIMEOUT_SECONDS: '180',
  });
  const settings = { env } as WorkerSettings;
  const runner = new ProcessRunner(settings);
  const storage = new TemporaryStorage(settings);
  const paths = await storage.createAttempt(randomUUID(), 1);
  await copyFile(source, paths.input);
  let stopPromise: Promise<void> | null = null;
  const stop = (code: number): Promise<void> => {
    if (stopPromise === null) {
      stopPromise = (async () => {
        await runner.stopAll();
        await storage.cleanupTracked();
        server.close();
        process.exitCode = code;
      })();
    }
    return stopPromise;
  };
  process.once('SIGTERM', () => {
    void stop(0);
  });
  const probed = await runner.run({
    executable: 'ffprobe',
    args: probeArguments(),
    cwd: paths.directory,
    timeoutMs: 30_000,
  });
  const parsed = parseProbeJson(JSON.parse(probed.stdout) as unknown, (await stat(paths.input)).size);
  if (typeof parsed === 'string') {
    return 1;
  }
  const pending = runner.run({
    executable: 'ffmpeg',
    args: renditionArguments(planEncode(parsed), 2),
    cwd: paths.directory,
    timeoutMs: 180_000,
    onSpawn: (pid) => {
      void writeFile(readyFile, `${pid}\n${port}\n${paths.directory}\n`);
    },
  });
  const outcome = await pending.then(
    () => 'finished' as const,
    (error: unknown) => (isWorkerError(error) ? error.code : 'failed'),
  );
  const code =
    outcome === WorkerErrorCode.PROCESS_CANCELLED ? 0 : outcome === 'finished' ? 3 : 1;
  await stop(code);
  return code;
}

function workerPort(): number {
  const raw = process.env.WORKER_PORT;
  if (raw === undefined || raw === '' || !/^\d+$/.test(raw)) {
    return DEFAULT_WORKER_PORT;
  }
  return Number(raw);
}

function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  if (found === undefined) {
    return undefined;
  }
  const value = found.slice(prefix.length);
  return value.length > 0 ? value : undefined;
}

function readArgNumber(name: string): number | undefined {
  const value = readArg(name);
  if (value === undefined || !/^\d+$/.test(value)) {
    return undefined;
  }
  return Number(value);
}

async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const chosen = typeof address === 'object' && address !== null ? address.port : 0;
        server.close(() => resolve(chosen));
      });
    });
    if (port !== workerPort() && port !== DEFAULT_WORKER_PORT && port > 0) {
      return port;
    }
  }
  throw new Error('port');
}

async function waitForReady(file: string): Promise<string[]> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(file, 'utf8');
      const lines = text.split('\n').filter((line) => line.length > 0);
      if (lines.length >= 3) {
        return lines;
      }
    } catch {
      // The subject has not written the file yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('ready');
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function processGroup(pid: number): Promise<number | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    const group = Number(fields[2]);
    return Number.isInteger(group) && group > 0 ? group : null;
  } catch {
    return null;
  }
}

function pidsInGroup(group: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'pid=', '-g', String(group)], (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      resolve(
        stdout
          .split(/\s+/)
          .map((item) => Number(item))
          .filter((item) => item > 0),
      );
    });
  });
}

function findBinary(name: 'ffmpeg' | 'ffprobe'): string {
  const envName = name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  const fromEnv = process.env[envName];
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  const linux = `/usr/bin/${name}`;
  if (existsSync(linux)) {
    return linux;
  }
  const root = fileURLToPath(new URL('../tools/ffmpeg', import.meta.url));
  const found: string[] = [];
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.toLowerCase() === name || entry.name.toLowerCase() === `${name}.exe`) {
        found.push(full);
      }
    }
  };
  walk(root);
  const preferred = found.find((file) => file.includes(`${path.sep}bin${path.sep}`)) ?? found[0];
  if (preferred === undefined) {
    throw new Error('missing-binary');
  }
  return preferred;
}

function synthesize(ffmpeg: string, file: string): Promise<void> {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=640x360:rate=30:duration=20',
    '-an',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-f',
    'mp4',
    file,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { shell: false, stdio: 'ignore' });
    child.once('error', () => reject(new Error('fixture')));
    child.once('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error('fixture'));
    });
  });
}

const scriptEntry = process.argv[1];
if (
  scriptEntry !== undefined &&
  path.resolve(scriptEntry) === path.resolve(fileURLToPath(import.meta.url))
) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.log('fail setup');
      process.exitCode = 1;
    });
}
