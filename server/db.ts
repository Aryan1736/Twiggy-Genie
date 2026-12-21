import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.ts';

const schemas = new WeakMap<PrismaClient, string>();

export function databaseSchema(db: PrismaClient) {
  const schema = schemas.get(db);
  if (schema === undefined) throw new Error('Database client must be created with createDb.');
  return schema;
}

export function createDb(connectionString: string) {
  const url = new URL(connectionString);
  const schema = url.searchParams.get('schema') ?? 'public';
  // Preserve pg 8's certificate and hostname verification for provider-generated URLs.
  if (url.searchParams.get('sslmode') === 'require' && url.searchParams.get('uselibpqcompat') !== 'true') {
    url.searchParams.set('sslmode', 'verify-full');
  }
  const adapter = new PrismaPg({
    connectionString: url.href, connectionTimeoutMillis: 15_000, query_timeout: 5_000,
    enableChannelBinding: true
  }, { schema, onPoolError: () => console.error(JSON.stringify({ event: 'database_pool_error' })) });
  const db = new PrismaClient({ adapter });
  schemas.set(db, schema);
  return db;
}
