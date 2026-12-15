import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWorkerEnv, type WorkerEnvironment } from './modules/video-processing/worker.config.js';
import type { WorkerSettings } from './modules/video-processing/worker.config.js';
import { FfmpegCapabilities } from './modules/video-processing/ffmpeg/ffmpeg-capabilities.js';
import {
  assertFfmpeg51Arguments,
  imageArguments,
  planEncode,
  probeArguments,
  renditionArguments,
} from './modules/video-processing/ffmpeg/encode-plan.js';
import { ProcessRunner } from './modules/video-processing/ffmpeg/process-runner.js';
import { parseProbeJson, type MediaInspection } from './modules/video-processing/ffmpeg/media-probe.js';
import { MediaValidationService } from './modules/video-processing/pipeline/media-validation.service.js';
import { isPipelineError } from './modules/video-processing/pipeline/processing-pipeline.errors.js';
import { VideoImagesService } from './modules/video-processing/pipeline/video-images.service.js';
import { childEnvironHasSecret } from './modules/video-processing/shutdown-exercise.js';
import { TemporaryStorage } from './modules/video-processing/temporary-storage/temporary-storage.js';
import { isWorkerError, WorkerErrorCode } from './modules/video-processing/worker.errors.js';

/**
 * Railway console check. It does not open PostgreSQL or R2.
 * Fixture files are synthesized with lavfi. Encode, probe, and validation
 * go through the application plan, ProcessRunner, and MediaValidationService.
 *
 *   node dist/ffmpeg-runtime-verify.js
 */

interface Check {
  name: string;
  status: 'pass' | 'fail' | 'skip';
  detail: string;
}

