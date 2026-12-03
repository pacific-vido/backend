import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Optional synchronization used by tests to start competing transactions
 * before either one waits on the row lock. Production leaves this unset.
 * The hook must not take the global admin lock or a user-row lock itself.
 */
let beforeUserLock: ((userId: string) => Promise<void>) | undefined;

export function setBeforeUserLockHook(
  hook: ((userId: string) => Promise<void>) | undefined,
): void {
  beforeUserLock = hook;
}

/**
 * Locks one `users` row until the end of the current transaction.
 * Callers that also lock auth tokens take this lock first.
 * Callers that lock several users do it in sorted id order via `lockUserRows`.
 */
export async function lockUserRow(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  if (beforeUserLock) {
    await beforeUserLock(userId);
  }
  await tx.$queryRaw`
    -- lock:user
    SELECT id
    FROM users
    WHERE id = CAST(${userId} AS uuid)
    FOR UPDATE
  `;
}

export async function lockUserRows(
  tx: Prisma.TransactionClient,
  userIds: readonly string[],
): Promise<void> {
  const ordered = [...new Set(userIds)].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const userId of ordered) {
    await lockUserRow(tx, userId);
  }
}
