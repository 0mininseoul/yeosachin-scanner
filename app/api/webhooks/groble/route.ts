import { deliverEarlybirdPaymentAnalytics } from '@/lib/services/earlybird/payment-analytics';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { after, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { handleCherryGrobleEvent } from '@/lib/services/cherry/groble';
import { deliverCherryPaymentAnalytics } from '@/lib/services/cherry/payment-analytics';
import { isJsonRequest } from '@/lib/services/earlybird/contracts';
import { deliverCherryPaymentDiscordNotifications, deliverEarlybirdPaymentDiscordNotifications } from '@/lib/services/earlybird/payment-discord';
import {
    isPaymentIssueDisposition,
    notifyEarlybirdPaymentIssue,
    type PaymentIssueNotice,
} from '@/lib/services/earlybird/payment-issue-discord';
import {
    advanceAdmittedEarlybirdFulfillment,
    earlybirdFulfillmentStore,
    supabaseEarlybirdFulfillmentOperator,
} from '@/lib/services/earlybird/fulfillment-store';
import {
    isEarlybirdAutoAdmissionEligible,
    readEarlybirdAutoAdmissionConfig,
    readEarlybirdPilotAutoAdmissionConfig,
    type EarlybirdAutoAdmissionConfig,
} from '@/lib/services/earlybird/auto-admission-config';
import {
    readGrobleConfig,
    type GrobleConfig,
} from '@/lib/services/groble/config';
import {
    EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION,
    EARLYBIRD_DISCLOSURE_VERSION,
    type PaidEarlybirdPlanId,
} from '@/lib/domain/earlybird/catalog';
import { normalizeKoreanMobileNumber } from '@/lib/services/identity/phone-number';
import { parseGrobleSellerReference } from '@/lib/services/earlybird/seller-reference';
import { paidResultEmailEnabled, sealResultEmailRecipient } from '@/lib/services/earlybird/result-email-recipient';
import {
    isGrobleSubscriptionEventType,
    parseGrobleEventEnvelope,
    parseGroblePaymentCancelRequestedEvent,
    parseGroblePaymentCompletedEvent,
    parseGroblePaymentRefundedEvent,
    verifyGrobleWebhookSignature,
} from '@/lib/services/groble/webhook';
import {
    canonicalCommerceStore,
    recordPaymentEventWithMaintenance,
    type PaymentEventInput,
} from '@/lib/services/commerce/canonical-commerce-store';
import {
    isCanonicalFamilyWriteEnabled,
    queueCanonicalMaintenanceJob,
    withCanonicalMirrorTimeout,
} from '@/lib/services/operations/canonical-operations-store';
import {
    observeRoute,
    type OperationalRequestContext,
} from '@/lib/observability/request';
import { operationalLogger } from '@/lib/observability/server';

const MAX_WEBHOOK_BYTES = 256 * 1_024;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

const finalizationResultSchema = z.array(z.object({
    disposition: z.enum([
        'accepted',
        'duplicate_event',
        'duplicate_payment',
        'unmatched',
        'ambiguous_buyer',
        'mismatch',
        'overflow_refund_required',
        'cancel_requested',
        'cancel_duplicate_event',
        'cancel_unmatched',
        'cancel_mismatch',
        'cancel_before_payment',
        'late_cancelled_payment',
        'refunded',
        'refund_duplicate_event',
        'refund_unmatched',
        'refund_mismatch',
        'partial_refund_recorded',
    ]),
    order_id: z.string().uuid().nullable(),
    status: z.string().nullable(),
    plan_sequence: z.number().int().min(1).max(10).nullable(),
})).length(1);

function response(status: number, body: Record<string, unknown>): NextResponse {
    return NextResponse.json(body, {
        status,
        headers: { 'Cache-Control': 'no-store' },
    });
}

type WebhookEventType =
    | 'payment.completed'
    | 'payment.cancel_requested'
    | 'payment.refunded'
    | 'subscription'
    | 'other';

interface WebhookLogState {
    webhookEventType?: WebhookEventType;
    orderId?: string | null;
    planId?: PaidEarlybirdPlanId;
    amountKrw?: number;
}

async function mirrorCanonicalPaymentEvent(
    input: PaymentEventInput | null,
): Promise<void> {
    if (!input || !isCanonicalFamilyWriteEnabled('payment')) return;
    try {
        const result = await withCanonicalMirrorTimeout(() => recordPaymentEventWithMaintenance(
                canonicalCommerceStore,
                input,
                marker => queueCanonicalMaintenanceJob({
                    kind: 'replay',
                    targetKeyHash: marker.targetKeyHash,
                    contentHash: marker.contentHash,
                }).then(() => undefined),
            ));
        if (result.status === 'unavailable') {
            operationalLogger.emit({
                event: 'groble.webhook_canonical_mirror_unavailable',
                severity: 'error',
                fields: { provider: 'groble', operation: 'payment_mirror', code: result.code },
            });
        }
    } catch (error) {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
            ? error.code
            : 'CANONICAL_PAYMENT_MIRROR_FAILED';
        operationalLogger.emit({
            event: 'groble.webhook_canonical_mirror_failed',
            severity: 'error',
            fields: { provider: 'groble', operation: 'payment_mirror', code },
        });
    }
}

function canonicalPaymentDisposition(
    disposition: z.infer<typeof finalizationResultSchema>[number]['disposition'],
    status: string | null,
): PaymentEventInput['disposition'] {
    if (disposition === 'accepted') return 'accepted';
    if (disposition === 'duplicate_event' || disposition === 'duplicate_payment') return 'duplicate';
    if (status === 'payment_pending') return 'payment_pending';
    return 'rejected';
}

function safeWebhookEventType(value: string): WebhookEventType {
    if (isGrobleSubscriptionEventType(value)) return 'subscription';
    return value === 'payment.completed'
        || value === 'payment.cancel_requested'
        || value === 'payment.refunded'
        ? value
        : 'other';
}

function planForProduct(productId: string, config: GrobleConfig): PaidEarlybirdPlanId | undefined {
    if (productId === config.productIds.basic) return 'basic';
    if (productId === config.productIds.standard) return 'standard';
    if (productId === config.productIds.plus) return 'plus';
    if (productId === config.productIds.pro) return 'pro';
    return undefined;
}

function webhookFields(
    context: OperationalRequestContext,
    state: WebhookLogState,
): Record<string, unknown> {
    return {
        ...context,
        provider: 'groble',
        operation: 'webhook',
        ...(state.webhookEventType
            ? { webhook_event_type: state.webhookEventType }
            : {}),
        ...(state.orderId ? { order_id: state.orderId } : {}),
        ...(state.planId ? { plan_id: state.planId } : {}),
        ...(state.amountKrw === undefined ? {} : { amount_krw: state.amountKrw }),
    };
}

// Operator ping for money the webhook could not settle. It runs after the response
// and swallows every failure, so it never changes the webhook outcome.
function schedulePaymentIssueAlert(notice: PaymentIssueNotice): void {
    const send = () => notifyEarlybirdPaymentIssue(notice).then(() => undefined, () => undefined);
    try {
        after(send);
    } catch {
        void send();
    }
}

async function handlePOST(
    request: Request,
    context: OperationalRequestContext,
): Promise<NextResponse> {
    const reject = (
        status: number,
        body: Record<string, unknown>,
        errorCode: string,
        state: WebhookLogState = {},
    ): NextResponse => {
        operationalLogger.emit({
            event: 'groble.webhook_rejected',
            severity: status >= 500 ? 'error' : 'warn',
            fields: {
                ...webhookFields(context, state),
                disposition: 'rejected',
                error_code: errorCode,
            },
        });
        return response(status, body);
    };

    if (!isJsonRequest(request)) {
        return reject(
            415,
            { received: false, code: 'UNSUPPORTED_MEDIA_TYPE' },
            'VALIDATION_ERROR',
        );
    }

    const declaredLength = Number(request.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_WEBHOOK_BYTES) {
        return reject(
            413,
            { received: false, code: 'PAYLOAD_TOO_LARGE' },
            'VALIDATION_ERROR',
        );
    }

    let rawBody: string;
    try {
        rawBody = await request.text();
    } catch {
        return reject(400, { received: false, code: 'INVALID_BODY' }, 'INVALID_REQUEST');
    }
    if (new TextEncoder().encode(rawBody).byteLength > MAX_WEBHOOK_BYTES) {
        return reject(
            413,
            { received: false, code: 'PAYLOAD_TOO_LARGE' },
            'VALIDATION_ERROR',
        );
    }

    let config;
    try {
        config = readGrobleConfig();
    } catch {
        return reject(
            503,
            {
                received: false,
                code: 'WEBHOOK_CONFIGURATION_UNAVAILABLE',
            },
            'INTERNAL_ERROR',
        );
    }

    try {
        verifyGrobleWebhookSignature({
            rawBody,
            timestamp: request.headers.get('x-groble-timestamp'),
            signature: request.headers.get('x-groble-signature'),
            previousSignature: request.headers.get('x-groble-signature-previous'),
            secret: config.webhookSecret,
            previousSecret: config.webhookPreviousSecret,
            storeSecrets: config.webhookCherryStoreSecret ? [config.webhookCherryStoreSecret] : [],
        });
    } catch {
        return reject(
            401,
            { received: false, code: 'INVALID_SIGNATURE' },
            'UNAUTHORIZED',
        );
    }

    const idempotencyKey = request.headers.get('x-groble-idempotency-key')?.trim();
    if (!idempotencyKey || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
        return reject(
            400,
            { received: false, code: 'INVALID_IDEMPOTENCY_KEY' },
            'VALIDATION_ERROR',
        );
    }

    let envelope;
    try {
        envelope = parseGrobleEventEnvelope(rawBody);
    } catch {
        return reject(
            400,
            { received: false, code: 'INVALID_PAYLOAD' },
            'VALIDATION_ERROR',
        );
    }
    const webhookEventType = safeWebhookEventType(envelope.type);
    operationalLogger.emit({
        event: 'groble.webhook_received',
        severity: 'info',
        fields: {
            ...webhookFields(context, { webhookEventType }),
            disposition: webhookEventType === 'other' ? 'ignored' : 'accepted',
        },
    });
    // Recurring billing is Cherry's alone; the analyzer sells one-time products only.
    const subscriptionEvent = isGrobleSubscriptionEventType(envelope.type);
    if (!subscriptionEvent
        && envelope.type !== 'payment.completed'
        && envelope.type !== 'payment.cancel_requested'
        && envelope.type !== 'payment.refunded') {
        return response(200, { received: true, disposition: 'ignored' });
    }

    let cherryDisposition: string | null;
    try {
        cherryDisposition = await handleCherryGrobleEvent(
            envelope.type, rawBody, Object.values(config.productIds),
        );
    } catch {
        return reject(
            500,
            { received: false, code: 'PERSISTENCE_FAILED' },
            'INTERNAL_ERROR',
            { webhookEventType },
        );
    }
    if (cherryDisposition !== null) {
        operationalLogger.emit({
            event: 'groble.webhook_finalized',
            severity: ['activated', 'renewed', 'refunded', 'partially_refunded'].includes(cherryDisposition)
                ? 'info' : 'warn',
            fields: {
                ...webhookFields(context, { webhookEventType }),
                disposition: `cherry_${cherryDisposition}`,
            },
        });
        if (cherryDisposition === 'activated' || cherryDisposition === 'renewed') {
            // The Discord note and the Amplitude payment event are both best-effort.
            const deliver = () => Promise.allSettled([
                deliverCherryPaymentDiscordNotifications({ limit: 10 }), deliverCherryPaymentAnalytics(),
            ]).then(() => undefined);
            try {
                after(deliver);
            } catch {
                void deliver();
            }
        }
        return response(200, { received: true, disposition: cherryDisposition });
    }
    if (subscriptionEvent) return response(200, { received: true, disposition: 'ignored' });

    let persistence;
    let state: WebhookLogState = { webhookEventType };
    let canonicalPaymentEvent: PaymentEventInput | null = null;
    let autoAdmissionEligible = false;
    // Groble's paid_at or refunded_at, for the operator issue alert.
    let issueEventAt: string | null = null;
    if (envelope.type === 'payment.completed') {
        let payment;
        try {
            payment = parseGroblePaymentCompletedEvent(rawBody);
        } catch (error) {
            if (envelope.eventId.startsWith('evt_test_') && error instanceof z.ZodError) {
                const invalidFields = Array.from(new Set(
                    error.issues.map(issue => issue.path.join('.')).filter(Boolean)
                )).sort();
                return reject(
                    400,
                    {
                        received: false,
                        code: 'INVALID_PAYMENT_PAYLOAD',
                        invalidFields,
                    },
                    'VALIDATION_ERROR',
                    state,
                );
            }
            return reject(
                400,
                { received: false, code: 'INVALID_PAYMENT_PAYLOAD' },
                'VALIDATION_ERROR',
                state,
            );
        }
        state = {
            ...state,
            planId: planForProduct(payment.productId, config),
            amountKrw: payment.amountKrw,
        };
        issueEventAt = payment.paidAt;
        let autoAdmissionConfig: EarlybirdAutoAdmissionConfig;
        try {
            autoAdmissionConfig = readEarlybirdAutoAdmissionConfig();
        } catch {
            return reject(
                503,
                {
                    received: false,
                    code: 'WEBHOOK_CONFIGURATION_UNAVAILABLE',
                },
                'INTERNAL_ERROR',
                state,
            );
        }
        autoAdmissionEligible = isEarlybirdAutoAdmissionEligible(
            payment.paidAt,
            autoAdmissionConfig,
        );
        canonicalPaymentEvent = {
            eventId: payment.eventId,
            idempotencyKey,
            eventType: 'payment.completed',
            paymentId: payment.paymentId,
            orderId: null,
            provider: 'groble',
            disposition: 'accepted',
            payloadHash: createHash('sha256').update(rawBody, 'utf8').digest('hex'),
            payload: {
                event_id: payment.eventId,
                event_type: 'payment.completed',
                payment_id: payment.paymentId,
                product_id: payment.productId,
                amount_krw: payment.amountKrw,
                occurred_at: payment.occurredAt,
                paid_at: payment.paidAt,
            },
            occurredAt: payment.occurredAt,
            amountKrw: payment.amountKrw,
        };
        const buyerPhoneNormalized = normalizeKoreanMobileNumber(payment.buyerPhoneNumber);
        try {
            const params = {
                p_event_id: payment.eventId,
                p_idempotency_key: idempotencyKey,
                p_event_type: 'payment.completed',
                p_occurred_at: payment.occurredAt,
                p_payment_id: payment.paymentId,
                p_buyer_email: payment.buyerEmail,
                p_buyer_phone_normalized: buyerPhoneNormalized,
                // The canonical RPC keeps these compatibility arguments while old
                // application instances drain. Raw buyer contacts are not retained.
                p_buyer_phone_raw: null,
                p_buyer_display_name: null,
                p_product_id: payment.productId,
                p_amount_krw: payment.amountKrw,
                p_paid_at: payment.paidAt,
            };
            const internalSellerReference = parseGrobleSellerReference(
                payment.sellerReference
            );
            let disclosureVersion: string | null = null;
            if (internalSellerReference) {
                const { data, error } = await supabaseAdmin
                    .from('earlybird_orders')
                    .select('disclosure_version,user_id,preflight_id,plan_id,payment_id,seller_reference_confirmed_at,actual_groble_product_id,actual_amount_krw')
                    .eq('groble_seller_reference', internalSellerReference)
                    .maybeSingle();
                if (error) throw new Error('EARLYBIRD_DISCLOSURE_LOOKUP_FAILED');
                disclosureVersion = data?.disclosure_version ?? null;
                if (data && disclosureVersion === EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION && !autoAdmissionEligible) {
                    const pilot = readEarlybirdPilotAutoAdmissionConfig({
                        userId: data.user_id, preflightId: data.preflight_id, planId: data.plan_id,
                    });
                    autoAdmissionEligible = pilot !== null && isEarlybirdAutoAdmissionEligible(payment.paidAt, pilot);
                    if (!autoAdmissionEligible && process.env.VERCEL_ENV === 'production'
                        && data.seller_reference_confirmed_at && data.payment_id === payment.paymentId
                        && data.actual_groble_product_id === payment.productId && data.actual_amount_krw === payment.amountKrw) {
                        // Recovery can replace the preflight. Acknowledge the same confirmed payment
                        // without enrolling an order or replaying the email recipient write.
                        return response(200, { received: true, disposition: 'duplicate_payment' });
                    }
                }
            }
            if (disclosureVersion === EARLYBIRD_DISCLOSURE_VERSION) autoAdmissionEligible = false;
            if (disclosureVersion === EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION) {
                let sealed: string | null = null;
                if (autoAdmissionEligible && internalSellerReference && process.env.VERCEL_ENV === 'production'
                    && paidResultEmailEnabled(process.env)) {
                    try {
                        sealed = sealResultEmailRecipient(payment.buyerEmail, internalSellerReference, process.env);
                    } catch {
                        console.error('Paid result delivery encryption is unavailable.');
                    }
                }
                if (!sealed) {
                    return reject(503, { received: false, code: 'RESULT_EMAIL_CAPTURE_UNAVAILABLE' },
                        'INTERNAL_ERROR', state);
                }
                persistence = await supabaseAdmin.rpc('finalize_paid_analysis_with_result_email_v1', {
                    ...params, p_seller_reference: internalSellerReference, p_sealed_recipient: sealed,
                });
            } else if (autoAdmissionEligible) {
                persistence = await supabaseAdmin.rpc('finalize_automatic_paid_analysis_v1', {
                    ...params, p_seller_reference: internalSellerReference,
                });
            } else {
                persistence = internalSellerReference
                    ? await supabaseAdmin.rpc(
                        'finalize_earlybird_groble_payment_by_reference',
                        {
                            p_seller_reference: internalSellerReference,
                            ...params,
                        }
                    )
                    : await supabaseAdmin.rpc(
                        'finalize_earlybird_groble_payment',
                        params
                    );
            }
        } catch {
            return reject(
                500,
                { received: false, code: 'PERSISTENCE_FAILED' },
                'INTERNAL_ERROR',
                state,
            );
        }
    } else if (envelope.type === 'payment.cancel_requested') {
        let cancellation;
        try {
            cancellation = parseGroblePaymentCancelRequestedEvent(rawBody);
        } catch {
            return reject(
                400,
                { received: false, code: 'INVALID_PAYMENT_PAYLOAD' },
                'VALIDATION_ERROR',
                state,
            );
        }
        state = {
            ...state,
            planId: planForProduct(cancellation.productId, config),
            amountKrw: cancellation.amountKrw,
        };
        canonicalPaymentEvent = {
            eventId: cancellation.eventId,
            idempotencyKey,
            eventType: 'payment.cancel_requested',
            paymentId: cancellation.paymentId,
            orderId: null,
            provider: 'groble',
            disposition: 'accepted',
            payloadHash: createHash('sha256').update(rawBody, 'utf8').digest('hex'),
            payload: {
                event_id: cancellation.eventId,
                event_type: 'payment.cancel_requested',
                payment_id: cancellation.paymentId,
                product_id: cancellation.productId,
                amount_krw: cancellation.amountKrw,
                occurred_at: cancellation.occurredAt,
                requested_at: cancellation.requestedAt,
            },
            occurredAt: cancellation.occurredAt,
            amountKrw: cancellation.amountKrw,
        };
        try {
            persistence = await supabaseAdmin.rpc(
                'finalize_earlybird_groble_cancel_request',
                {
                    p_event_id: cancellation.eventId,
                    p_idempotency_key: idempotencyKey,
                    p_event_type: 'payment.cancel_requested',
                    p_occurred_at: cancellation.occurredAt,
                    p_payment_id: cancellation.paymentId,
                    p_product_id: cancellation.productId,
                    p_amount_krw: cancellation.amountKrw,
                    p_requested_at: cancellation.requestedAt,
                }
            );
        } catch {
            return reject(
                500,
                { received: false, code: 'PERSISTENCE_FAILED' },
                'INTERNAL_ERROR',
                state,
            );
        }
    } else {
        let refund;
        try {
            refund = parseGroblePaymentRefundedEvent(rawBody);
        } catch {
            return reject(
                400,
                { received: false, code: 'INVALID_PAYMENT_PAYLOAD' },
                'VALIDATION_ERROR',
                state,
            );
        }
        state = {
            ...state,
            planId: planForProduct(refund.productId, config),
            amountKrw: refund.amountKrw,
        };
        issueEventAt = refund.refundedAt;
        canonicalPaymentEvent = {
            eventId: refund.eventId,
            idempotencyKey,
            eventType: 'payment.refunded',
            paymentId: refund.paymentId,
            orderId: null,
            provider: 'groble',
            disposition: 'accepted',
            payloadHash: createHash('sha256').update(rawBody, 'utf8').digest('hex'),
            payload: {
                event_id: refund.eventId,
                event_type: 'payment.refunded',
                payment_id: refund.paymentId,
                product_id: refund.productId,
                amount_krw: refund.amountKrw,
                refund_amount_krw: refund.refundAmountKrw,
                partial_refund: refund.partialRefund,
                occurred_at: refund.occurredAt,
                refunded_at: refund.refundedAt,
            },
            occurredAt: refund.occurredAt,
            amountKrw: refund.amountKrw,
        };
        try {
            persistence = await supabaseAdmin.rpc(
                'finalize_earlybird_groble_refund',
                {
                    p_event_id: refund.eventId,
                    p_idempotency_key: idempotencyKey,
                    p_event_type: 'payment.refunded',
                    p_occurred_at: refund.occurredAt,
                    p_payment_id: refund.paymentId,
                    p_product_id: refund.productId,
                    p_amount_krw: refund.amountKrw,
                    p_refund_amount_krw: refund.refundAmountKrw,
                    p_partial_refund: refund.partialRefund,
                    p_refunded_at: refund.refundedAt,
                }
            );
        } catch {
            return reject(
                500,
                { received: false, code: 'PERSISTENCE_FAILED' },
                'INTERNAL_ERROR',
                state,
            );
        }
    }

    const { data, error } = persistence;
    if (error) {
        return reject(
            500,
            { received: false, code: 'PERSISTENCE_FAILED' },
            'INTERNAL_ERROR',
            state,
        );
    }
    const parsed = finalizationResultSchema.safeParse(data);
    if (!parsed.success) {
        return reject(
            500,
            { received: false, code: 'INVALID_PERSISTENCE_RESULT' },
            'INTERNAL_ERROR',
            state,
        );
    }

    const finalization = parsed.data[0];
    const orderId = finalization.order_id;
    if (canonicalPaymentEvent) {
        canonicalPaymentEvent = {
            ...canonicalPaymentEvent,
            orderId,
            disposition: canonicalPaymentDisposition(finalization.disposition, finalization.status),
            payload: {
                ...canonicalPaymentEvent.payload,
                order_id: orderId,
                disposition: canonicalPaymentDisposition(finalization.disposition, finalization.status),
            },
        };
    }
    await mirrorCanonicalPaymentEvent(canonicalPaymentEvent);
    const shouldAdmit = envelope.type === 'payment.completed'
        && autoAdmissionEligible
        && orderId !== null
        && (
            finalization.disposition === 'accepted'
            || finalization.disposition === 'duplicate_event'
            || finalization.disposition === 'duplicate_payment'
        );
    let admittedIdentity: Awaited<
        ReturnType<typeof earlybirdFulfillmentStore.admit>
    > | null = null;
    if (shouldAdmit) {
        try {
            const { data: order, error } = await supabaseAdmin
                .from('earlybird_orders')
                .select('disclosure_version,seller_reference_confirmed_at')
                .eq('id', orderId)
                .single();
            if (error || !order) throw new Error('EARLYBIRD_DISCLOSURE_LOOKUP_FAILED');
            if (order.disclosure_version === 'earlybird-auto-start-v2'
                || (order.disclosure_version === EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION
                    && order.seller_reference_confirmed_at)) {
                if (finalization.status === 'paid') {
                    await supabaseEarlybirdFulfillmentOperator.bindCredentialSlot(
                        orderId,
                        'secondary'
                    );
                }
                admittedIdentity = await earlybirdFulfillmentStore.admit(orderId);
            }
        } catch {
            return reject(
                500,
                { received: false, code: 'PERSISTENCE_FAILED' },
                'INTERNAL_ERROR',
                { ...state, orderId },
            );
        }
    }
    operationalLogger.emit({
        event: 'groble.webhook_finalized',
        severity: finalization.disposition === 'accepted' ? 'info' : 'warn',
        fields: {
            ...webhookFields(context, {
                ...state,
                orderId,
            }),
            disposition: finalization.disposition,
        },
    });

    // Only the first delivery of an event can reach here with an issue disposition:
    // the finalize RPCs answer a retried event with duplicate_event or
    // refund_duplicate_event, so a Groble retry never alerts twice.
    const issueEventType = envelope.type;
    if (issueEventAt !== null && state.amountKrw !== undefined
        && isPaymentIssueDisposition(issueEventType, finalization.disposition)) {
        schedulePaymentIssueAlert({
            eventType: issueEventType,
            disposition: finalization.disposition,
            orderId,
            orderStatus: finalization.status,
            productPlanId: state.planId ?? null,
            amountKrw: state.amountKrw,
            occurredAt: issueEventAt,
        });
    }

    if (finalization.disposition === 'accepted' || admittedIdentity !== null) {
        const recordApprovedPayment = envelope.type === 'payment.completed' && orderId !== null
            && finalization.disposition === 'accepted';
        const admitted = admittedIdentity;
        const deliver = async () => {
            if (finalization.disposition !== 'accepted') return;
            await deliverEarlybirdPaymentDiscordNotifications({ limit: 10 })
                .catch(() => undefined);
        };
        const advance = async () => {
            if (!admitted) return;
            await advanceAdmittedEarlybirdFulfillment(admitted)
                .catch(() => undefined);
        };
        const runAfter = async () => {
            await Promise.all([
                deliver(),
                advance(),
                recordApprovedPayment
                    ? deliverEarlybirdPaymentAnalytics({ orderId, limit: 1 }).catch(() => undefined)
                    : Promise.resolve(),
            ]);
        };
        try {
            after(runAfter);
        } catch {
            void runAfter();
        }
    }

    return response(200, {
        received: true,
        disposition: finalization.disposition,
    });
}

export async function POST(request: Request): Promise<NextResponse> {
    return observeRoute(
        request,
        '/api/webhooks/groble',
        context => handlePOST(request, context),
    );
}
