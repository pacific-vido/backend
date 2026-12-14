/**
 * Test seam for a lost final PostgreSQL commit after R2 has already succeeded.
 * Production leaves the hook unset. It must not call R2 or take a second lock.
 */
let beforeFinalize: (() => Promise<void>) | undefined;

export class UploadFinalizeInterrupted extends Error {
  constructor() {
    super('UPLOAD_FINALIZE_INTERRUPTED');
    this.name = 'UploadFinalizeInterrupted';
  }
}

export class StaleUploadFence extends Error {
  constructor() {
    super('STALE_UPLOAD_FENCE');
    this.name = 'StaleUploadFence';
  }
}

export function setBeforeUploadFinalizeHook(
  hook: (() => Promise<void>) | undefined,
): void {
  beforeFinalize = hook;
}

export async function runBeforeUploadFinalize(): Promise<void> {
  if (beforeFinalize) {
    await beforeFinalize();
  }
}
