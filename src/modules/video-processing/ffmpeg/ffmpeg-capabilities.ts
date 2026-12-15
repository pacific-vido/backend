import { Injectable } from '@nestjs/common';
import { ProcessRunner } from './process-runner.js';
import { WorkerSettings } from '../worker.config.js';

export interface CapabilityReport {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  encoders: {
    libx264: boolean;
    aac: boolean;
    libwebp: boolean;
  };
  muxers: { mp4: boolean };
  demuxers: { mov: boolean; webm: boolean };
  filters: { scale: boolean; fps: boolean; format: boolean };
  ffmpegVersion: string | null;
  ffprobeVersion: string | null;
  ready: boolean;
}

@Injectable()
export class FfmpegCapabilities {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly settings: WorkerSettings,
  ) {}

  async detect(): Promise<CapabilityReport> {
    const cwd = this.settings.env.videoTempDir;
    const timeoutMs = this.settings.env.probeTimeoutSeconds * 1000;
    const ffmpegVersion = await this.capture('ffmpeg', ['-hide_banner', '-version'], cwd, timeoutMs);
    const ffprobeVersion = await this.capture('ffprobe', ['-hide_banner', '-version'], cwd, timeoutMs);
    const encoders = await this.capture('ffmpeg', ['-hide_banner', '-encoders'], cwd, timeoutMs);
    const filters = await this.capture('ffmpeg', ['-hide_banner', '-filters'], cwd, timeoutMs);
    const muxers = await this.capture('ffmpeg', ['-hide_banner', '-muxers'], cwd, timeoutMs);
    const demuxers = await this.capture('ffmpeg', ['-hide_banner', '-demuxers'], cwd, timeoutMs);
    const report: CapabilityReport = {
      ffmpegAvailable: ffmpegVersion !== null,
      ffprobeAvailable: ffprobeVersion !== null,
      encoders: {
        libx264: encoders !== null && listHasName(encoders, 'libx264'),
        aac: encoders !== null && listHasName(encoders, 'aac'),
        libwebp: encoders !== null && listHasName(encoders, 'libwebp'),
      },
      muxers: {
        mp4: muxers !== null && listHasName(muxers, 'mp4'),
      },
      demuxers: {
        mov: demuxers !== null && listHasName(demuxers, 'mov'),
        webm: demuxers !== null && listHasName(demuxers, 'webm'),
      },
      filters: {
        scale: filters !== null && listHasName(filters, 'scale'),
        fps: filters !== null && listHasName(filters, 'fps'),
        format: filters !== null && listHasName(filters, 'format'),
      },
      ffmpegVersion: safeVersion(ffmpegVersion),
      ffprobeVersion: safeVersion(ffprobeVersion),
      ready: false,
    };
    report.ready =
      report.ffmpegAvailable &&
      report.ffprobeAvailable &&
      report.encoders.libx264 &&
      report.encoders.aac &&
      report.encoders.libwebp &&
      report.muxers.mp4 &&
      report.demuxers.mov &&
      report.demuxers.webm &&
      report.filters.scale &&
      report.filters.fps &&
      report.filters.format;
    return report;
  }

  private async capture(
    executable: 'ffmpeg' | 'ffprobe',
    args: readonly string[],
    cwd: string,
    timeoutMs: number,
  ): Promise<string | null> {
    try {
      const result = await this.runner.run({
        executable,
        args,
        cwd,
        timeoutMs,
      });
      return result.stdout;
    } catch {
      return null;
    }
  }
}

export function listHasName(text: string, name: string): boolean {
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) {
      continue;
    }
    if (parts[1].split(',').includes(name)) {
      return true;
    }
  }
  return false;
}

function safeVersion(stdout: string | null): string | null {
  if (stdout === null) {
    return null;
  }
  const line = stdout.split('\n')[0]?.trim() ?? '';
  if (
    line.length === 0 ||
    line.length > 200 ||
    line.includes('\\') ||
    line.includes('://')
  ) {
    return null;
  }
  return line;
}
