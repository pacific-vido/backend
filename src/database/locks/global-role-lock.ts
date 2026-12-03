import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Transaction-scoped advisory lock for global role changes, account blocking,
 * and the first super-administrator bootstrap (DB-115).
 *
 * PostgreSQL key pair, stable across processes:
 *   namespace = 1346454358 (ASCII "PACV" as a signed int4)
 *   resource  = 1 (global administrator mutations)
 *
 * `pg_advisory_xact_lock(int, int)` returns void. Prisma cannot deserialize
 * void, so the call sits in a subquery and the outer query returns an integer.
 * The lock is held until this transaction commits or rolls back. It is not a
 * session-level advisory lock.
 *
 * Take this lock before any user-row lock. Do not take it after a user-row
 * or auth-token lock.
 */
export const GLOBAL_ADMIN_ADVISORY_LOCK_NAMESPACE = 1_346_454_358;
export const GLOBAL_ADMIN_ADVISORY_LOCK_RESOURCE = 1;

let beforeGlobalAdminLock: (() => Promise<void>) | undefined;

/** Test synchronization. The hook runs before the advisory lock is taken. */
export function setBeforeGlobalAdminLockHook(
  hook: (() => Promise<void>) | undefined,
): void {
  beforeGlobalAdminLock = hook;
}

export async function lockGlobalAdminMutations(
  tx: Prisma.TransactionClient,
): Promise<void> {
  if (beforeGlobalAdminLock) {
    await beforeGlobalAdminLock();
  }
  await tx.$queryRaw`
    -- lock:global_admin
    SELECT 1 AS acquired
    FROM (
      SELECT pg_advisory_xact_lock(
        CAST(${GLOBAL_ADMIN_ADVISORY_LOCK_NAMESPACE} AS int),
        CAST(${GLOBAL_ADMIN_ADVISORY_LOCK_RESOURCE} AS int)
      )
    ) AS lock_acquired
  `;
}
