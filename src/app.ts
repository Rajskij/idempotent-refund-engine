import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { AppError } from './lib/errors';
import { registerChargeRoutes } from './routes/charges';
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
  const app = Fastify({ logger: false });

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
  // everything else -> 500. The response shape is stable for clients.
  app.setErrorHandler((err, _req, reply) => {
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

    app.log.error(err);
    return reply.code(500).send({
      error: { code: 'internal_error', message: 'internal server error' },
    });
  });

  // Register routes as Fastify plugins so readiness (`app.ready()` / the first
  // `inject`) properly awaits them before any request is served.
  app.register(registerChargeRoutes);
  app.register(registerStripeWebhook);

  return app;
}
