import { buildApp } from './app';
import { pool } from './db/pool';
import { beginShutdown } from './routes/health';

/** Production entrypoint: build the app and start listening. */
const app = buildApp();

app
  .listen({ port: Number(process.env.PORT) || 3000, host: '0.0.0.0' })
  .then((address) => {
    app.log.info(`listening on ${address}`);
  })
  .catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error('server: failed to start', err);
    process.exit(1);
  });

/**
 * Graceful shutdown. On SIGTERM/SIGINT we:
 *   1. flip readiness to 503 so orchestrators/load balancers drain us first;
 *   2. `app.close()` — stop accepting new connections and let in-flight requests
 *      (and their open DB transactions) finish;
 *   3. `pool.end()` — close all Postgres connections cleanly;
 *   4. exit 0.
 * A guard prevents a second signal from racing the in-progress shutdown, and a
 * hard timeout forces exit if something hangs so we never wedge forever.
 */
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`received ${signal}, shutting down gracefully`);

  // Stop passing readiness checks immediately, before draining begins.
  beginShutdown();

  // Backstop: if draining stalls, exit non-zero rather than hang indefinitely.
  const forceTimer = setTimeout(() => {
    app.log.error('graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 10_000);
  forceTimer.unref();

  try {
    await app.close();
    await pool.end();
    app.log.info('shutdown complete');
    clearTimeout(forceTimer);
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'error during shutdown');
    clearTimeout(forceTimer);
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
