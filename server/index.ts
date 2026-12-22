import { createApp } from './app.ts';
import { readConfig } from './config.ts';
import { createDb } from './db.ts';

function start() {
  let config;
  try {
    config = readConfig(process.env);
  } catch (error) {
    console.error(JSON.stringify({ event: 'configuration_error', message: (error as Error).message }));
    process.exitCode = 1;
    return;
  }

  const db = createDb(config.DATABASE_URL);
  const host = config.HOST ?? (config.NODE_ENV === 'production' ? undefined : '127.0.0.1');
  const app = createApp(db, config);
  const server = app.listen({ port: config.PORT, host }, () => {
    console.info(JSON.stringify({ event: 'listening', port: config.PORT }));
  });
  server.on('error', async () => {
    console.error(JSON.stringify({ event: 'server_error' }));
    process.exitCode = 1;
    await db.$disconnect().catch(() => undefined);
  });

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    const deadline = setTimeout(() => {
      console.error(JSON.stringify({ event: 'shutdown_timeout' }));
      process.exit(1);
    }, 65_000).unref();
    // Accepted chat turns may still need the local MCP listener, even after their client disconnects.
    app.locals.closeOrderStreams();
    await app.locals.drainChat();
    server.close(async error => {
      try {
        await db.$disconnect();
        if (error) process.exitCode = 1;
      } catch {
        console.error(JSON.stringify({ event: 'database_disconnect_error' }));
        process.exitCode = 1;
      } finally {
        clearTimeout(deadline);
      }
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start();
