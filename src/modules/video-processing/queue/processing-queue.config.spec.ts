import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  assertQueueDatabaseAllowed,
  resolveQueueStartup,
  shouldClaimJobs,
} from './processing-queue.config.js';
import { WorkerModule } from '../video-processing.module.js';

const LOCAL_APP = 'postgresql://user:password@127.0.0.1:5432/pacificvido_app';
const LOCAL_TEST = 'postgresql://user:password@127.0.0.1:55432/pacificvido_queue_test';
const CONFIRM = { WORKER_QUEUE_CONFIRM: 'pacificvido-queue' };

describe('processing queue configuration', () => {
  it('stays off unless the flag, confirmation, and local test database all agree', () => {
    expect(
      resolveQueueStartup({
        WORKER_DATABASE_URL: 'postgresql://user:secret@db.example:5432/prod',
      }),
    ).toEqual({ mode: 'off' });
    expect(
      resolveQueueStartup({
        ...CONFIRM,
        WORKER_PROCESSING_QUEUE: 'on',
        WORKER_DATABASE_URL: LOCAL_TEST,
        DATABASE_URL: LOCAL_APP,
      }),
    ).toEqual({ mode: 'local', url: LOCAL_TEST });
    expect(shouldClaimJobs({ queueEnabled: false, processor: null })).toBe(false);
    expect(
      shouldClaimJobs({
        queueEnabled: true,
        processor: null,
      }),
    ).toBe(false);
    expect(
      shouldClaimJobs({
        queueEnabled: true,
        processor: { realPipeline: false },
      }),
    ).toBe(true);
    expect(
      shouldClaimJobs({
        queueEnabled: true,
        processor: { realPipeline: true },
      }),
    ).toBe(false);
  });

  it('refuses a production database and does not echo the URL', async () => {
    const env = { ...CONFIRM, DATABASE_URL: LOCAL_APP };
    expect(() =>
      assertQueueDatabaseAllowed(
        'postgresql://user:secret@db.example:5432/pacificvido_test',
        env,
      ),
    ).toThrow(/host must be local/);
    expect(() =>
      assertQueueDatabaseAllowed(
        'postgresql://user:secret@127.0.0.1:5432/pacificvido',
        env,
      ),
    ).toThrow(/must include "test"/);
    expect(() =>
      assertQueueDatabaseAllowed(
        'postgresql://user:secret@127.0.0.1:5432/production_test',
        env,
      ),
    ).toThrow(/production/);
    expect(() =>
      assertQueueDatabaseAllowed(LOCAL_TEST, {
        DATABASE_URL: LOCAL_TEST,
      }),
    ).toThrow(/confirmation flag is missing/);
    expect(() =>
      assertQueueDatabaseAllowed(LOCAL_TEST, {
        ...CONFIRM,
        DATABASE_URL: LOCAL_TEST,
      }),
    ).toThrow(/DATABASE_URL/);
    let refused = '';
    try {
      WorkerModule.forQueue({
        databaseUrl: 'postgresql://user:secret@db.example:5432/pacificvido_prod',
        env: { ...CONFIRM, DATABASE_URL: LOCAL_APP },
        processor: null,
      });
    } catch (error: unknown) {
      refused = error instanceof Error ? error.message : '';
    }
    expect(refused).toMatch(/host must be local/);
    expect(refused).not.toContain('secret');
    const moduleSource = await readFile(
      fileURLToPath(new URL('../video-processing.module.ts', import.meta.url)),
      'utf8',
    );
    const forRoot = moduleSource.slice(
      moduleSource.indexOf('static forRoot'),
      moduleSource.indexOf('static forQueue'),
    );
    expect(forRoot).toContain('build(null)');
    expect(forRoot).not.toContain('QueueDatabase');
    expect(forRoot).not.toContain('forQueue');
  });

  it('does not publish a successful job from the queue sources', async () => {
    const directory = fileURLToPath(new URL('./', import.meta.url));
    const entries = await readdir(directory);
    const sources = entries.filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'),
    );
    expect(sources.length).toBeGreaterThan(0);
    for (const name of sources) {
      const source = await readFile(path.join(directory, name), 'utf8');
      expect(source).not.toContain("status = 'SUCCEEDED'");
      expect(source).not.toContain("processing_status = 'READY'");
      expect(source).not.toContain('setInterval');
    }
  });
});
