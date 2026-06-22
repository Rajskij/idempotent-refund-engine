import type { FastifyInstance } from 'fastify';
import { pool } from '../db/pool';

/**
 * Process-wide "are we shutting down?" flag. Once graceful shutdown begins the
 * server flips this so `/ready` starts returning 503 and load balancers stop
 * sending new traffic before we close connections.
 */
let shuttingDown = false;

/** Called by the server's signal handler at the start of graceful shutdown. */
export function beginShutdown(): void {
  shuttingDown = true;
}

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  // Liveness: the process is up and the event loop is responsive. Cheap and
  // dependency-free — a failing liveness check means "restart me".
  app.get('/health', async (_req, reply) => reply.code(200).send({ status: 'ok' }));

  // Readiness: are we able to serve traffic right now? We must be (a) not in the
  // middle of shutting down and (b) able to reach Postgres. A failing readiness
  // check means "don't route traffic to me yet", not "restart me".
  app.get('/ready', async (_req, reply) => {
    if (shuttingDown) {
      return reply.code(503).send({ status: 'shutting_down' });
    }
    try {
      await pool.query('SELECT 1');
      return reply.code(200).send({ status: 'ready' });
    } catch {
      return reply.code(503).send({ status: 'db_unreachable' });
    }
  });
}
