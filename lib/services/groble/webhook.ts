import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const FIVE_MINUTES_SECONDS = 300;
const HEX_SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
// Groble treats this as an opaque merchant field. It must not be constrained
// to this application's `ord.<hex>` checkout reference at the wire boundary.
const GROBLE_VENDOR_SELLER_REFERENCE_PATTERN = /^[A-Za-z0-9-_.:=~]{1,128}$/;

const boundedIdentifier = z.string().trim().min(1).max(256);
const eventIdentifier = z.string().min(1).max(256).refine(
    value => value === value.trim(),
    'Invalid event identifier.'
);
const isoTimestamp = z.string().regex(ISO_TIMESTAMP_PATTERN).refine(
    value => Number.isFinite(Date.parse(value)),
    'Invalid timestamp.'
);

const paymentCompletedSchema = z.object({
    id: eventIdentifier,
    type: z.literal('payment.completed'),
    version: z.string().trim().min(1).max(64),
    occurredAt: isoTimestamp,
    data: z.object({
        object: z.object({
            merchantUid: boundedIdentifier,
            sellerReference: z.string()
                .regex(GROBLE_VENDOR_SELLER_REFERENCE_PATTERN)
                .optional(),
            buyer: z.object({
                email: z.string().trim().email().max(320),
                phoneNumber: z.string().trim().min(1).max(64).optional(),
            }),
            content: z.object({
                id: boundedIdentifier,
                paymentType: z.literal('ONE_TIME'),
                inputMode: z.enum(['PAYMENT_WINDOW', 'NORMAL', 'SIMPLE']),
            }),
            pricing: z.object({
                currency: z.literal('KRW'),
                finalAmount: z.number().int().min(0).max(1_000_000_000),
            }),
            payment: z.object({
                purchasedAt: isoTimestamp,
            }),
        }),
    }),
});

const paymentCancelRequestedSchema = z.object({
    id: eventIdentifier,
    type: z.literal('payment.cancel_requested'),
    version: z.string().trim().min(1).max(64),
    occurredAt: isoTimestamp,
    data: z.object({
        object: z.object({
            merchantUid: boundedIdentifier,
            content: z.object({
                id: boundedIdentifier,
                paymentType: z.literal('ONE_TIME'),
                inputMode: z.enum(['PAYMENT_WINDOW', 'NORMAL', 'SIMPLE']),
            }),
            pricing: z.object({
                currency: z.literal('KRW'),
                finalAmount: z.number().int().min(0).max(1_000_000_000),
            }),
            cancelRequest: z.object({
                requestedBy: z.literal('BUYER'),
                requestedAt: isoTimestamp,
            }),
        }),
    }),
});

const paymentRefundedSchema = z.object({
    id: eventIdentifier,
    type: z.literal('payment.refunded'),
    version: z.string().trim().min(1).max(64),
    occurredAt: isoTimestamp,
    data: z.object({
        object: z.object({
            merchantUid: boundedIdentifier,
            content: z.object({
                id: boundedIdentifier,
                paymentType: z.literal('ONE_TIME'),
                inputMode: z.enum(['PAYMENT_WINDOW', 'NORMAL', 'SIMPLE']),
            }),
            pricing: z.object({
                currency: z.literal('KRW'),
                finalAmount: z.number().int().min(0).max(1_000_000_000),
            }),
            refund: z.object({
                amount: z.number().int().min(0).max(1_000_000_000),
                currency: z.literal('KRW'),
                partialRefund: z.boolean(),
                cancelledBy: z.enum(['BUYER', 'SELLER', 'ADMIN']),
                refundedAt: isoTimestamp,
            }),
        }),
    }),
});

const eventEnvelopeSchema = z.object({
    id: eventIdentifier,
    type: z.string().trim().min(1).max(64),
});

export interface VerifyGrobleWebhookSignatureInput {
    rawBody: string;
    timestamp: string | null;
    signature: string | null;
    previousSignature: string | null;
    secret: string;
    previousSecret: string | null;
    /**
     * Signing secrets of the other Groble stores that post to this same URL (Cherry sells from its own store).
     * Each store signs `x-groble-signature` with its own secret, so these are tried on the current signature.
     */
    storeSecrets?: readonly string[];
    nowMs?: number;
}

