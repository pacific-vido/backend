import { Injectable } from '@nestjs/common';
import { WorkerSettings } from '../worker.config.js';
import { ProcessingClaimService } from './processing-claim.service.js';
import { ProcessingLeaseService } from './processing-lease.service.js';
import { ProcessingRecoveryService } from './processing-recovery.service.js';
import type {
  ApplyResult,
  ClaimedProcessingJob,
  HeartbeatResult,
  ProcessorOutcome,
} from './processing-queue.types.js';

@Injectable()
export class ProcessingQueueService {
  constructor(
    private readonly claims: ProcessingClaimService,
    private readonly leases: ProcessingLeaseService,
    private readonly recovery: ProcessingRecoveryService,
    private readonly settings: WorkerSettings,
  ) {}

  claim(workerId: string): Promise<ClaimedProcessingJob | null> {
    return this.claims.claim(workerId, this.settings.env.leaseSeconds);
  }

  heartbeat(job: ClaimedProcessingJob): Promise<HeartbeatResult> {
    return this.leases.heartbeat(job, this.settings.env.leaseSeconds);
  }

  apply(job: ClaimedProcessingJob, outcome: ProcessorOutcome): Promise<ApplyResult> {
    return this.leases.apply(job, outcome);
  }

  recoverBatch(): Promise<number> {
    return this.recovery.recoverBatch();
  }
}