async function main(): Promise<number> {
  const root = await mkdtemp(path.join(tmpdir(), 'pacificvido-ffmpeg-verify-'));
  const checks: Check[] = [];
  try {
    const ffmpeg = findBinary('ffmpeg');
    const ffprobe = findBinary('ffprobe');
    const env = validateWorkerEnv({
      NODE_ENV: 'production',
      FFMPEG_PATH: ffmpeg,
      FFPROBE_PATH: ffprobe,
      VIDEO_TEMP_DIR: root,
      WORKER_PORT: '3099',
      WORKER_LISTEN_HOST: '127.0.0.1',
      FFMPEG_THREADS: process.env.FFMPEG_THREADS ?? '2',
      VIDEO_PROBE_TIMEOUT_SECONDS: '60',
      VIDEO_ENCODE_TIMEOUT_SECONDS: '180',
    });
    const settings = { env } as WorkerSettings;
    const runner = new ProcessRunner(settings);
    const storage = new TemporaryStorage(settings);
    const validation = new MediaValidationService(runner, settings);
    const images = new VideoImagesService(runner, settings);
    const capabilities = new FfmpegCapabilities(runner, settings);
    await storage.assertRoot();
    const report = await capabilities.detect();
    checks.push({
      name: 'capabilities',
      status: report.ready ? 'pass' : 'fail',
      detail: report.ffmpegVersion ?? 'unavailable',
    });
    assertFfmpeg51Arguments(probeArguments());
    const landscape = await synthesize(ffmpeg, root, {
      name: 'landscape.mp4',
      size: '1280x720',
      rate: 30,
      duration: 2,
      audio: true,
    });
    const portrait = await synthesize(ffmpeg, root, {
      name: 'portrait.mp4',
      size: '720x1280',
      rate: 30,
      duration: 1,
      audio: false,
    });
    const rotated = await synthesize(ffmpeg, root, {
      name: 'rotated.mp4',
      size: '1280x720',
      rate: 30,
      duration: 1,
      audio: false,
    });
    await stampQuarterTurn(rotated);
    const highFrameRate = await synthesize(ffmpeg, root, {
      name: 'fps.mp4',
      size: '640x360',
      rate: 60,
      duration: 1,
      audio: false,
    });
    const longClip = await synthesize(ffmpeg, root, {
      name: 'long.mp4',
      size: '640x360',
      rate: 30,
      duration: 12,
      audio: false,
    });
    await runCase(checks, 'landscape-aac-faststart', () =>
      encodeCase({
        runner,
        storage,
        validation,
        images,
        env,
        source: landscape,
        expectAudio: true,
        expectPortrait: false,
      }),
    );
    await runCase(checks, 'portrait-silent', () =>
      encodeCase({
        runner,
        storage,
        validation,
        images,
        env,
        source: portrait,
        expectAudio: false,
        expectPortrait: true,
      }),
    );
    await runCase(checks, 'rotation', () =>
      rotationCase({ runner, storage, validation, source: rotated }),
    );
    await runCase(checks, 'fps-cap', () =>
      fpsCase({
        runner,
        storage,
        validation,
        images,
        env,
        source: highFrameRate,
      }),
    );
    await runCase(checks, 'abort-signal', () =>
      cancelCase({ runner, storage, env, source: longClip, mode: 'abort' }),
    );
    await runCase(checks, 'timeout', () =>
      cancelCase({ runner, storage, env, source: longClip, mode: 'timeout' }),
    );
    await runCase(checks, 'child-environment', () => secretCase(runner, storage, landscape));
    const failed = checks.some((check) => check.status === 'fail');
    for (const check of checks) {
      console.log(`${check.status} ${check.name} ${check.detail}`);
    }
    return failed ? 1 : 0;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.name : 'Error';
    console.log(`fail setup ${detail}`);
    for (const check of checks) {
      console.log(`${check.status} ${check.name} ${check.detail}`);
    }
    return 1;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function encodeCase(input: {
  runner: ProcessRunner;
  storage: TemporaryStorage;
  validation: MediaValidationService;
  images: VideoImagesService;
  env: WorkerEnvironment;
  source: string;
  expectAudio: boolean;
  expectPortrait: boolean;
}): Promise<string> {
  const jobId = randomUUID();
  const paths = await input.storage.createAttempt(jobId, 1);
  await copyFile(input.source, paths.input);
  const signal = new AbortController().signal;
  const inspected = await input.validation.inspectInput(paths.directory, (await stat(paths.input)).size, signal);
  const plan = planEncode(inspected.media);
  const args = renditionArguments(plan, input.env.ffmpegThreads);
  assertFfmpeg51Arguments(args);
  assertFfmpeg51Arguments(imageArguments(plan, 'thumbnail', { source: 'rendition.mp4', threads: input.env.ffmpegThreads }));
  if (plan.includeAudio !== input.expectAudio) {
    throw new Error('audio');
  }
  if ((plan.outputHeight > plan.outputWidth) !== input.expectPortrait) {
    throw new Error('orientation');
  }
  const encoded = await input.runner.run({
    executable: 'ffmpeg',
    args,
    cwd: paths.directory,
    timeoutMs: input.env.encodeTimeoutSeconds * 1000,
    signal,
  });
  if (input.env.ffmpegThreads === 2 && !encoded.stderr.includes('threads=2')) {
    throw new Error('threads');
  }
  const renditionSize = (await stat(paths.rendition)).size;
  await input.validation.inspectRendition({
    directory: paths.directory,
    byteSize: renditionSize,
    plan,
    source: inspected.media,
    signal,
  });
  await input.images.create({
    directory: paths.directory,
    plan,
    durationSeconds: inspected.media.durationSeconds,
    signal,
  });
  const thumbnailSize = (await stat(paths.thumbnail)).size;
  const posterSize = (await stat(paths.poster)).size;
  await input.validation.inspectImage({
    directory: paths.directory,
    filename: 'thumbnail.webp',
    expectedWidth: plan.thumbnail.width,
    expectedHeight: plan.thumbnail.height,
    byteSize: thumbnailSize,
    signal,
  });
  await input.validation.inspectImage({
    directory: paths.directory,
    filename: 'poster.webp',
    expectedWidth: plan.poster.width,
    expectedHeight: plan.poster.height,
    byteSize: posterSize,
    signal,
  });
  await input.storage.cleanupAttempt(jobId, 1);
  return `${plan.outputWidth}x${plan.outputHeight}`;
}

async function rotationCase(input: {
  runner: ProcessRunner;
  storage: TemporaryStorage;
  validation: MediaValidationService;
  source: string;
}): Promise<string> {
  const jobId = randomUUID();
  const paths = await input.storage.createAttempt(jobId, 1);
  await copyFile(input.source, paths.input);
  const signal = new AbortController().signal;
  const inspected = await input.validation.inspectInput(paths.directory, (await stat(paths.input)).size, signal);
  const media = inspected.media;
  const quarter = media.rotationDegrees === 90 || media.rotationDegrees === 270;
  if (!quarter || media.displayWidth !== media.codedHeight || media.displayHeight !== media.codedWidth) {
    throw new Error('rotation');
  }
  const plan = planEncode(media);
  if (plan.outputHeight <= plan.outputWidth) {
    throw new Error('portrait-plan');
  }
  const payload = JSON.parse(
    (
      await input.runner.run({
        executable: 'ffprobe',
        args: probeArguments(),
        cwd: paths.directory,
        timeoutMs: 30_000,
        signal,
      })
    ).stdout,
  ) as unknown;
  const parsed = parseProbeJson(payload, media.byteSize);
  if (typeof parsed === 'string' || parsed.rotationDegrees !== media.rotationDegrees) {
    throw new Error('probe-json');
  }
  await input.storage.cleanupAttempt(jobId, 1);
  return `rotation=${media.rotationDegrees}`;
}

async function fpsCase(input: {
  runner: ProcessRunner;
  storage: TemporaryStorage;
  validation: MediaValidationService;
  images: VideoImagesService;
  env: WorkerEnvironment;
  source: string;
}): Promise<string> {
  const jobId = randomUUID();
  const paths = await input.storage.createAttempt(jobId, 1);
  await copyFile(input.source, paths.input);
  const signal = new AbortController().signal;
  const inspected = await input.validation.inspectInput(paths.directory, (await stat(paths.input)).size, signal);
  const plan = planEncode(inspected.media);
  if (plan.frameRateCap !== 30 || !plan.videoFilter.includes('fps=30')) {
    throw new Error('fps-plan');
  }
  const args = renditionArguments(plan, input.env.ffmpegThreads);
  assertFfmpeg51Arguments(args);
  await input.runner.run({
    executable: 'ffmpeg',
    args,
    cwd: paths.directory,
    timeoutMs: input.env.encodeTimeoutSeconds * 1000,
    signal,
  });
  await input.validation.inspectRendition({
    directory: paths.directory,
    byteSize: (await stat(paths.rendition)).size,
    plan,
    source: inspected.media,
    signal,
  });
  await input.storage.cleanupAttempt(jobId, 1);
  return 'fps=30';
}

async function cancelCase(input: {
  runner: ProcessRunner;
  storage: TemporaryStorage;
  env: WorkerEnvironment;
  source: string;
  mode: 'abort' | 'timeout';
}): Promise<string> {
  const jobId = randomUUID();
  const paths = await input.storage.createAttempt(jobId, 1);
  await copyFile(input.source, paths.input);
  const inspected = await probeInput(input.runner, paths.directory, paths.input);
  const plan = planEncode(inspected);
  const args = renditionArguments(plan, input.env.ffmpegThreads);
  assertFfmpeg51Arguments(args);
  const abort = new AbortController();
  let pid = 0;
  const pending = input.runner.run({
    executable: 'ffmpeg',
    args,
    cwd: paths.directory,
    timeoutMs: input.mode === 'timeout' ? 100 : 60_000,
    signal: abort.signal,
    onSpawn: (child) => {
      pid = child;
      if (input.mode === 'abort') {
        abort.abort();
      }
    },
  });
  let code = '';
  try {
    await pending;
    code = 'finished';
  } catch (error: unknown) {
    code = isWorkerError(error) ? error.code : 'failed';
  }
  const expected =
    input.mode === 'abort'
      ? WorkerErrorCode.PROCESS_CANCELLED
      : WorkerErrorCode.PROCESS_TIMEOUT;
  const alive = pid !== 0 && isAlive(pid);
  if (code !== expected || pid === 0 || alive) {
    const observed = code.replaceAll('_', '-').toLowerCase();
    const state = pid === 0 ? 'no-pid' : alive ? 'alive' : 'dead';
    throw new Error(`${observed}-${state}`);
  }
  await input.storage.cleanupAttempt(jobId, 1);
  return input.mode === 'abort' ? 'cancelled' : 'timeout';
}

async function probeInput(
  runner: ProcessRunner,
  directory: string,
  input: string,
): Promise<MediaInspection> {
  const result = await runner.run({
    executable: 'ffprobe',
    args: probeArguments(),
    cwd: directory,
    timeoutMs: 30_000,
  });
  const parsed = parseProbeJson(JSON.parse(result.stdout) as unknown, (await stat(input)).size);
  if (typeof parsed === 'string') {
    throw new Error('probe');
  }
  return parsed;
}

async function secretCase(
  runner: ProcessRunner,
  storage: TemporaryStorage,
  source: string,
): Promise<string> {
  if (process.platform !== 'linux') {
    return 'skip';
  }
  process.env.DATABASE_URL = 'postgresql://prod:canary-verify@db.example/railway';
  process.env.WORKER_DATABASE_URL = 'postgresql://prod:canary-worker@db.example/railway';
  process.env.JWT_SECRET = 'canary-jwt-secret';
  process.env.R2_SECRET_ACCESS_KEY = 'canary-r2-secret';
  const jobId = randomUUID();
  const paths = await storage.createAttempt(jobId, 1);
  await copyFile(source, paths.input);
  let pid = 0;
  let leaked = false;
  const pending = runner.run({
    executable: 'ffprobe',
    args: probeArguments(),
    cwd: paths.directory,
    timeoutMs: 30_000,
    onSpawn: (child) => {
      pid = child;
      try {
        const environ = readFileSync(`/proc/${child}/environ`);
        leaked = childEnvironHasSecret(environ);
      } catch {
        leaked = true;
      }
    },
  });
  await pending;
  await storage.cleanupAttempt(jobId, 1);
  if (pid === 0 || leaked) {
    throw new Error('secret');
  }
  return 'hidden';
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runCase(checks: Check[], name: string, body: () => Promise<string>): Promise<void> {
  try {
    const detail = await body();
    if (detail === 'skip') {
      checks.push({ name, status: 'skip', detail: 'not-linux' });
      return;
    }
    checks.push({ name, status: 'pass', detail });
  } catch (error: unknown) {
    checks.push({ name, status: 'fail', detail: safeDetail(error) });
  }
}

function safeDetail(error: unknown): string {
  if (isPipelineError(error)) {
    return error.errorCode;
  }
  if (isWorkerError(error)) {
    return error.code;
  }
  if (error instanceof Error && /^[a-z-]+$/.test(error.message)) {
    return error.message;
  }
  return 'failed';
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

async function synthesize(
  ffmpeg: string,
  root: string,
  options: { name: string; size: string; rate: number; duration: number; audio: boolean },
): Promise<string> {
  const file = path.join(root, options.name);
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${options.size}:rate=${options.rate}:duration=${options.duration}`,
  ];
  if (options.audio) {
    args.push(
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=1000:sample_rate=48000:duration=${options.duration}`,
      '-shortest',
      '-c:a',
      'aac',
    );
  } else {
    args.push('-an');
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mp4', file);
  await runFixture(ffmpeg, args);
  return file;
}

function runFixture(executable: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, stdio: 'ignore', windowsHide: true });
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

/** Quarter-turn display matrix in tkhd. FFprobe reports it as side-data rotation. */
async function stampQuarterTurn(file: string): Promise<void> {
  const buffer = Buffer.from(await readFile(file));
  const tkhd = findBox(buffer, 'tkhd', 0, buffer.length);
  if (tkhd === null) {
    throw new Error('rotation');
  }
  const version = buffer[tkhd + 8];
  const matrix = tkhd + (version === 1 ? 60 : 48);
  const values = [0, 0x00010000, 0, -0x00010000, 0, 0, 0, 0, 0x40000000];
  for (let index = 0; index < values.length; index += 1) {
    buffer.writeInt32BE(values[index] as number, matrix + index * 4);
  }
  await writeFile(file, buffer);
}

function findBox(buffer: Buffer, type: string, start: number, end: number): number | null {
  let offset = start;
  while (offset + 8 <= end) {
    const size = buffer.readUInt32BE(offset);
    const name = buffer.toString('latin1', offset + 4, offset + 8);
    if (size < 8 || offset + size > end) {
      return null;
    }
    if (name === type) {
      return offset;
    }
    if (name === 'moov' || name === 'trak' || name === 'mdia' || name === 'minf' || name === 'stbl') {
      const inner = findBox(buffer, type, offset + 8, offset + size);
      if (inner !== null) {
        return inner;
      }
    }
    offset += size;
  }
  return null;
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
      console.log('fail setup failed');
      process.exitCode = 1;
    });
}