export interface GroblePaymentCompletedEvent {
    eventId: string;
    occurredAt: string;
    paymentId: string;
    buyerEmail: string;
    buyerPhoneNumber: string | null;
    sellerReference: string | null;
    productId: string;
    amountKrw: number;
    paidAt: string;
}

export interface GroblePaymentCancelRequestedEvent {
    eventId: string;
    occurredAt: string;
    paymentId: string;
    productId: string;
    amountKrw: number;
    requestedAt: string;
}

export interface GroblePaymentRefundedEvent {
    eventId: string;
    occurredAt: string;
    paymentId: string;
    productId: string;
    amountKrw: number;
    refundAmountKrw: number;
    partialRefund: boolean;
    refundedAt: string;
}

export interface GrobleEventEnvelope {
    eventId: string;
    type: string;
}

function calculateSignature(secret: string, timestamp: string, rawBody: string): Buffer {
    return createHmac('sha256', secret)
        .update(`${timestamp}.${rawBody}`)
        .digest();
}

function matchesSignature(candidate: string | null, expected: Buffer): boolean {
    if (!candidate || !HEX_SHA256_PATTERN.test(candidate)) return false;
    const actual = Buffer.from(candidate, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function verifyGrobleWebhookSignature(
    input: VerifyGrobleWebhookSignatureInput
): void {
    if (!input.timestamp || !/^\d{1,16}$/.test(input.timestamp)) {
        throw new Error('Invalid Groble webhook timestamp.');
    }

    const timestampSeconds = Number(input.timestamp);
    const nowSeconds = Math.floor((input.nowMs ?? Date.now()) / 1_000);
    if (!Number.isSafeInteger(timestampSeconds)
        || Math.abs(nowSeconds - timestampSeconds) > FIVE_MINUTES_SECONDS) {
        throw new Error('Stale Groble webhook timestamp.');
    }

    const currentMatches = matchesSignature(
        input.signature,
        calculateSignature(input.secret, input.timestamp, input.rawBody)
    );
    const previousMatches = input.previousSecret !== null && matchesSignature(
        input.previousSignature,
        calculateSignature(input.previousSecret, input.timestamp, input.rawBody)
    );

    const storeMatches = (input.storeSecrets ?? []).some(secret => matchesSignature(
        input.signature,
        calculateSignature(secret, input.timestamp as string, input.rawBody)
    ));

    if (!currentMatches && !previousMatches && !storeMatches) {
        throw new Error('Invalid Groble webhook signature.');
    }
}

export function parseGroblePaymentCompletedEvent(
    rawBody: string
): GroblePaymentCompletedEvent {
    const parsedJson: unknown = JSON.parse(rawBody);
    const event = paymentCompletedSchema.parse(parsedJson);
    const payment = event.data.object;

    return Object.freeze({
        eventId: event.id,
        occurredAt: event.occurredAt,
        paymentId: payment.merchantUid,
        buyerEmail: payment.buyer.email.trim().toLowerCase(),
        buyerPhoneNumber: payment.buyer.phoneNumber ?? null,
        sellerReference: payment.sellerReference ?? null,
        productId: payment.content.id,
        amountKrw: payment.pricing.finalAmount,
        paidAt: payment.payment.purchasedAt,
    });
}

export function parseGroblePaymentCancelRequestedEvent(
    rawBody: string
): GroblePaymentCancelRequestedEvent {
    const parsedJson: unknown = JSON.parse(rawBody);
    const event = paymentCancelRequestedSchema.parse(parsedJson);
    const cancellation = event.data.object;

    return Object.freeze({
        eventId: event.id,
        occurredAt: event.occurredAt,
        paymentId: cancellation.merchantUid,
        productId: cancellation.content.id,
        amountKrw: cancellation.pricing.finalAmount,
        requestedAt: cancellation.cancelRequest.requestedAt,
    });
}

export function parseGroblePaymentRefundedEvent(
    rawBody: string
): GroblePaymentRefundedEvent {
    const parsedJson: unknown = JSON.parse(rawBody);
    const event = paymentRefundedSchema.parse(parsedJson);
    const payment = event.data.object;

    return Object.freeze({
        eventId: event.id,
        occurredAt: event.occurredAt,
        paymentId: payment.merchantUid,
        productId: payment.content.id,
        amountKrw: payment.pricing.finalAmount,
        refundAmountKrw: payment.refund.amount,
        partialRefund: payment.refund.partialRefund,
        refundedAt: payment.refund.refundedAt,
    });
}

export function parseGrobleEventEnvelope(rawBody: string): GrobleEventEnvelope {
    const parsedJson: unknown = JSON.parse(rawBody);
    const event = eventEnvelopeSchema.parse(parsedJson);
    return Object.freeze({ eventId: event.id, type: event.type });
}

// ---------------------------------------------------------------------------
// Recurring (subscription) events. Field paths follow Groble's webhook event guide; unknown keys are ignored.
// ---------------------------------------------------------------------------
const GROBLE_SUBSCRIPTION_EVENT_TYPES = [
    'subscription_payment.completed', 'subscription_payment.failed', 'subscription_payment.refunded',
    'subscription.cancel_requested', 'subscription.terminated',
] as const;
export type GrobleSubscriptionEventType = typeof GROBLE_SUBSCRIPTION_EVENT_TYPES[number];

export function isGrobleSubscriptionEventType(type: string): type is GrobleSubscriptionEventType {
    return (GROBLE_SUBSCRIPTION_EVENT_TYPES as readonly string[]).includes(type);
}

// Event keys are built from these, so they stay well inside the stored 256 characters.
const subscriptionIdentifier = z.string().trim().min(1).max(128);
const subscriptionContent = z.object({ id: subscriptionIdentifier, paymentType: z.literal('SUBSCRIPTION') });
const subscriptionPricing = z.object({ currency: z.literal('KRW'), finalAmount: z.number().int().min(0).max(1_000_000_000) });
const sellerReference = z.string().regex(GROBLE_VENDOR_SELLER_REFERENCE_PATTERN).optional();
const envelope = <T extends string>(type: T) => ({
    id: eventIdentifier, type: z.literal(type), version: z.string().trim().min(1).max(64), occurredAt: isoTimestamp,
});

const subscriptionPaymentCompletedSchema = z.object({
    ...envelope('subscription_payment.completed'),
    data: z.object({
        object: z.object({
            merchantUid: subscriptionIdentifier,
            sellerReference,
            buyer: z.object({ phoneNumber: z.string().trim().min(1).max(64).optional() }).optional(),
            content: subscriptionContent,
            pricing: subscriptionPricing,
            payment: z.object({ purchasedAt: isoTimestamp }).optional(),
            subscription: z.object({
                billingReason: z.enum(['INITIAL', 'RENEWAL']),
                currentRound: z.number().int().min(1).max(10_000),
                // A date (YYYY-MM-DD); a date with a time is read by its date part.
                nextBillingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:$|T)/).optional(),
                billingCycleMonths: z.number().int().min(1).max(12).optional(),
            }),
        }),
    }),
});

