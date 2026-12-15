import { describe, expect, it } from 'vitest';
import { PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import {
  assertProductionProcessingUnavailable,
  evaluateProductionProcessing,
  PRODUCTION_PROCESSING_RELEASED,
} from './production-processing.config.js';

describe('production processing gate', () => {
  it('stays closed when every future production signal is present', () => {
    const env = {
      NODE_ENV: 'production',
      WORKER_PROCESSING_QUEUE: 'on',
      WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
      WORKER_PIPELINE: 'on',
      WORKER_PIPELINE_CONFIRM: 'pacificvido-pipeline',
      WORKER_PRODUCTION_PROCESSING: 'on',
      WORKER_DATABASE_URL: 'postgresql://worker:secret@10.0.0.1:5432/pacificvido',
      R2_BUCKET: PROD_VIDEO_BUCKET,
      WORKER_INFRASTRUCTURE_CONFIRM: 'pacificvido-infrastructure-ready',
    };
    const checklist = evaluateProductionProcessing(env);
    expect(checklist.queueRequested).toBe(true);
    expect(checklist.processorRequested).toBe(true);
    expect(checklist.productionEnvironment).toBe(true);
    expect(checklist.productionBucket).toBe(true);
    expect(checklist.workerDatabasePresent).toBe(true);
    expect(checklist.infrastructureConfirmed).toBe(true);
    expect(checklist.released).toBe(false);
    expect(PRODUCTION_PROCESSING_RELEASED).toBe(false);
    expect(() => assertProductionProcessingUnavailable(env)).toThrow(/not activated/);
  });

  it('does not treat an infrastructure-only production process as a pipeline request', () => {
    expect(() =>
      assertProductionProcessingUnavailable({
        NODE_ENV: 'production',
        WORKER_PIPELINE: 'off',
      }),
    ).not.toThrow();
  });
});
