import { UTC_SESSION_OPTIONS } from '../../../database/utc-session.js';

/**
 * Worker queue pool. The API database client does not use this file.
 * Concurrency is 1. The cap covers claim, heartbeat, recovery, and one spare.
 * It does not grow with the host CPU count.
 */
export const QUEUE_POOL_MAX = 4;
export const QUEUE_CONNECTION_TIMEOUT_MS = 5_000;
export const QUEUE_IDLE_TIMEOUT_MS = 10_000;

export interface QueuePoolConfig {
  connectionString: string;
  connectionTimeoutMillis: number;
  max: number;
  idleTimeoutMillis: number;
  options: string;
}

export function queuePoolConfig(connectionString: string): QueuePoolConfig {
  return {
    connectionString,
    connectionTimeoutMillis: QUEUE_CONNECTION_TIMEOUT_MS,
    max: QUEUE_POOL_MAX,
    idleTimeoutMillis: QUEUE_IDLE_TIMEOUT_MS,
    options: UTC_SESSION_OPTIONS,
  };
}
