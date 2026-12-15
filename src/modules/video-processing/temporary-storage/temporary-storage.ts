import {
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rmdir,
  statfs,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import {
  ATTEMPT_FILES,
  INFRASTRUCTURE_MIN_FREE_BYTES,
  MAX_ATTEMPT_NUMBER,
} from '../worker.constants.js';
import {
  isWorkerError,
  WorkerError,
  WorkerErrorCode,
} from '../worker.errors.js';
import { WorkerSettings } from '../worker.config.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AttemptPaths {
  directory: string;
  input: string;
  rendition: string;
  thumbnail: string;
  poster: string;
}

export const TEMP_STATFS = Symbol('TEMP_STATFS');
export const TEMP_FS_OPS = Symbol('TEMP_FS_OPS');

export type StatFsFn = typeof statfs;

export interface DirectoryOps {
  lstat: typeof lstat;
  readlink: typeof readlink;
  realpath: typeof realpath;
  readdir: typeof readdir;
  rmdir: typeof rmdir;
  unlink: typeof unlink;
}

const realDirectoryOps: DirectoryOps = {
  lstat,
  readlink,
  realpath,
  readdir,
  rmdir,
  unlink,
};

@Injectable()
export class TemporaryStorage implements OnModuleInit {
  private readonly tracked = new Set<string>();
  private readonly statfsImpl: StatFsFn;
  private readonly fsOps: DirectoryOps;

  constructor(
    private readonly settings: WorkerSettings,
    @Optional() @Inject(TEMP_STATFS) statfsImpl?: StatFsFn,
    @Optional() @Inject(TEMP_FS_OPS) fsOps?: DirectoryOps,
  ) {
    this.statfsImpl = statfsImpl ?? statfs;
    this.fsOps = fsOps ?? realDirectoryOps;
    assertNotFilesystemRoot(this.root);
  }

  get root(): string {
    return this.settings.env.videoTempDir;
  }

  async onModuleInit(): Promise<void> {
    await this.assertRoot();
  }

  async assertRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const stats = await lstat(this.root);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
    const real = await realpath(this.root);
    if (real !== path.resolve(this.root) && !isInside(path.resolve(this.root), real)) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
  }

  async availableBytes(): Promise<number> {
    const stats = await this.statfsImpl(this.root);
    return Number(stats.bavail) * Number(stats.bsize);
  }

  async assertFreeBytes(requiredBytes: number): Promise<void> {
    const available = await this.availableBytes();
    if (!Number.isFinite(available) || available < requiredBytes) {
      throw new WorkerError(WorkerErrorCode.INSUFFICIENT_DISK);
    }
  }

  async assertInfrastructureDisk(): Promise<void> {
    await this.assertFreeBytes(INFRASTRUCTURE_MIN_FREE_BYTES);
  }

  async createAttempt(jobId: string, attempt: number): Promise<AttemptPaths> {
    const directory = this.attemptDirectory(jobId, attempt);
    await rejectExistingLinks(directory, path.resolve(this.root));
    await mkdir(directory, { recursive: true });
    await this.assertRealDirectory(directory);
    this.tracked.add(directory);
    return {
      directory,
      input: path.join(directory, ATTEMPT_FILES.input),
      rendition: path.join(directory, ATTEMPT_FILES.rendition),
      thumbnail: path.join(directory, ATTEMPT_FILES.thumbnail),
      poster: path.join(directory, ATTEMPT_FILES.poster),
    };
  }

  async cleanupAttempt(jobId: string, attempt: number): Promise<void> {
    const directory = this.attemptDirectory(jobId, attempt);
    await this.removeContained(directory);
    this.tracked.delete(directory);
  }

  async cleanupTracked(): Promise<void> {
    const directories: string[] = [];
    for (const directory of this.tracked) {
      directories.push(directory);
    }
    for (const directory of directories) {
      await this.removeContained(directory);
      this.tracked.delete(directory);
    }
  }

  attemptDirectory(jobId: string, attempt: number): string {
    if (!UUID_PATTERN.test(jobId)) {
      throw new WorkerError(WorkerErrorCode.INVALID_JOB_ID);
    }
    if (
      !Number.isInteger(attempt) ||
      attempt < 1 ||
      attempt > MAX_ATTEMPT_NUMBER
    ) {
      throw new WorkerError(WorkerErrorCode.INVALID_ATTEMPT);
    }
    const root = path.resolve(this.root);
    const directory = path.resolve(root, jobId, `attempt-${attempt}`);
    if (!isInside(root, directory) || directory === root) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
    return directory;
  }

  private async assertRealDirectory(directory: string): Promise<void> {
    const stats = await lstat(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
    const realDirectory = await realpath(directory);
    const realRoot = await realpath(this.root);
    if (!isInside(realRoot, realDirectory) || realDirectory === realRoot) {
      throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
    }
  }

  private async removeContained(target: string): Promise<void> {
    const root = path.resolve(this.root);
    if (!isInside(root, target) || target === root) {
      throw new WorkerError(WorkerErrorCode.TEMP_ROOT_FORBIDDEN);
    }
    await removeTree(target, root, this.fsOps);
  }
}

async function removeTree(
  target: string,
  root: string,
  ops: DirectoryOps,
): Promise<void> {
  let stats;
  try {
    stats = await ops.lstat(target);
  } catch (error) {
    if (isEnoent(error)) {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || (await isReparsePoint(target, ops))) {
    await removeLink(target, ops);
    return;
  }
  const realTarget = await ops.realpath(target);
  if (!isInside(root, realTarget) || realTarget === root) {
    throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
  }
  if (stats.isDirectory()) {
    const entries = await ops.readdir(target);
    for (const entry of entries) {
      await removeTree(path.join(target, entry), root, ops);
    }
    await ops.rmdir(target);
    return;
  }
  await ops.unlink(target);
}

async function isReparsePoint(target: string, ops: DirectoryOps): Promise<boolean> {
  try {
    await ops.readlink(target);
    return true;
  } catch {
    return false;
  }
}

async function removeLink(target: string, ops: DirectoryOps): Promise<void> {
  try {
    await ops.unlink(target);
  } catch (error) {
    if (isEnoent(error)) {
      return;
    }
    await ops.rmdir(target);
  }
}

async function rejectExistingLinks(
  directory: string,
  root: string,
): Promise<void> {
  let current = directory;
  while (current !== root) {
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) {
        throw new WorkerError(WorkerErrorCode.PATH_ESCAPE);
      }
    } catch (error) {
      if (isWorkerError(error) || !isEnoent(error)) {
        throw error;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
}

function assertNotFilesystemRoot(root: string): void {
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root) {
    throw new WorkerError(WorkerErrorCode.TEMP_ROOT_FORBIDDEN);
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    !relative.startsWith('..') &&
    !path.isAbsolute(relative)
  );
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}
