import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  computeRequestHash,
  createCharge,
  createRefund,
  getChargeView,
} from '../domain/refunds';
import { validation } from '../lib/errors';

/** Body for POST /charges. Currency defaults to usd. */
const createChargeSchema = z.object({
  // Money is always an integer in minor units; reject floats and non-positives.
  amountMinor: z.number().int().positive(),
  currency: z.string().min(1).default('usd'),
});

/** Body for POST /charges/:id/refunds. */
const createRefundSchema = z.object({
  amountMinor: z.number().int().positive(),
  reason: z.string().optional(),
});

/** Path params for charge-scoped routes. */
const chargeParamsSchema = z.object({ id: z.string().uuid() });

export async function registerChargeRoutes(app: FastifyInstance): Promise<void> {
  app.post('/charges', async (req, reply) => {
    const parsed = createChargeSchema.safeParse(req.body);
    if (!parsed.success) throw validation('invalid charge', parsed.error.flatten());

    const charge = await createCharge(parsed.data.amountMinor, parsed.data.currency);
    return reply.code(201).send(charge);
  });

  app.get('/charges/:id', async (req, reply) => {
    const params = chargeParamsSchema.safeParse(req.params);
    if (!params.success) throw validation('invalid charge id', params.error.flatten());

    // getChargeView throws notFound (404) when the charge is missing.
    const view = await getChargeView(params.data.id);
    return reply.code(200).send(view);
  });

  app.post('/charges/:id/refunds', async (req, reply) => {
    const params = chargeParamsSchema.safeParse(req.params);
    if (!params.success) throw validation('invalid charge id', params.error.flatten());

    const body = createRefundSchema.safeParse(req.body);
    if (!body.success) throw validation('invalid refund', body.error.flatten());

    // Optional idempotency key from the header. Empty string is treated as absent.
    const headerKey = req.headers['idempotency-key'];
    const idempotencyKey =
      typeof headerKey === 'string' && headerKey.length > 0 ? headerKey : undefined;

    // The fingerprint is computed here (not in the domain) so the domain stays
    // agnostic about how requests are shaped at the edge.
    const requestHash = computeRequestHash({
      chargeId: params.data.id,
      amountMinor: body.data.amountMinor,
      reason: body.data.reason,
    });

    const { status, body: responseBody } = await createRefund({
      chargeId: params.data.id,
      amountMinor: body.data.amountMinor,
      reason: body.data.reason,
      idempotencyKey,
      requestHash,
    });

    return reply.code(status).send(responseBody);
  });
}
