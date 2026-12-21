import { postgresUrl } from '../server/config.ts';

function databaseIdentity(url: URL) {
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/-pooler(?=\.)/, '');
  const normalizedHost = ['localhost', '127.0.0.1', '[::1]'].includes(host) ? 'loopback' : host;
  return JSON.stringify([normalizedHost, url.port || '5432', decodeURIComponent(url.pathname)]);
}

export function testDatabaseTarget(env: NodeJS.ProcessEnv) {
  const result = postgresUrl.safeParse(env.TEST_DATABASE_URL);
  if (!result.success) {
    throw new Error('Set TEST_DATABASE_URL to an explicitly designated disposable PostgreSQL database.');
  }

  const target = new URL(result.data);
  const applicationUrls = [env.DATABASE_URL, env.DATABASE_URL_UNPOOLED];
  for (const value of applicationUrls) {
    const application = postgresUrl.safeParse(value);
    if (application.success && databaseIdentity(new URL(application.data)) === databaseIdentity(target)) {
      throw new Error('TEST_DATABASE_URL matches a configured application database. Use a separate disposable database.');
    }
  }
  return target;
}
