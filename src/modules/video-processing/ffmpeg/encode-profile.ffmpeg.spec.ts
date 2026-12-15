import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isWebp, mp4FastStart } from './container-markers.js';
import { EncodeProfile } from './encode-profile.js';
import { ProcessRunner } from './process-runner.js';
import { FfmpegCapabilities } from './ffmpeg-capabilities.js';
import { planEncode } from './encode-plan.js';
import { parseProbeJson, type MediaInspection } from './media-probe.js';
import { TemporaryStorage } from '../temporary-storage/temporary-storage.js';
import { WorkerErrorCode } from '../worker.errors.js';
import type { WorkerSettings } from '../worker.config.js';

function findBinary(name: 'ffmpeg' | 'ffprobe'): string {
  const envName = name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  const fromEnv = process.env[envName];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  const root = fileURLToPath(new URL('../../../../tools/ffmpeg', import.meta.url));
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
      } else if (entry.name.toLowerCase() === `${name}.exe`) {
        found.push(full);
      }
    }
  };
  walk(root);
  const preferred =
    found.find((file) => file.includes(`${path.sep}bin${path.sep}`)) ?? found[0];
  if (preferred === undefined) {
    throw new Error(`${name} was not found under tools/ffmpeg`);
  }
  return preferred;
}

function settings(root: string, ffmpeg: string, ffprobe: string): WorkerSettings {
  return {
    env: {
      NODE_ENV: 'test',
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      videoTempDir: root,
      port: 3010,
      listenHost: '127.0.0.1',
      concurrency: 1,
      leaseSeconds: 60,
      heartbeatSeconds: 20,
      maxAttempts: 3,
      shutdownTimeoutSeconds: 30,
      probeTimeoutSeconds: 60,
      encodeTimeoutSeconds: 600,
    },
  } as WorkerSettings;
}

function runProcess(
  executable: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      const errText = Buffer.concat(stderr).toString('utf8').slice(-1500);
      if (code === 0) {
        resolve({
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: errText,
        });
        return;
      }
      reject(new Error(`exit ${code}: ${errText}`));
    });
  });
}

