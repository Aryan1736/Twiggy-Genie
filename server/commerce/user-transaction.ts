import type { Prisma, PrismaClient } from '../generated/prisma/client.ts';

export function withUserWrite<T>(db: PrismaClient, userId: string, run: (tx: Prisma.TransactionClient) => Promise<T>) {
  return db.$transaction(async tx => {
    // Transaction-scoped and schema-independent. All profile/cart writes take this lock first.
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${userId}::text, 0))`;
    return run(tx);
  }, { isolationLevel: 'ReadCommitted', maxWait: 15_000, timeout: 10_000 });
}
