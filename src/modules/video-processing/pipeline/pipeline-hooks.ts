/**
 * Production leaves both hooks unset. Tests use them to pause or to force a
 * rollback after derivative rows are inserted and before the job is marked
 * succeeded. A hook must not call R2.
 */
let pause: ((signal: AbortSignal) => Promise<void>) | undefined;
let afterDerivativeInsert: (() => Promise<void>) | undefined;
let uploadFault: ((storageKey: string) => void) | undefined;

export function setPipelinePauseHook(
  hook: ((signal: AbortSignal) => Promise<void>) | undefined,
): void {
  pause = hook;
}

export function setAfterDerivativeInsertHook(
  hook: (() => Promise<void>) | undefined,
): void {
  afterDerivativeInsert = hook;
}

export function setUploadFaultHook(
  hook: ((storageKey: string) => void) | undefined,
): void {
  uploadFault = hook;
}

export async function runPipelinePause(signal: AbortSignal): Promise<void> {
  if (process.env.NODE_ENV === 'production' || pause === undefined) {
    return;
  }
  await pause(signal);
}

export async function runAfterDerivativeInsert(): Promise<void> {
  if (process.env.NODE_ENV === 'production' || afterDerivativeInsert === undefined) {
    return;
  }
  await afterDerivativeInsert();
}

export function runUploadFault(storageKey: string): void {
  if (process.env.NODE_ENV === 'production' || uploadFault === undefined) {
    return;
  }
  uploadFault(storageKey);
}
