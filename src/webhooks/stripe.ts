import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool';
import { updateRefundStatus } from '../domain/refunds';
import { badSignature } from '../lib/errors';
import { verify } from '../lib/signature';

/**
 * Minimal shape of the Stripe-style events we care about. We validate the
 * envelope but stay liberal about `data`, narrowing only for the types we act on.
 */
const eventSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.unknown(),
});

/** `data` payload for a refund.updated event. */
const refundUpdatedDataSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['succeeded', 'failed']),
});

export async function registerStripeWebhook(app: FastifyInstance): Promise<void> {
  app.post('/webhooks/stripe', async (req, reply) => {
    const secret = process.env.WEBHOOK_SIGNING_SECRET;
    if (!secret) {
      // Misconfiguration, not a client error — fail loudly rather than silently
      // accepting unverified events.
      throw new Error('WEBHOOK_SIGNING_SECRET is not set');
    }

    // Signatures must be checked over the EXACT received bytes. req.rawBody is the
    // buffer captured by the content-type parser; req.body is the JSON-parsed view.
    const rawBody = req.rawBody ?? '';
    const header = req.headers['stripe-signature'];
    const signatureHeader = typeof header === 'string' ? header : undefined;

    if (!verify(rawBody, signatureHeader, secret)) {
      throw badSignature();
    }

    const parsed = eventSchema.safeParse(req.body);
    if (!parsed.success) {
      // Signature was valid but the envelope is malformed — still a bad request.
      throw badSignature('malformed event');
    }
    const event = parsed.data;

    // Deduplicate: claim the event id. If the insert finds an existing row, this
    // delivery is a duplicate and must NOT be reprocessed (handlers may not be
    // idempotent for every type). This is a write-and-check, atomic per event id.
    const claim = await pool.query(
      `INSERT INTO processed_webhooks (event_id) VALUES ($1)
       ON CONFLICT (event_id) DO NOTHING`,
      [event.id],
    );
    if (claim.rowCount === 0) {
      return reply.code(200).send({ received: true, duplicate: true });
    }

    // First time we've seen this event: handle the types we understand.
    if (event.type === 'refund.updated') {
      const data = refundUpdatedDataSchema.safeParse(event.data);
      if (data.success) {
        const result = await updateRefundStatus(data.data.id, data.data.status);
        if (result.outcome === 'skipped_over_refund') {
          // The transition (e.g. a failed->succeeded reactivation) would push the
          // charge's active total over its amount. We REFUSE to apply it but still
          // treat the event as processed: the event id is consumed, we ack 200,
          // and the impossible state is never committed. Log so it's visible.
          req.log.warn(
            { refundId: data.data.id, eventId: event.id, targetStatus: data.data.status },
            'refund.updated would over-refund the charge; transition refused (not applied)',
          );
        }
      }
      // If the data is malformed we still ack — the event id is consumed and the
      // provider should not keep retrying a structurally broken event.
    }
    // Unknown/unhandled types: accept and ignore.

    return reply.code(200).send({ received: true });
  });
}
