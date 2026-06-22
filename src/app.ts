import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { AppError, LOCK_TIMEOUT_SQLSTATE, pgErrorCode, serviceUnavailable } from './lib/errors';
import { registerChargeRoutes } from './routes/charges';
import { registerHealthRoutes } from './routes/health';
import { registerStripeWebhook } from './webhooks/stripe';

// Make `req.rawBody` part of the Fastify request type. The content-type parser
// below populates it so the webhook can verify signatures over the exact bytes.
declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

/**
 * Build a fully wired Fastify instance. Does NOT call listen — callers (server,
 * tests) decide how to run it. Tests use app.inject() against this directly.
 */
export function buildApp(): FastifyInstance {
  // Structured pino logging is on by default, but silenced under tests so the
  // suite output stays clean. Set explicitly per-environment rather than relying
  // on a global so behavior is obvious at the call site. `LOG_LEVEL` lets a
  // caller (e.g. the load test) turn the firehose down to 'silent' without
  // touching the test detection.
  const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined;
  const logLevel = process.env.LOG_LEVEL;
  const app = Fastify({
    logger: isTest ? false : logLevel ? { level: logLevel } : true,
  });

  // Custom JSON parser: keep the raw bytes around AND hand the route a parsed
  // object. parseAs:'buffer' gives us the unmodified body, which is mandatory for
  // HMAC verification — re-serializing a parsed object would change whitespace
  // and break the signature.
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body: Buffer, done) => {
      const raw = body.toString('utf8');
      req.rawBody = raw;
      if (raw.length === 0) {
        // Empty body — hand routes `undefined`; zod will reject where required.
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(raw) as unknown);
      } catch (err) {
        // Surface as a 400 via the error handler.
        const error = err instanceof Error ? err : new Error('invalid JSON');
        (error as Error & { statusCode?: number }).statusCode = 400;
        done(error, undefined);
      }
    },
  );

  // Centralized error mapping: AppError -> its status; ZodError -> 400;
  // lock_timeout -> 503; everything else -> 500. The response shape is stable.
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({
        error: { code: err.code, message: err.message, details: err.details },
      });
    }

    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: { code: 'validation_error', message: 'validation failed', details: err.flatten() },
      });
    }

    // A stuck per-charge lock that outlived `lock_timeout` surfaces as Postgres
    // `lock_not_available`. That's transient and retryable, so map it to a clean
    // 503 instead of a 500 (and instead of hanging the request forever).
    if (pgErrorCode(err) === LOCK_TIMEOUT_SQLSTATE) {
      const e = serviceUnavailable('refund is busy, please retry');
      return reply.code(e.status).send({ error: { code: e.code, message: e.message } });
    }

    // Fastify attaches statusCode for things like body-parse failures.
    const statusCode =
      typeof err === 'object' && err !== null && 'statusCode' in err
        ? (err as { statusCode?: unknown }).statusCode
        : undefined;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      const message = err instanceof Error ? err.message : 'bad request';
      return reply.code(statusCode).send({
        error: { code: 'bad_request', message },
      });
    }

    // Unexpected failure: log with the request logger (carries the request id) so
    // the 500 can be correlated to a specific request in the structured logs.
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({
      error: { code: 'internal_error', message: 'internal server error' },
    });
  });

  // Register routes as Fastify plugins so readiness (`app.ready()` / the first
  // `inject`) properly awaits them before any request is served.
  app.register(registerHealthRoutes);
  app.register(registerChargeRoutes);
  app.register(registerStripeWebhook);

  return app;
}
