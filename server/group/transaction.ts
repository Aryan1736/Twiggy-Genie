import { ApiError } from '../errors.ts';
import type { Prisma, PrismaClient } from '../generated/prisma/client.ts';

const groupChangeListeners = new Map<string, Set<() => void>>();

export function onGroupChanged(groupId: string, listener: () => void) {
  let set = groupChangeListeners.get(groupId);
  if (!set) {
    set = new Set();
    groupChangeListeners.set(groupId, set);
  }
  set.add(listener);
  return () => {
    const current = groupChangeListeners.get(groupId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) groupChangeListeners.delete(groupId);
  };
}

export function notifyGroupChanged(groupId: string) {
  const listeners = groupChangeListeners.get(groupId);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

/**
 * Serializes mutations for a single group order session.
 * Canonical global lock order:
 *   1. User lock(s) via withUserWrite (seed 0), sorted ascending by UUID text
 *   2. Group lock via withGroupWrite (seed 1, 'group:' prefix)
 *   3. Catalogue row FOR SHARE locks in ascending dish_id order
 */
export function withGroupWrite<T>(db: PrismaClient, groupId: string, run: (tx: Prisma.TransactionClient) => Promise<T>) {
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'group:' + groupId}::text, 1))`;
    return run(tx);
  }, { isolationLevel: 'ReadCommitted', maxWait: 15_000, timeout: 10_000 });
}

/**
 * Acquires the contributor's user lock FIRST, then the group lock,
 * preserving the canonical global lock order so concurrent profile updates
 * cannot race with group basket policy validation.
 */
export function withUserAndGroupWrite<T>(
  db: PrismaClient,
  userId: string,
  groupId: string,
  run: (tx: Prisma.TransactionClient) => Promise<T>
) {
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${userId}::text, 0))`;
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'group:' + groupId}::text, 1))`;
    return run(tx);
  }, { isolationLevel: 'ReadCommitted', maxWait: 15_000, timeout: 10_000 });
}

class MissingUserLockError extends Error {
  readonly requiredUserIds: string[];
  constructor(requiredUserIds: string[]) {
    super('Group membership changed while acquiring locks.');
    this.requiredUserIds = requiredUserIds;
  }
}

/**
 * Deadlock-free multi-user group checkout transaction protocol:
 * 1. Read candidate active member + host user IDs without holding the group lock.
 * 2. Acquire all user advisory locks in sorted ascending UUID order.
 * 3. Acquire the group advisory lock.
 * 4. Re-read authoritative membership/host inside the transaction.
 * 5. If any required user_id is missing from the locked set, roll back and retry
 *    with the refreshed union of user IDs (bounded at maxAttempts).
 */
export async function withMultiUserAndGroupWrite<T>(
  db: PrismaClient,
  groupId: string,
  run: (tx: Prisma.TransactionClient, lockedUserIds: ReadonlySet<string>) => Promise<T>,
  maxAttempts = 5
): Promise<T> {
  let candidateIds = new Set<string>();
  const initialGroup = await db.groupOrderSession.findUnique({
    where: { id: groupId },
    select: { host_id: true, members: { where: { status: 'ACTIVE' }, select: { user_id: true } } }
  });
  if (!initialGroup) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
  candidateIds.add(initialGroup.host_id);
  for (const m of initialGroup.members) candidateIds.add(m.user_id);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const sorted = [...candidateIds].sort();
    const lockedSet = new Set(sorted);
    try {
      return await db.$transaction(async tx => {
        for (const uid of sorted) {
          await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${uid}::text, 0))`;
        }
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'group:' + groupId}::text, 1))`;
        const current = await tx.groupOrderSession.findUnique({
          where: { id: groupId },
          select: { host_id: true, members: { where: { status: 'ACTIVE' }, select: { user_id: true } } }
        });
        if (!current) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
        const required = new Set<string>([current.host_id, ...current.members.map(m => m.user_id)]);
        const missing = [...required].filter(uid => !lockedSet.has(uid));
        if (missing.length > 0) {
          throw new MissingUserLockError([...required]);
        }
        return run(tx, lockedSet);
      }, { isolationLevel: 'ReadCommitted', maxWait: 15_000, timeout: 10_000 });
    } catch (error) {
      if (error instanceof MissingUserLockError) {
        if (attempt === maxAttempts) {
          throw new ApiError(409, 'GROUP_CHANGED', 'Group membership kept changing. Please retry checkout.');
        }
        candidateIds = new Set([...candidateIds, ...error.requiredUserIds]);
        continue;
      }
      throw error;
    }
  }
  throw new ApiError(409, 'GROUP_CHANGED', 'Group membership kept changing. Please retry checkout.');
}
