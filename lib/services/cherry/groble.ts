import { supabaseAdmin } from '@/lib/supabase/admin';
import {
    isGrobleSubscriptionEventType, parseGroblePaymentCancelRequestedEvent, parseGroblePaymentCompletedEvent,
    parseGroblePaymentRefundedEvent, parseGrobleSubscriptionLifecycleEvent, parseGrobleSubscriptionPaymentCompletedEvent,
    parseGrobleSubscriptionPaymentFailedEvent, parseGrobleSubscriptionPaymentRefundedEvent, type GrobleSubscriptionEventType,
} from '@/lib/services/groble/webhook';
import { parseGrobleSellerReference } from '@/lib/services/earlybird/seller-reference';
import { normalizeKoreanMobileNumber } from '@/lib/services/identity/phone-number';
import { assertNoDatabaseError, cherryRpc } from './rpc';

const ORDER_REF = /^chr_[0-9a-f]{32}$/;

/** Current products, products of earlier orders, and payments already recorded here. */
async function isCherryEvent(productId: string, paymentId: string): Promise<boolean> {
    const lookups = await Promise.all([
        supabaseAdmin.from('cherry_offers').select('code').eq('groble_product_id', productId).limit(1),
        supabaseAdmin.from('cherry_payments').select('id').eq('groble_product_id', productId).limit(1),
        supabaseAdmin.from('cherry_payments').select('id').eq('provider_payment_id', paymentId).limit(1),
    ]);
    for (const { error } of lookups) assertNoDatabaseError('groble_product', error);
    return lookups.some(({ data }) => (data?.length ?? 0) > 0);
}

/**
 * Handles a verified Groble event that belongs to Cherry and returns its disposition. Null leaves the
 * event to the analyzer. The database is asked only about products the analyzer does not sell.
 */
export async function handleCherryGrobleEvent(
    type: string, rawBody: string, analyzerProductIds: readonly string[],
): Promise<string | null> {
    if (isGrobleSubscriptionEventType(type)) return handleSubscriptionEvent(type, rawBody, analyzerProductIds);
    if (type === 'payment.completed') {
        let payment;
        try {
            payment = parseGroblePaymentCompletedEvent(rawBody);
        } catch {
            return null;
        }
        const orderRef = payment.sellerReference && ORDER_REF.test(payment.sellerReference) ? payment.sellerReference : null;
        // An analyzer product or order number is never Cherry's, whatever else the event says.
        if (analyzerProductIds.includes(payment.productId) || parseGrobleSellerReference(payment.sellerReference)) return null;
        if (!orderRef && !await isCherryEvent(payment.productId, payment.paymentId)) return null;
        const result = await cherryRpc<{ disposition: string }>('cherry_record_payment', {
            p_event_id: payment.eventId, p_provider: 'groble', p_order_ref: orderRef, p_provider_payment_id: payment.paymentId,
            p_product_id: payment.productId, p_amount_krw: payment.amountKrw, p_paid_at: payment.paidAt,
            p_buyer_phone: normalizeKoreanMobileNumber(payment.buyerPhoneNumber),
        });
        return result.disposition;
    }
    if (type === 'payment.refunded') {
        let refund;
        try {
            refund = parseGroblePaymentRefundedEvent(rawBody);
        } catch {
            return null;
        }
        if (analyzerProductIds.includes(refund.productId) || !await isCherryEvent(refund.productId, refund.paymentId)) return null;
        const result = await cherryRpc<{ disposition: string }>('cherry_record_refund', {
            p_event_id: refund.eventId, p_provider: 'groble', p_provider_payment_id: refund.paymentId,
            p_amount_krw: refund.refundAmountKrw, p_partial: refund.partialRefund,
        });
        return result.disposition;
    }
    if (type === 'payment.cancel_requested') {
        let request;
        try {
            request = parseGroblePaymentCancelRequestedEvent(rawBody);
        } catch {
            return null;
        }
        if (analyzerProductIds.includes(request.productId) || !await isCherryEvent(request.productId, request.paymentId)) return null;
        const { error } = await supabaseAdmin.from('cherry_payment_events').upsert({
            event_id: request.eventId, provider: 'groble', event_type: 'payment.cancel_requested',
            provider_payment_id: request.paymentId, amount_krw: request.amountKrw, disposition: 'cancel_requested',
        }, { onConflict: 'event_id', ignoreDuplicates: true });
        assertNoDatabaseError('groble_cancel_request', error);
        return 'cancel_requested';
    }
    return null;
}