const subscriptionPaymentFailedSchema = z.object({
    ...envelope('subscription_payment.failed'),
    data: z.object({
        object: z.object({
            merchantUid: subscriptionIdentifier,
            sellerReference,
            content: subscriptionContent,
            pricing: subscriptionPricing,
            failure: z.object({ attemptNumber: z.number().int().min(1).max(1_000), isFinal: z.boolean() }),
        }),
    }),
});

const subscriptionPaymentRefundedSchema = z.object({
    ...envelope('subscription_payment.refunded'),
    data: z.object({
        object: z.object({
            merchantUid: subscriptionIdentifier,
            content: subscriptionContent,
            refund: z.object({
                amount: z.number().int().min(0).max(1_000_000_000),
                partialRefund: z.boolean(),
                refundedAt: isoTimestamp,
            }),
        }),
    }),
});

const subscriptionLifecycleSchema = z.object({
    id: eventIdentifier,
    type: z.enum(['subscription.cancel_requested', 'subscription.terminated']),
    version: z.string().trim().min(1).max(64),
    occurredAt: isoTimestamp,
    data: z.object({
        object: z.object({
            merchantUid: subscriptionIdentifier,
            sellerReference,
            content: subscriptionContent,
            pricing: subscriptionPricing.optional(),
            cancelRequest: z.object({ requestedAt: isoTimestamp.optional() }).optional(),
            termination: z.object({ terminatedAt: isoTimestamp.optional() }).optional(),
        }),
    }),
});

