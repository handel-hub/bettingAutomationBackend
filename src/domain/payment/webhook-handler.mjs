// @ts-check
import { withTransaction } from '../../persistence/transaction.mjs';
import { rootLogger } from '../../utils/Logger.mjs';
import { getContext } from '../../utils/context.mjs';
import { canonicalStringify } from '../../protocol/canonical.mjs';
import { sha256 } from '../../crypto/hashing.mjs';

const paymentLogger = rootLogger.child({ component: 'PaymentWebhook' });

/**
 * Derive a deterministic, provider-scoped webhook event identity.
 * Never uses Date.now() or random UUIDs as fallback.
 *
 * @param {string} provider
 * @param {string} eventType
 * @param {Record<string, any>} payload
 * @param {string | Buffer | null} [rawPayload]
 * @returns {{ providerEventId: string, isFallback: boolean, providerTxId: string | null, checkoutReference: string | null }}
 */
export function deriveWebhookEventIdentity(provider, eventType, payload, rawPayload = null) {
  const normalizedProvider = String(provider || 'unknown').trim().toLowerCase();
  const normalizedEvent = String(eventType || 'UNKNOWN_EVENT').trim();
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};

  const providerTxId = data.id !== undefined && data.id !== null && String(data.id).trim() !== ''
    ? String(data.id).trim()
    : null;
  const checkoutReference = (data.tx_ref || data.reference)
    ? String(data.tx_ref || data.reference).trim()
    : null;

  const topLevelId = payload?.id !== undefined && payload?.id !== null && String(payload.id).trim() !== ''
    ? String(payload.id).trim()
    : null;

  if (topLevelId) {
    return {
      providerEventId: `${normalizedEvent}:${topLevelId}`,
      isFallback: false,
      providerTxId,
      checkoutReference
    };
  }

  if (providerTxId) {
    return {
      providerEventId: `${normalizedEvent}:${providerTxId}`,
      isFallback: false,
      providerTxId,
      checkoutReference
    };
  }

  // Deterministic canonical fallback when provider omits all event/tx IDs.
  // Limitation: two genuinely distinct events with byte-identical payloads would hash identically.
  const canonicalInput = rawPayload
    ? (Buffer.isBuffer(rawPayload) ? rawPayload.toString('utf8') : String(rawPayload))
    : canonicalStringify({ provider: normalizedProvider, eventType: normalizedEvent, payload });
  const digest = sha256(`${normalizedProvider}|${normalizedEvent}|${canonicalInput}`);

  return {
    providerEventId: `fb_${digest.slice(0, 40)}`,
    isFallback: true,
    providerTxId,
    checkoutReference
  };
}

/**
 * Handle incoming payment webhook with provider-scoped event deduplication.
 * Accepts accountless webhooks (accountId = null) without rejecting or inventing attribution.
 *
 * @param {string} provider
 * @param {string} providerEventId
 * @param {string} eventType
 * @param {string | null | undefined} accountId
 * @param {string} idempotencyKey
 * @param {Record<string, any>} payload
 * @param {{ checkoutReference?: string | null, providerTxId?: string | null }} [meta]
 */
export async function handleWebhook(provider, providerEventId, eventType, accountId, idempotencyKey, payload, meta = {}) {
  const ctx = getContext();
  const normalizedProvider = String(provider || 'unknown').trim().toLowerCase();
  const normalizedEventId = String(providerEventId).trim();
  const outboxIdempotencyKey = `webhook:${normalizedProvider}:${normalizedEventId}`;
  const traceId = ctx?.traceId || outboxIdempotencyKey;

  const checkoutReference = meta.checkoutReference ??
    (payload?.data?.tx_ref || payload?.data?.reference ? String(payload.data.tx_ref || payload.data.reference).trim() : null);
  const providerTxId = meta.providerTxId ??
    (payload?.data?.id !== undefined && payload?.data?.id !== null ? String(payload.data.id).trim() : null);

  const enrichedPayload = {
    ...payload,
    _traceId: traceId,
    _provider: normalizedProvider,
    _providerEventId: normalizedEventId
  };

  return withTransaction('READ COMMITTED', async (client) => {
    const existingRes = await client.query(
      'SELECT event_id FROM payment_events WHERE provider = $1 AND provider_event_id = $2 LIMIT 1',
      [normalizedProvider, normalizedEventId]
    );
    if (existingRes.rows.length > 0) {
      paymentLogger.info({
        event: 'payment_webhook_duplicate_skipped',
        provider: normalizedProvider,
        providerEventId: normalizedEventId,
        checkoutReference,
        accountId: accountId || null
      }, `Duplicate payment webhook skipped: ${normalizedProvider}:${normalizedEventId}`);
      return { skipped: true, duplicate: true };
    }

    const isFailed = eventType.includes('fail') || eventType.includes('declined');
    const paymentStatus = isFailed ? 'FAILED' : 'RECEIVED';

    let paymentEventId;
    try {
      const insRes = await client.query(
        `INSERT INTO payment_events (
           provider_event_id, provider, event_type, account_id, idempotency_key,
           status, provider_tx_id, checkout_reference, raw_payload
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (provider, provider_event_id) DO NOTHING
         RETURNING event_id`,
        [
          normalizedEventId,
          normalizedProvider,
          eventType,
          accountId || null,
          outboxIdempotencyKey,
          paymentStatus,
          providerTxId,
          checkoutReference,
          JSON.stringify(enrichedPayload)
        ]
      );

      if (insRes.rows.length === 0) {
        return { skipped: true, duplicate: true };
      }
      paymentEventId = insRes.rows[0].event_id;
    } catch (insertErr) {
      if (insertErr.code === '23505') {
        return { skipped: true, duplicate: true };
      }
      throw insertErr;
    }

    try {
      await client.query(
        `INSERT INTO outbox_events (event_type, payload, idempotency_key, payment_event_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          eventType,
          JSON.stringify({ ...enrichedPayload, _paymentEventId: paymentEventId }),
          outboxIdempotencyKey,
          paymentEventId
        ]
      );
    } catch (outboxErr) {
      if (outboxErr.code === '23505') {
        return { skipped: true, duplicate: true };
      }
      throw outboxErr;
    }

    paymentLogger.info({
      event: 'payment_webhook_enqueued',
      provider: normalizedProvider,
      providerEventId: normalizedEventId,
      paymentEventId,
      eventType,
      accountId: accountId || null,
      checkoutReference,
      traceId
    }, `Payment webhook enqueued into outbox: ${eventType} (${normalizedProvider})`);

    return { success: true, eventId: paymentEventId, idempotencyKey: outboxIdempotencyKey };
  });
}