async function synthesize(options: {
  ffmpeg: string;
  file: string;
  size: string;
  rate: number;
  duration: number;
  audio: boolean;
  rotation?: number;
}): Promise<void> {
  const args = [
    '-hide_banner',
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
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mp4', options.file);
  await runProcess(options.ffmpeg, args);
  if (options.rotation === 90 || options.rotation === 270) {
    await stampQuarterTurn(options.file);
  }
}

/**
 * FFmpeg 9's MP4 muxer drops the legacy `rotate` tag. A quarter-turn display
 * matrix in `tkhd` is what FFprobe reports as side-data rotation -90.
 */
async function stampQuarterTurn(file: string): Promise<void> {
  const buffer = Buffer.from(await readFile(file));
  const tkhd = findBox(buffer, 'tkhd', 0, buffer.length);
  if (tkhd === null) {
    throw new Error('synthetic video has no tkhd');
  }
  const version = buffer[tkhd + 8];
  const matrix = tkhd + (version === 1 ? 60 : 48);
  const values = [0, 0x00010000, 0, -0x00010000, 0, 0, 0, 0, 0x40000000];
  for (let index = 0; index < values.length; index += 1) {
    buffer.writeInt32BE(values[index], matrix + index * 4);
  }
  await writeFile(file, buffer);
}

function findBox(
  buffer: Buffer,
  type: string,
  start: number,
  end: number,
): number | null {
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

function ratio(value: unknown): number {
  if (typeof value !== 'string') {
    return Number.NaN;
  }
  const [rawNum, rawDen] = value.split('/');
  return Number(rawNum) / Number(rawDen);
}

async function directoryBytes(directory: string): Promise<number> {
  let total = 0;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      total += await directoryBytes(full);
    } else {
      total += (await stat(full)).size;
    }
  }
  return total;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('local FFmpeg profile', () => {
  let root: string;
  let ffmpeg: string;
  let ffprobe: string;
  let profile: EncodeProfile;
  let runner: ProcessRunner;
  let storage: TemporaryStorage;
  let configured: WorkerSettings;

  beforeAll(async () => {
    ffmpeg = findBinary('ffmpeg');
    ffprobe = findBinary('ffprobe');
    root = await mkdtemp(path.join(tmpdir(), 'pv-ffmpeg-'));
    configured = settings(root, ffmpeg, ffprobe);
    storage = new TemporaryStorage(configured);
    runner = new ProcessRunner(configured, { gracePeriodMs: 500 });
    profile = new EncodeProfile(runner, storage, configured);
    await storage.assertRoot();
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function encodeSynthetic(options: {
    size: string;
    rate: number;
    duration: number;
    audio: boolean;
    rotation?: number;
  }): Promise<{
    media: MediaInspection;
    outputWidth: number;
    outputHeight: number;
    rendition: Record<string, unknown>;
    directory: string;
  }> {
    const jobId = randomUUID();
    const created = await storage.createAttempt(jobId, 1);
    await synthesize({ ffmpeg, file: created.input, ...options });
    const encoded = await profile.encode(jobId, 1);
    const probed = await runner.run({
      executable: 'ffprobe',
      args: [
        '-hide_banner',
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        'rendition.mp4',
      ],
      cwd: encoded.paths.directory,
      timeoutMs: 30_000,
    });
    const payload = JSON.parse(probed.stdout) as Record<string, unknown>;
    const header = await readFile(encoded.paths.rendition);
    expect(mp4FastStart(header.subarray(0, Math.min(header.length, 2_000_000)))).toBe(
      'yes',
    );
    for (const image of [encoded.paths.thumbnail, encoded.paths.poster]) {
      const bytes = await readFile(image);
      expect(isWebp(bytes)).toBe(true);
      const imageProbe = await runProcess(ffprobe, [
        '-hide_banner',
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_streams',
        image,
      ]);
      const imageJson = JSON.parse(imageProbe.stdout) as {
        streams?: Array<{ codec_name?: string }>;
      };
      expect(imageJson.streams?.[0]?.codec_name).toBe('webp');
    }
    return {
      media: encoded.media,
      outputWidth: encoded.plan.outputWidth,
      outputHeight: encoded.plan.outputHeight,
      rendition: payload,
      directory: encoded.paths.directory,
    };
  }

  function expectVideo(payload: Record<string, unknown>, options: {
    width: number;
    height: number;
    audio: boolean;
    fps: number;
    duration: number;
  }): void {
    const streams = payload.streams as Array<Record<string, unknown>>;
    const format = payload.format as Record<string, unknown>;
    const video = streams.find((stream) => stream.codec_type === 'video');
    const audio = streams.find((stream) => stream.codec_type === 'audio');
    expect(video?.codec_name).toBe('h264');
    expect(video?.pix_fmt).toBe('yuv420p');
    expect(video?.width).toBe(options.width);
    expect(video?.height).toBe(options.height);
    expect(String(format.format_name)).toContain('mp4');
    expect(Number(format.size)).toBeGreaterThan(1000);
    expect(Math.abs(Number(format.duration) - options.duration)).toBeLessThan(0.75);
    expect(Math.abs(ratio(video?.avg_frame_rate) - options.fps)).toBeLessThan(1.5);
    if (options.audio) {
      expect(audio?.codec_name).toBe('aac');
    } else {
      expect(audio).toBeUndefined();
    }
  }

  it('detects libx264, aac, libwebp, mp4, and the scale filters', async () => {
    const report = await new FfmpegCapabilities(runner, configured).detect();
    expect(report.ready).toBe(true);
    expect(report.encoders).toEqual({ libx264: true, aac: true, libwebp: true });
    expect(report.ffmpegVersion).toContain('ffmpeg version');
    expect(report.ffprobeVersion).toContain('ffprobe version');
    console.log(`FFMPEG_VERSION ${report.ffmpegVersion}`);
    console.log(`FFPROBE_VERSION ${report.ffprobeVersion}`);
  });

  it('encodes 1920x1080 with audio', async () => {
    const result = await encodeSynthetic({
      size: '1920x1080',
      rate: 30,
      duration: 2,
      audio: true,
    });
    expectVideo(result.rendition, {
      width: 1920,
      height: 1080,
      audio: true,
      fps: 30,
      duration: 2,
    });
  });

  it('encodes a 1080x1920 portrait frame', async () => {
    const result = await encodeSynthetic({
      size: '1080x1920',
      rate: 30,
      duration: 1,
      audio: false,
    });
    expectVideo(result.rendition, {
      width: 1080,
      height: 1920,
      audio: false,
      fps: 30,
      duration: 1,
    });
  });

  it('keeps rotation metadata as a portrait display', async () => {
    const jobId = randomUUID();
    const created = await storage.createAttempt(jobId, 1);
    await synthesize({
      ffmpeg,
      file: created.input,
      size: '640x360',
      rate: 30,
      duration: 1,
      audio: false,
      rotation: 90,
    });
    const sourceProbe = await runProcess(ffprobe, [
      '-hide_banner',
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_streams',
      '-show_format',
      created.input,
    ]);
    const source = parseProbeJson(
      JSON.parse(sourceProbe.stdout) as unknown,
      (await stat(created.input)).size,
    );
    expect(typeof source).not.toBe('string');
    const inspection = source as MediaInspection;
    expect(inspection.displayHeight).toBeGreaterThan(inspection.displayWidth);
    const encoded = await profile.encode(jobId, 1);
    const probed = await runner.run({
      executable: 'ffprobe',
      args: [
        '-hide_banner',
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-print_format',
        'json',
        '-show_streams',
        '-show_format',
        'rendition.mp4',
      ],
      cwd: encoded.paths.directory,
      timeoutMs: 30_000,
    });
    const payload = JSON.parse(probed.stdout) as Record<string, unknown>;
    expectVideo(payload, {
      width: encoded.plan.outputWidth,
      height: encoded.plan.outputHeight,
      audio: false,
      fps: 30,
      duration: 1,
    });
    expect(encoded.plan.outputHeight).toBeGreaterThan(encoded.plan.outputWidth);
  });

  it('encodes 1280x720 without inventing an audio track', async () => {
    const result = await encodeSynthetic({
      size: '1280x720',
      rate: 30,
      duration: 1,
      audio: false,
    });
    expectVideo(result.rendition, {
      width: 1280,
      height: 720,
      audio: false,
      fps: 30,
      duration: 1,
    });
  });

  it('caps fps above 30 and keeps a lower source fps', async () => {
    const high = await encodeSynthetic({
      size: '640x360',
      rate: 60,
      duration: 1,
      audio: false,
    });
    expectVideo(high.rendition, {
      width: 640,
      height: 360,
      audio: false,
      fps: 30,
      duration: 1,
    });
    const low = await encodeSynthetic({
      size: '640x360',
      rate: 12,
      duration: 1,
      audio: false,
    });
    expectVideo(low.rendition, {
      width: 640,
      height: 360,
      audio: false,
      fps: 12,
      duration: 1,
    });
  });

  it('does not upscale 640x360', async () => {
    const result = await encodeSynthetic({
      size: '640x360',
      rate: 24,
      duration: 1,
      audio: false,
    });
    expect(result.outputWidth).toBe(640);
    expect(result.outputHeight).toBe(360);
    expectVideo(result.rendition, {
      width: 640,
      height: 360,
      audio: false,
      fps: 24,
      duration: 1,
    });
  });

  it('scales a short 4K frame down to 1920x1080', async () => {
    const result = await encodeSynthetic({
      size: '3840x2160',
      rate: 24,
      duration: 1,
      audio: false,
    });
    expect(planEncode(result.media).outputWidth).toBe(1920);
    expectVideo(result.rendition, {
      width: 1920,
      height: 1080,
      audio: false,
      fps: 24,
      duration: 1,
    });
  });

  it('rejects a corrupt file and a long side above 3840 before encode', async () => {
    const corruptJob = randomUUID();
    const corrupt = await storage.createAttempt(corruptJob, 1);
    await writeFile(corrupt.input, Buffer.from('not a media file'));
    await expect(profile.encode(corruptJob, 1)).rejects.toMatchObject({
      code: WorkerErrorCode.INPUT_INVALID,
    });
    await expect(stat(corrupt.rendition)).rejects.toThrow();

    const hugeJob = randomUUID();
    const huge = await storage.createAttempt(hugeJob, 1);
    await synthesize({
      ffmpeg,
      file: huge.input,
      size: '4096x64',
      rate: 10,
      duration: 1,
      audio: false,
    });
    await expect(profile.encode(hugeJob, 1)).rejects.toMatchObject({
      code: WorkerErrorCode.INPUT_RESOLUTION,
    });
    await expect(stat(huge.rendition)).rejects.toThrow();
  });

  it('stops FFmpeg on AbortSignal and on timeout', async () => {
    const jobId = randomUUID();
    const attempt = await storage.createAttempt(jobId, 1);
    await synthesize({
      ffmpeg,
      file: attempt.input,
      size: '320x180',
      rate: 30,
      duration: 1,
      audio: false,
    });
    const args = [
      '-hide_banner',
      '-nostdin',
      '-protocol_whitelist',
      'file',
      '-stream_loop',
      '40',
      '-i',
      'original.input',
      '-t',
      '30',
      '-c:v',
      'libx264',
      '-preset',
      'veryslow',
      '-an',
      '-f',
      'null',
      'NUL',
    ];
    const controller = new AbortController();
    let abortedPid = 0;
    const aborted = runner.run({
      executable: 'ffmpeg',
      args,
      cwd: attempt.directory,
      timeoutMs: 30_000,
      signal: controller.signal,
      onSpawn: (pid) => {
        abortedPid = pid;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    controller.abort();
    await expect(aborted).rejects.toMatchObject({
      code: WorkerErrorCode.PROCESS_CANCELLED,
    });
    expect(isAlive(abortedPid)).toBe(false);

    let timedPid = 0;
    await expect(
      runner.run({
        executable: 'ffmpeg',
        args,
        cwd: attempt.directory,
        timeoutMs: 800,
        onSpawn: (pid) => {
          timedPid = pid;
        },
      }),
    ).rejects.toMatchObject({ code: WorkerErrorCode.PROCESS_TIMEOUT });
    expect(isAlive(timedPid)).toBe(false);
    expect(runner.activeCount).toBe(0);
  });

  it('records a short local benchmark without treating it as a Railway measurement', async () => {
    const samples: number[] = [];
    let peakDisk = 0;
    const jobId = randomUUID();
    const created = await storage.createAttempt(jobId, 1);
    await synthesize({
      ffmpeg,
      file: created.input,
      size: '1280x720',
      rate: 30,
      duration: 5,
      audio: true,
    });
    const originalBytes = (await stat(created.input)).size;
    const started = Date.now();
    const timer = setInterval(() => {
      void directoryBytes(created.directory).then((bytes) => {
        peakDisk = Math.max(peakDisk, bytes);
      });
    }, 200);
    const memoryTimer = setInterval(() => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          '(Get-Process ffmpeg -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Maximum).Maximum',
        ],
        { shell: false, windowsHide: true },
        (_error, stdout) => {
          const value = Number(String(stdout).trim());
          if (Number.isFinite(value) && value > 0) {
            samples.push(value);
          }
        },
      );
    }, 200);
    try {
      const encoded = await profile.encode(jobId, 1);
      const outputBytes = (await stat(encoded.paths.rendition)).size;
      const elapsedMs = Date.now() - started;
      const cpu = cpus();
      const benchmark = {
        note: 'Local synthetic benchmark. Not a Railway measurement.',
        cpuModel: cpu[0]?.model ?? 'unknown',
        logicalProcessors: cpu.length,
        ffmpegThreads: 'default (auto)',
        totalRamBytes: totalmem(),
        freeRamBytes: freemem(),
        sourceDurationSeconds: 5,
        sourceResolution: '1280x720',
        originalBytes,
        outputBytes,
        elapsedMs,
        peakWorkingSetBytes: samples.length === 0 ? null : Math.max(...samples),
        peakTempBytes: Math.max(peakDisk, originalBytes + outputBytes),
      };
      console.log(`BENCHMARK_JSON ${JSON.stringify(benchmark)}`);
      expect(outputBytes).toBeGreaterThan(1000);
      expect(elapsedMs).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
      clearInterval(memoryTimer);
    }
  });
});