export interface GrobleSubscriptionPaymentCompletedEvent {
    eventId: string;
    occurredAt: string;
    /** This round's payment; a new one every round. */
    paymentId: string;
    /** The same on every round of one subscription. */
    sellerReference: string | null;
    buyerPhoneNumber: string | null;
    productId: string;
    amountKrw: number;
    paidAt: string;
    billingReason: 'INITIAL' | 'RENEWAL';
    round: number;
    nextBillingDate: string | null;
    cycleMonths: number | null;
}

export interface GrobleSubscriptionPaymentFailedEvent {
    eventId: string;
    occurredAt: string;
    /** The failed attempt; it never paid, so it identifies nothing but this attempt. */
    attemptId: string;
    sellerReference: string | null;
    productId: string;
    amountKrw: number;
    attemptNumber: number;
    isFinal: boolean;
}

export interface GrobleSubscriptionPaymentRefundedEvent {
    eventId: string;
    occurredAt: string;
    /** The refunded round's payment ID, as sent with its completed event. */
    paymentId: string;
    productId: string;
    refundAmountKrw: number;
    partialRefund: boolean;
    refundedAt: string;
}

export interface GrobleSubscriptionLifecycleEvent {
    eventId: string;
    type: 'subscription.cancel_requested' | 'subscription.terminated';
    occurredAt: string;
    /** The most recently paid round. */
    paymentId: string;
    sellerReference: string | null;
    productId: string;
    amountKrw: number | null;
    /** When the cancellation was requested, or when the subscription actually ended. */
    at: string;
}

export function parseGrobleSubscriptionPaymentCompletedEvent(rawBody: string): GrobleSubscriptionPaymentCompletedEvent {
    const event = subscriptionPaymentCompletedSchema.parse(JSON.parse(rawBody));
    const payment = event.data.object;
    return Object.freeze({
        eventId: event.id,
        occurredAt: event.occurredAt,
        paymentId: payment.merchantUid,
        sellerReference: payment.sellerReference ?? null,
        buyerPhoneNumber: payment.buyer?.phoneNumber ?? null,
        productId: payment.content.id,
        amountKrw: payment.pricing.finalAmount,
        paidAt: payment.payment?.purchasedAt ?? event.occurredAt,
        billingReason: payment.subscription.billingReason,
        round: payment.subscription.currentRound,
        nextBillingDate: payment.subscription.nextBillingDate?.slice(0, 10) ?? null,
        cycleMonths: payment.subscription.billingCycleMonths ?? null,
    });
}

export function parseGrobleSubscriptionPaymentFailedEvent(rawBody: string): GrobleSubscriptionPaymentFailedEvent {
    const event = subscriptionPaymentFailedSchema.parse(JSON.parse(rawBody));
    const attempt = event.data.object;
    return Object.freeze({
        eventId: event.id,
        occurredAt: event.occurredAt,
        attemptId: attempt.merchantUid,
        sellerReference: attempt.sellerReference ?? null,
        productId: attempt.content.id,
        amountKrw: attempt.pricing.finalAmount,
        attemptNumber: attempt.failure.attemptNumber,
        isFinal: attempt.failure.isFinal,
    });
}

export function parseGrobleSubscriptionPaymentRefundedEvent(rawBody: string): GrobleSubscriptionPaymentRefundedEvent {
    const event = subscriptionPaymentRefundedSchema.parse(JSON.parse(rawBody));
    const payment = event.data.object;
    return Object.freeze({
        eventId: event.id,
        occurredAt: event.occurredAt,
        paymentId: payment.merchantUid,
        productId: payment.content.id,
        refundAmountKrw: payment.refund.amount,
        partialRefund: payment.refund.partialRefund,
        refundedAt: payment.refund.refundedAt,
    });
}

export function parseGrobleSubscriptionLifecycleEvent(rawBody: string): GrobleSubscriptionLifecycleEvent {
    const event = subscriptionLifecycleSchema.parse(JSON.parse(rawBody));
    const subscription = event.data.object;
    // The event time stands in when the request or end time itself is missing.
    const at = (event.type === 'subscription.cancel_requested'
        ? subscription.cancelRequest?.requestedAt : subscription.termination?.terminatedAt) ?? event.occurredAt;
    return Object.freeze({
        eventId: event.id,
        type: event.type,
        occurredAt: event.occurredAt,
        paymentId: subscription.merchantUid,
        sellerReference: subscription.sellerReference ?? null,
        productId: subscription.content.id,
        amountKrw: subscription.pricing?.finalAmount ?? null,
        at,
    });
}
