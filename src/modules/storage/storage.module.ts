import { S3Client } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { R2Environment } from '../../config/env.validation.js';
import { S3StorageClient, createS3Client } from './storage.client.js';
import { storageRuntimeOptions } from './storage.config.js';
import {
  StorageService,
  type StorageServiceDeps,
} from './storage.service.js';

@Module({
  providers: [
    {
      provide: StorageService,
      inject: [ConfigService],
      useFactory: (config: ConfigService): StorageService =>
        createStorageService(config.get<R2Environment | null>('r2') ?? null),
    },
  ],
  exports: [StorageService],
})
export class StorageModule {}

export function createStorageService(
  r2: R2Environment | null,
  deps?: StorageServiceDeps,
): StorageService {
  if (r2 === null) {
    return new StorageService(null, storageRuntimeOptions(''), deps);
  }
  return createObjectStorage(r2, deps).service;
}

export function createObjectStorage(
  r2: R2Environment,
  deps?: StorageServiceDeps,
): { service: StorageService; client: S3Client } {
  const client = createS3Client(r2);
  return {
    client,
    service: new StorageService(
      new S3StorageClient(client),
      storageRuntimeOptions(r2.R2_BUCKET),
      deps,
    ),
  };
}
