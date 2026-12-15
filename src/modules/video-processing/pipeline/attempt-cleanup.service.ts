import { Injectable } from '@nestjs/common';
import { StorageService } from '../../storage/storage.service.js';
import type { DerivativeObjectMetadata } from '../../storage/storage.types.js';
import { QueueDatabase } from '../queue/queue-database.js';
import { attemptObjectCleanup, classifyDerivativeHead } from './processing-pipeline.policy.js';

@Injectable()
export class AttemptCleanupService {
  constructor(
    private readonly storage: StorageService,
    private readonly database: QueueDatabase,
  ) {}

  async cleanup(input: {
    keys: readonly { key: string; bytes: number; mimeType: string }[];
    identity: DerivativeObjectMetadata;
    publication: 'published' | 'definite-failure' | 'uncertain' | 'cancelled';
    signal: AbortSignal;
  }): Promise<void> {
    if (input.publication === 'uncertain' || input.publication === 'published') {
      return;
    }
    const registered = await this.registeredKeys(input.keys.map((item) => item.key));
    for (const item of input.keys) {
      if (input.signal.aborted && input.publication !== 'definite-failure' && input.publication !== 'cancelled') {
        return;
      }
      let head;
      try {
        head = await this.storage.headObject({
          storageKey: item.key,
          abortSignal: input.signal,
        });
      } catch {
        continue;
      }
      const verdict = classifyDerivativeHead({
        expected: input.identity,
        expectedBytes: item.bytes,
        expectedMime: item.mimeType,
        head,
      });
      const decision = attemptObjectCleanup({
        key: item.key,
        expectedKey: item.key,
        verdict,
        registered: registered.has(item.key),
        publication: input.publication,
        original: item.key.includes('/original/'),
      });
      if (decision !== 'delete') {
        continue;
      }
      try {
        await this.storage.deleteObject({
          storageKey: item.key,
          abortSignal: input.signal,
        });
      } catch {
        // Leave the object for a later orphan reconciliation.
      }
    }
  }

  private async registeredKeys(keys: readonly string[]): Promise<Set<string>> {
    if (keys.length === 0) {
      return new Set();
    }
    const rows = await this.database.$queryRaw<Array<{ storageKey: string }>>`
      SELECT storage_key AS "storageKey"
      FROM video_files
      WHERE storage_key IN (${keys[0] ?? ''}, ${keys[1] ?? ''}, ${keys[2] ?? ''})
    `;
    return new Set(rows.map((row) => row.storageKey));
  }
}
