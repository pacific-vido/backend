import { randomUUID } from 'node:crypto';

const WORKER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * New identity for this process. A restart calls this again and does not
 * resume the previous locked_by value. The id is not a credential and is
 * not the only ownership check: fence and lease are required as well.
 */
export function createWorkerId(): string {
  return `w${randomUUID()}`;
}

export function assertWorkerId(workerId: string): void {
  if (!WORKER_ID_PATTERN.test(workerId)) {
    throw new Error('WORKER_ID_INVALID');
  }
}
