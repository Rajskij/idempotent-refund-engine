/**
 * A single, typed error shape for everything the API can refuse to do.
 *
 * Every operational failure is an `AppError` carrying an HTTP `status`, a stable
 * machine-readable `code`, and optional structured `details`. The Fastify error
 * handler knows how to turn this into a JSON response, so route/domain code can
 * just throw the right helper and forget about serialization.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
    // Restore prototype chain for `instanceof` across the ES2022 transpile target.
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export function notFound(message = 'not found', details?: unknown): AppError {
  return new AppError(404, 'not_found', message, details);
}

/** Refund would push total refunded past the charge amount. */
export function overRefund(details: {
  chargeAmount: number;
  alreadyRefunded: number;
  requested: number;
  refundable: number;
}): AppError {
  return new AppError(422, 'over_refund', 'refund exceeds refundable amount', details);
}

/** Same idempotency key reused with a different request fingerprint. */
export function idempotencyConflict(details?: unknown): AppError {
  return new AppError(
    409,
    'idempotency_conflict',
    'idempotency key reused with a different request',
    details,
  );
}

/** Webhook signature missing, malformed, expired, or wrong. */
export function badSignature(message = 'invalid signature'): AppError {
  return new AppError(400, 'bad_signature', message);
}

/** Input failed schema validation. */
export function validation(message = 'validation failed', details?: unknown): AppError {
  return new AppError(400, 'validation_error', message, details);
}

/** A lock could not be acquired in time (lock_timeout fired). Retryable. */
export function serviceUnavailable(message = 'service temporarily unavailable'): AppError {
  return new AppError(503, 'service_unavailable', message);
}

/**
 * SQLSTATE raised by the `enforce_no_over_refund` trigger in db/schema.sql.
 * Lets domain code recognize the DB-level backstop firing and map it to the
 * clean over-refund (422) / webhook-skip path instead of a generic 500.
 */
export const OVER_REFUND_SQLSTATE = 'OR001';

/** Postgres `lock_not_available` SQLSTATE (raised when lock_timeout fires). */
export const LOCK_TIMEOUT_SQLSTATE = '55P03';

/** Narrow an unknown thrown value to a pg error carrying a `code` (SQLSTATE). */
export function pgErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}
