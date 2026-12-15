import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueueDatabase } from './modules/video-processing/queue/queue-database.js';
import { resolveQueueStartup } from './modules/video-processing/queue/processing-queue.config.js';

/**
 * SELECT 1 through the worker guard. The URL is never printed.
 * Exit 0 when the queue is off or PostgreSQL answers.
 * Exit 1 when the guarded URL does not answer.
 * Exit 2 when the guard refuses, before a connection is opened.
 */
async function main(): Promise<number> {
  let startup: ReturnType<typeof resolveQueueStartup>;
  try {
    startup = resolveQueueStartup(process.env);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Refusing database check';
    console.error(redact(message));
    return 2;
  }
  if (startup.mode === 'off') {
    console.log('postgres=not-requested');
    return 0;
  }
  const database = new QueueDatabase(startup.url);
  try {
    const reachable = await database.ping();
    console.log(reachable ? 'postgres=reachable' : 'postgres=unreachable');
    return reachable ? 0 : 1;
  } finally {
    await database.$disconnect().catch(() => undefined);
  }
}

function redact(message: string): string {
  return message
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-database-url]')
    .replace(/smtps?:\/\/\S+/gi, '[redacted-smtp-url]')
    .replace(/https?:\/\/\S*r2\.cloudflarestorage\.com\S*/gi, '[redacted-r2-url]');
}

const entry = process.argv[1];
if (entry !== undefined && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url))) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.error('postgres=unreachable');
      process.exitCode = 1;
    });
}