/** Only Cherry sells recurring plans, so an unreadable recurring event must be retried, never dropped. */
function parsed<T>(parse: (rawBody: string) => T, rawBody: string): T {
    try {
        return parse(rawBody);
    } catch {
        throw new Error('CHERRY_GROBLE_SUBSCRIPTION_PAYLOAD_INVALID');
    }
}

/**
 * Groble recurring billing. Every event but a round refund carries the order reference of the first
 * payment; a refund is matched by the refunded round's payment ID. Event keys follow Groble's own
 * idempotency keys, since an event ID is not documented to stay the same across redeliveries.
 */
async function handleSubscriptionEvent(
    type: GrobleSubscriptionEventType, rawBody: string, analyzerProductIds: readonly string[],
): Promise<string | null> {
    const orderRefOf = (reference: string | null) => reference && ORDER_REF.test(reference) ? reference : null;
    const isCherry = async (productId: string, paymentId: string, reference: string | null) =>
        !analyzerProductIds.includes(productId) && !parseGrobleSellerReference(reference)
        && (orderRefOf(reference) !== null || await isCherryEvent(productId, paymentId));
    const disposition = async (name: string, params: Record<string, unknown>) =>
        (await cherryRpc<{ disposition: string }>(name, params)).disposition;

    if (type === 'subscription_payment.completed') {
        const payment = parsed(parseGrobleSubscriptionPaymentCompletedEvent, rawBody);
        if (!await isCherry(payment.productId, payment.paymentId, payment.sellerReference)) return null;
        return disposition('cherry_record_subscription_payment', {
            p_event_id: payment.eventId, p_order_ref: orderRefOf(payment.sellerReference), p_provider_payment_id: payment.paymentId,
            p_product_id: payment.productId, p_amount_krw: payment.amountKrw, p_paid_at: payment.paidAt,
            p_billing_reason: payment.billingReason, p_round: payment.round, p_next_billing_on: payment.nextBillingDate,
            p_cycle_months: payment.cycleMonths, p_buyer_phone: normalizeKoreanMobileNumber(payment.buyerPhoneNumber),
        });
    }
    if (type === 'subscription_payment.refunded') {
        const refund = parsed(parseGrobleSubscriptionPaymentRefundedEvent, rawBody);
        if (!await isCherry(refund.productId, refund.paymentId, null)) return null;
        return disposition('cherry_record_subscription_refund', {
            p_event_id: `gsub-refund:${refund.paymentId}:${refund.refundedAt}`, p_provider_payment_id: refund.paymentId,
            p_amount_krw: refund.refundAmountKrw, p_partial: refund.partialRefund,
        });
    }
    if (type === 'subscription_payment.failed') {
        const failure = parsed(parseGrobleSubscriptionPaymentFailedEvent, rawBody);
        if (!await isCherry(failure.productId, failure.attemptId, failure.sellerReference)) return null;
        return disposition('cherry_record_subscription_event', {
            p_event_id: `gsub-failed:${failure.attemptId}:${failure.attemptNumber}`, p_event_type: type,
            p_order_ref: orderRefOf(failure.sellerReference), p_provider_payment_id: failure.attemptId,
            p_amount_krw: failure.amountKrw, p_occurred_at: failure.occurredAt, p_final: failure.isFinal,
        });
    }
    const change = parsed(parseGrobleSubscriptionLifecycleEvent, rawBody);
    if (!await isCherry(change.productId, change.paymentId, change.sellerReference)) return null;
    const reference = orderRefOf(change.sellerReference);
    return disposition('cherry_record_subscription_event', {
        p_event_id: change.type === 'subscription.cancel_requested'
            ? `gsub-cancel:${reference ?? change.paymentId}:${change.at}` : `gsub-terminated:${change.paymentId}:${change.at}`,
        p_event_type: change.type, p_order_ref: reference, p_provider_payment_id: change.paymentId,
        p_amount_krw: change.amountKrw, p_occurred_at: change.at, p_final: false,
    });
}
