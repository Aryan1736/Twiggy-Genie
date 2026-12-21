import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

if (existsSync('.env.local')) process.loadEnvFile('.env.local');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL }
});
