import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    after: vi.fn(),
    admitFulfillment: vi.fn(),
    advanceAdmittedFulfillment: vi.fn(),
    bindCredentialSlot: vi.fn(),
    deliverPayment: vi.fn(),
    deliverPaymentAnalytics: vi.fn(),
    notifyPaymentIssue: vi.fn(),
    rpc: vi.fn(),
    orderDisclosure: vi.fn(),
    emit: vi.fn(),
    observeRoute: vi.fn((
        _request: Request,
        _route: string,
        operation: (context: Record<string, unknown>) => Promise<Response>,
    ) => operation({
        request_id: '423e4567-e89b-42d3-a456-426614174003',
        trace_id: null,
        route: '/api/webhooks/groble',
        method: 'POST',
    })),
}));

vi.mock('next/server', async importOriginal => {
    const actual = await importOriginal<typeof import('next/server')>();
    return { ...actual, after: mocks.after };
});
vi.mock('@/lib/supabase/admin', () => ({
    supabaseAdmin: {
        rpc: mocks.rpc,
        // Cherry asks whether an unknown product is one of its own; here none is.
        from: () => ({
            select: () => ({
                eq: () => ({
                    limit: async () => ({ data: [], error: null }),
                    single: mocks.orderDisclosure,
                    maybeSingle: mocks.orderDisclosure,
                }),
            }),
        }),
    },
}));
vi.mock('@/lib/services/earlybird/payment-analytics', () => ({
    deliverEarlybirdPaymentAnalytics: mocks.deliverPaymentAnalytics,
}));
vi.mock('@/lib/services/earlybird/payment-discord', () => ({
    deliverEarlybirdPaymentDiscordNotifications: mocks.deliverPayment,
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/services/earlybird/payment-issue-discord', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/services/earlybird/payment-issue-discord')>(),
    notifyEarlybirdPaymentIssue: mocks.notifyPaymentIssue,
}));
vi.mock('@/lib/services/earlybird/fulfillment-store', () => ({
    earlybirdFulfillmentStore: { admit: mocks.admitFulfillment },
    supabaseEarlybirdFulfillmentOperator: {
        bindCredentialSlot: mocks.bindCredentialSlot,
    },
    advanceAdmittedEarlybirdFulfillment: mocks.advanceAdmittedFulfillment,
}));
vi.mock('@/lib/observability/request', () => ({ observeRoute: mocks.observeRoute }));
vi.mock('@/lib/observability/server', () => ({
    operationalLogger: { emit: mocks.emit },
}));

import { POST } from '@/app/api/webhooks/groble/route';
import { openResultEmailRecipient, readResultEmailKey } from '@/lib/services/earlybird/result-email-recipient';

const SECRET = 'webhook-secret';
const SELLER_REFERENCE = 'ord.0123456789abcdef0123456789abcdef';
const ORDER_ID = '123e4567-e89b-42d3-a456-426614174000';
const ADMITTED_IDENTITY = {
    orderId: ORDER_ID,
    status: 'admission_pending',
    preflightId: '623e4567-e89b-42d3-a456-426614174002',
    userId: '723e4567-e89b-42d3-a456-426614174003',
    planId: 'basic',
    requestId: null,
} as const;

function payload(overrides: Record<string, unknown> = {}) {
    return {
        id: 'evt_test_a1b2c3d4e5f60718293a4b5c',
        type: 'payment.completed',
        version: '2026-04-21',
        occurredAt: '2026-07-17T21:00:00+09:00',
        data: {
            object: {
                merchantUid: 'merchant_0001',
                buyer: {
                    type: 'MEMBER',
                    displayName: '민감한 이름',
                    email: 'buyer@example.com',
                    phoneNumber: '01000000000',
                },
                content: {
                    id: 'basic_product-01',
                    title: 'Basic 얼리버드',
                    type: 'SERVICE',
                    paymentType: 'ONE_TIME',
                    inputMode: 'PAYMENT_WINDOW',
                },
                pricing: {
                    currency: 'KRW',
                    originalAmount: 39_900,
                    optionDiscountAmount: 25_000,
                    finalAmount: 14_900,
                    couponDiscountAmount: 0,
                },
                paymentMethod: {
                    type: 'CARD',
                    maskedCardNumber: '1234-****-****-5678',
                },
                payment: { purchasedAt: '2026-07-17T21:00:00+09:00' },
                ...overrides,
            },
        },
    };
}

function refundedPayload(overrides: Record<string, unknown> = {}) {
    const completed = payload();
    return {
        ...completed,
        id: 'evt_refund_a1b2c3d4e5f60718293a4b5c',
        type: 'payment.refunded',
        data: {
            object: {
                ...completed.data.object,
                refund: {
                    amount: 14_900,
                    currency: 'KRW',
                    partialRefund: false,
                    cancelledBy: 'BUYER',
                    refundedAt: '2026-07-18T09:00:00+09:00',
                },
                ...overrides,
            },
        },
    };
}

function request(body: string, options: {
    contentType?: string;
    secret?: string;
    timestamp?: string;
    signature?: string;
    idempotencyKey?: string;
} = {}): Request {
    const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1_000));
    const signature = options.signature ?? createHmac('sha256', options.secret ?? SECRET)
        .update(`${timestamp}.${body}`)
        .digest('hex');
    return new Request('https://example.com/api/webhooks/groble', {
        method: 'POST',
        headers: {
            'content-type': options.contentType ?? 'application/json',
            'x-groble-signature': signature,
            'x-groble-timestamp': timestamp,
            'x-groble-idempotency-key': options.idempotencyKey ?? 'delivery_0001',
        },
        body,
    });
}

describe('signed Groble webhook route', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.after.mockImplementation(() => undefined);
        mocks.admitFulfillment.mockResolvedValue(ADMITTED_IDENTITY);
        mocks.bindCredentialSlot.mockResolvedValue(undefined);
        mocks.orderDisclosure.mockResolvedValue({
            data: { disclosure_version: 'earlybird-auto-start-v2' },
            error: null,
        });
        mocks.advanceAdmittedFulfillment.mockResolvedValue({
            orderId: ORDER_ID,
            status: 'analysis_in_progress',
            requestId: '523e4567-e89b-42d3-a456-426614174001',
            nextAction: 'monitor_analysis',
        });
        mocks.deliverPayment.mockResolvedValue(0);
        mocks.deliverPaymentAnalytics.mockResolvedValue(1);
        mocks.notifyPaymentIssue.mockResolvedValue(true);
        process.env.GROBLE_BASIC_PRODUCT_ID = 'basic_product-01';
        process.env.GROBLE_STANDARD_PRODUCT_ID = 'standard_product-01';
        process.env.GROBLE_BASIC_PAYMENT_ADDRESS = 'basic-checkout-a1';
        process.env.GROBLE_STANDARD_PAYMENT_ADDRESS = 'standard-checkout-b2';
        process.env.GROBLE_WEBHOOK_SECRET = SECRET;
        delete process.env.GROBLE_WEBHOOK_PREVIOUS_SECRET;
        process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED = 'true';
        process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE =
            '2026-07-01T00:00:00+00:00';
        mocks.rpc.mockResolvedValue({
            data: [{
                disposition: 'accepted',
                order_id: '123e4567-e89b-42d3-a456-426614174000',
                status: 'paid',
                plan_sequence: 1,
            }],
            error: null,
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        delete process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED;
        delete process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE;
        delete process.env.COMMERCE_CANONICAL_DUAL_WRITE;
        delete process.env.COMMERCE_CANONICAL_PAYMENT_WRITE;
    });

    it('finalizes a signed Plus manual order without starting analysis even if the automatic gate is enabled', async () => {
        vi.stubEnv('GROBLE_PLUS_PRODUCT_ID', 'plus_product-01');
        vi.stubEnv('GROBLE_PLUS_PAYMENT_ADDRESS', 'plus-checkout-c3');
        mocks.orderDisclosure.mockResolvedValue({
            data: { disclosure_version: 'earlybird-manual-email-v3' },
            error: null,
        });
        const original = payload().data.object;
        try {
            const response = await POST(request(JSON.stringify(payload({
                sellerReference: SELLER_REFERENCE,
                content: { ...original.content, id: 'plus_product-01' },
                pricing: { ...original.pricing, finalAmount: 10_900 },
            }))));

            expect(response.status).toBe(200);
            expect(mocks.rpc).toHaveBeenCalledWith(
                'finalize_earlybird_groble_payment_by_reference',
                expect.objectContaining({ p_product_id: 'plus_product-01', p_amount_krw: 10_900 }),
            );
            expect(mocks.bindCredentialSlot).not.toHaveBeenCalled();
            expect(mocks.admitFulfillment).not.toHaveBeenCalled();
            const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
            await drain();
            expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('resolves the Pro product id to plan pro and finalizes it without starting analysis', async () => {
        vi.stubEnv('GROBLE_PRO_PRODUCT_ID', 'pro_product-01');
        vi.stubEnv('GROBLE_PRO_PAYMENT_ADDRESS', 'pro-checkout-d4');
        mocks.orderDisclosure.mockResolvedValue({
            data: { disclosure_version: 'earlybird-manual-email-v3' },
            error: null,
        });
        const original = payload().data.object;
        const response = await POST(request(JSON.stringify(payload({
            sellerReference: SELLER_REFERENCE,
            content: { ...original.content, id: 'pro_product-01' },
            pricing: { ...original.pricing, finalAmount: 14_900 },
        }))));

        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith(
            'finalize_earlybird_groble_payment_by_reference',
            expect.objectContaining({ p_product_id: 'pro_product-01', p_amount_krw: 14_900 }),
        );
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
            event: 'groble.webhook_finalized',
            fields: expect.objectContaining({ plan_id: 'pro', amount_krw: 14_900 }),
        }));
    });

    it('keeps an accepted payment disabled when webhook auto-admission is unset', async () => {
        delete process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED;
        delete process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE;

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            received: true,
            disposition: 'accepted',
        });
        expect(mocks.bindCredentialSlot).not.toHaveBeenCalled();
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        expect(mocks.after).toHaveBeenCalledTimes(1);
        const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
        await drain();
        expect(mocks.deliverPaymentAnalytics).toHaveBeenCalledWith({ orderId: ORDER_ID, limit: 1 });
        expect(mocks.deliverPayment).toHaveBeenCalledWith({ limit: 10 });
        expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();
    });

    it('keeps a pre-cutoff accepted payment finalized without auto-admission', async () => {
        process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE =
            '2026-07-18T00:00:00+00:00';

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            received: true,
            disposition: 'accepted',
        });
        expect(mocks.bindCredentialSlot).not.toHaveBeenCalled();
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        expect(mocks.after).toHaveBeenCalledTimes(1);
        const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
        await drain();
        expect(mocks.deliverPayment).toHaveBeenCalledWith({ limit: 10 });
        expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();
    });

    it.each([
        ['invalid flag', 'yes', '2026-07-01T00:00:00+00:00'],
        ['blank flag', '', '2026-07-01T00:00:00+00:00'],
        ['missing cutoff', 'true', undefined],
        ['date-only cutoff', 'true', '2026-07-01'],
        ['no-offset cutoff', 'true', '2026-07-01T00:00:00'],
        ['blank cutoff', 'true', ''],
        ['malformed cutoff', 'true', 'not-a-timestamp'],
    ] as const)('rejects payment.completed for %s webhook auto-admission configuration', async (
        _label,
        enabled,
        notBefore,
    ) => {
        process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED = enabled;
        if (notBefore === undefined) {
            delete process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE;
        } else {
            process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE = notBefore;
        }

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toEqual({
            received: false,
            code: 'WEBHOOK_CONFIGURATION_UNAVAILABLE',
        });
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(mocks.bindCredentialSlot).not.toHaveBeenCalled();
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        expect(mocks.after).not.toHaveBeenCalled();
    });

    it('ignores an invalid cutoff while webhook auto-admission is explicitly disabled', async () => {
        process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED = 'false';
        process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE = 'not-a-timestamp';

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledTimes(1);
        expect(mocks.bindCredentialSlot).not.toHaveBeenCalled();
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        expect(mocks.after).toHaveBeenCalledTimes(1);
    });

    it.each(['duplicate_event', 'duplicate_payment'] as const)(
        'does not auto-admit a pre-cutoff %s replay',
        async disposition => {
            process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE =
                '2026-07-18T00:00:00+00:00';
            mocks.rpc.mockResolvedValueOnce({
                data: [{
                    disposition,
                    order_id: ORDER_ID,
                    status: 'paid',
                    plan_sequence: 1,
                }],
                error: null,
            });

            const response = await POST(request(JSON.stringify(payload())));

            expect(response.status).toBe(200);
            expect(mocks.bindCredentialSlot).not.toHaveBeenCalled();
            expect(mocks.admitFulfillment).not.toHaveBeenCalled();
            expect(mocks.after).not.toHaveBeenCalled();
        },
    );

    it.each([
        '2026-07-17T21:00:00+09:00',
        '2026-07-17T12:00:00Z',
    ])('treats paidAt at the cutoff instant as eligible (%s)', async notBefore => {
        process.env.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE = notBefore;

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(200);
        expect(mocks.bindCredentialSlot).toHaveBeenCalledWith(ORDER_ID, 'secondary');
        expect(mocks.admitFulfillment).toHaveBeenCalledWith(ORDER_ID);
        expect(mocks.after).toHaveBeenCalledTimes(1);
    });

    it('runs finalization, secondary-slot binding, admission, and after in order', async () => {
        const sequence: string[] = [];
        mocks.rpc.mockImplementationOnce(async () => {
            sequence.push('finalize');
            return {
                data: [{
                    disposition: 'accepted',
                    order_id: ORDER_ID,
                    status: 'paid',
                    plan_sequence: 1,
                }],
                error: null,
            };
        });
        mocks.bindCredentialSlot.mockImplementationOnce(async () => {
            sequence.push('bind');
        });
        mocks.admitFulfillment.mockImplementationOnce(async () => {
            sequence.push('admit');
            return ADMITTED_IDENTITY;
        });
        mocks.after.mockImplementationOnce(() => {
            sequence.push('after');
        });

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(200);
        expect(sequence).toEqual(['finalize', 'bind', 'admit', 'after']);
        expect(mocks.bindCredentialSlot).toHaveBeenCalledWith(ORDER_ID, 'secondary');
    });

    it('mirrors signed payment evidence only when the dual-write flag is explicit', async () => {
        process.env.COMMERCE_CANONICAL_PAYMENT_WRITE = 'true';
        mocks.rpc.mockImplementation(async (name: string) => {
            if (name === 'finalize_automatic_paid_analysis_v1') {
                return {
                    data: [{
                        disposition: 'accepted',
                        order_id: ORDER_ID,
                        status: 'paid',
                        plan_sequence: 1,
                    }],
                    error: null,
                };
            }
            if (name === 'record_payment_event_v1') {
                return { data: { status: 'recorded', duplicate: false }, error: null };
            }
            throw new Error(`unexpected RPC ${name}`);
        });

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith(
            'record_payment_event_v1',
            expect.objectContaining({
                p_event_id: 'evt_test_a1b2c3d4e5f60718293a4b5c',
                p_event_type: 'payment.completed',
                p_payment_id: 'merchant_0001',
                p_order_id: ORDER_ID,
                p_provider: 'groble',
                p_disposition: 'accepted',
                p_occurred_at: '2026-07-17T21:00:00+09:00',
                p_payload_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
                p_payload: expect.objectContaining({
                    payment_id: 'merchant_0001',
                    order_id: ORDER_ID,
                    disposition: 'accepted',
                }),
            }),
        );
        const canonicalCall = mocks.rpc.mock.calls.find(call => call[0] === 'record_payment_event_v1');
        expect(JSON.stringify(canonicalCall)).not.toContain('buyer@example.com');
    });

    it('returns a persistence failure and does not admit when credential binding fails', async () => {
        mocks.bindCredentialSlot.mockRejectedValueOnce(new Error('bind failed'));

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
            received: false,
            code: 'PERSISTENCE_FAILED',
        });
        expect(mocks.bindCredentialSlot).toHaveBeenCalledWith(ORDER_ID, 'secondary');
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        expect(mocks.after).not.toHaveBeenCalled();
    });

    it.each(['analysis_in_progress', 'completed'] as const)(
        'skips credential binding but idempotently admits an already %s payment',
        async status => {
            mocks.rpc.mockResolvedValueOnce({
                data: [{
                    disposition: 'accepted',
                    order_id: ORDER_ID,
                    status,
                    plan_sequence: 1,
                }],
                error: null,
            });
            mocks.admitFulfillment.mockResolvedValueOnce({
                ...ADMITTED_IDENTITY,
                status,
            });

            const response = await POST(request(JSON.stringify(payload())));

            expect(response.status).toBe(200);
            expect(mocks.bindCredentialSlot).not.toHaveBeenCalled();
            expect(mocks.admitFulfillment).toHaveBeenCalledWith(ORDER_ID);
            expect(mocks.after).toHaveBeenCalledTimes(1);
            const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
            await drain();
            expect(mocks.advanceAdmittedFulfillment).toHaveBeenCalledWith(
                expect.objectContaining({ orderId: ORDER_ID, status })
            );
        },
    );

    it('admits an accepted payment before 200 and advances exactly once after the response', async () => {
        const sequence: string[] = [];
        mocks.admitFulfillment.mockImplementationOnce(async (orderId: string) => {
            sequence.push(`admit:${orderId}`);
            await Promise.resolve();
            sequence.push('admitted');
            return ADMITTED_IDENTITY;
        });

        const acceptedResponse = await POST(request(JSON.stringify(payload())));
        sequence.push('response');

        expect(acceptedResponse.status).toBe(200);
        expect(sequence).toEqual([
            `admit:${ORDER_ID}`,
            'admitted',
            'response',
        ]);
        expect(mocks.admitFulfillment).toHaveBeenCalledTimes(1);
        expect(mocks.admitFulfillment).toHaveBeenCalledWith(ORDER_ID);
        expect(mocks.after).toHaveBeenCalledTimes(1);
        expect(mocks.after).toHaveBeenCalledWith(expect.any(Function));
        expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();
        expect(mocks.deliverPayment).not.toHaveBeenCalled();

        const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
        await drain();
        expect(mocks.deliverPayment).toHaveBeenCalledWith({ limit: 10 });
        expect(mocks.advanceAdmittedFulfillment).toHaveBeenCalledTimes(1);
        expect(mocks.advanceAdmittedFulfillment).toHaveBeenCalledWith(
            ADMITTED_IDENTITY
        );

        mocks.after.mockClear();
        mocks.admitFulfillment.mockClear();
        mocks.advanceAdmittedFulfillment.mockClear();
        mocks.deliverPayment.mockClear();
        mocks.rpc.mockResolvedValue({
            data: [{
                disposition: 'duplicate_event',
                order_id: ORDER_ID,
                status: 'paid',
                plan_sequence: 1,
            }],
            error: null,
        });

        const duplicateResponse = await POST(request(JSON.stringify(payload())));

        expect(duplicateResponse.status).toBe(200);
        expect(mocks.admitFulfillment).toHaveBeenCalledWith(ORDER_ID);
        expect(mocks.after).toHaveBeenCalledTimes(1);
        const [duplicateDrain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
        await duplicateDrain();
        expect(mocks.advanceAdmittedFulfillment).toHaveBeenCalledWith(
            ADMITTED_IDENTITY
        );
        expect(mocks.deliverPayment).not.toHaveBeenCalled();
    });

    it('returns a bounded 500 when synchronous fulfillment admission rejects', async () => {
        mocks.admitFulfillment.mockRejectedValueOnce(new Error('admission failed'));

        const acceptedResponse = await POST(request(JSON.stringify(payload())));

        expect(acceptedResponse.status).toBe(500);
        await expect(acceptedResponse.json()).resolves.toEqual({
            received: false,
            code: 'PERSISTENCE_FAILED',
        });
        expect(mocks.admitFulfillment).toHaveBeenCalledWith(ORDER_ID);
        expect(mocks.after).not.toHaveBeenCalled();
        expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();
        expect(mocks.deliverPayment).not.toHaveBeenCalled();
    });

    it.each(['duplicate_event', 'duplicate_payment'] as const)(
        'retries fulfillment admission for a payment.completed %s disposition',
        async disposition => {
            mocks.rpc.mockResolvedValueOnce({
                data: [{
                    disposition,
                    order_id: ORDER_ID,
                    status: 'paid',
                    plan_sequence: 1,
                }],
                error: null,
            });

            const response = await POST(request(JSON.stringify(payload())));

            expect(response.status).toBe(200);
            expect(mocks.admitFulfillment).toHaveBeenCalledTimes(1);
            expect(mocks.admitFulfillment).toHaveBeenCalledWith(ORDER_ID);
            expect(mocks.after).toHaveBeenCalledTimes(1);
            expect(mocks.deliverPayment).not.toHaveBeenCalled();

            const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
            await drain();
            expect(mocks.advanceAdmittedFulfillment).toHaveBeenCalledTimes(1);
            expect(mocks.advanceAdmittedFulfillment).toHaveBeenCalledWith(
                ADMITTED_IDENTITY
            );
        }
    );

    it('swallows an after-response advance rejection while keeping 200 and Discord delivery', async () => {
        mocks.advanceAdmittedFulfillment.mockRejectedValueOnce(new Error('advance failed'));

        const acceptedResponse = await POST(request(JSON.stringify(payload())));

        expect(acceptedResponse.status).toBe(200);
        expect(mocks.admitFulfillment).toHaveBeenCalledWith(ORDER_ID);
        const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
        await expect(drain()).resolves.toBeUndefined();
        expect(mocks.advanceAdmittedFulfillment).toHaveBeenCalledWith(
            ADMITTED_IDENTITY
        );
        expect(mocks.deliverPayment).toHaveBeenCalledWith({ limit: 10 });
    });

    it('does not admit or advance non-accepted or accepted payments without an order', async () => {
        mocks.rpc.mockResolvedValueOnce({
            data: [{
                disposition: 'unmatched',
                order_id: ORDER_ID,
                status: null,
                plan_sequence: null,
            }],
            error: null,
        });

        const unmatchedResponse = await POST(request(JSON.stringify(payload())));
        expect(unmatchedResponse.status).toBe(200);
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        // The only after-response work is the operator issue alert.
        expect(mocks.after).toHaveBeenCalledTimes(1);
        const [issueAlert] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
        await issueAlert();
        expect(mocks.notifyPaymentIssue).toHaveBeenCalledTimes(1);
        expect(mocks.deliverPayment).not.toHaveBeenCalled();
        expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();
        mocks.after.mockClear();

        mocks.rpc.mockResolvedValueOnce({
            data: [{
                disposition: 'accepted',
                order_id: null,
                status: 'paid',
                plan_sequence: 1,
            }],
            error: null,
        });

        const missingOrderResponse = await POST(request(JSON.stringify(payload()), {
            idempotencyKey: 'delivery_0002',
        }));
        expect(missingOrderResponse.status).toBe(200);
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        expect(mocks.after).toHaveBeenCalledTimes(1);
        const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
        await drain();
        expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();
        expect(mocks.deliverPayment).toHaveBeenCalledWith({ limit: 10 });
    });

    it('fences accepted cancellation and refund finalizations from fulfillment', async () => {
        const completed = payload();
        const cancelBody = JSON.stringify({
            ...completed,
            type: 'payment.cancel_requested',
            data: {
                object: {
                    ...completed.data.object,
                    cancelRequest: {
                        requestedBy: 'BUYER',
                        requestedAt: '2026-07-18T09:00:00+09:00',
                    },
                },
            },
        });
        mocks.rpc.mockResolvedValueOnce({
            data: [{
                disposition: 'accepted',
                order_id: ORDER_ID,
                status: 'paid',
                plan_sequence: 1,
            }],
            error: null,
        });

        const cancelResponse = await POST(request(cancelBody));
        expect(cancelResponse.status).toBe(200);
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        for (const [drain] of mocks.after.mock.calls as [() => Promise<unknown>][]) {
            await drain();
        }
        expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();

        vi.clearAllMocks();
        mocks.after.mockImplementation(() => undefined);
        mocks.admitFulfillment.mockResolvedValue(ADMITTED_IDENTITY);
        mocks.advanceAdmittedFulfillment.mockResolvedValue({
            orderId: ORDER_ID,
            status: 'analysis_in_progress',
            requestId: '523e4567-e89b-42d3-a456-426614174001',
            nextAction: 'monitor_analysis',
        });
        mocks.deliverPayment.mockResolvedValue(0);
        mocks.deliverPaymentAnalytics.mockResolvedValue(1);
        mocks.rpc.mockResolvedValueOnce({
            data: [{
                disposition: 'accepted',
                order_id: ORDER_ID,
                status: 'paid',
                plan_sequence: 1,
            }],
            error: null,
        });

        const refundResponse = await POST(request(JSON.stringify(refundedPayload()), {
            idempotencyKey: 'delivery_0002',
        }));
        expect(refundResponse.status).toBe(200);
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        for (const [drain] of mocks.after.mock.calls as [() => Promise<unknown>][]) {
            await drain();
        }
        expect(mocks.advanceAdmittedFulfillment).not.toHaveBeenCalled();
    });

    it('still advances when Discord delivery rejects', async () => {
        mocks.deliverPayment.mockRejectedValueOnce(new Error('Discord unavailable'));

        const acceptedResponse = await POST(request(JSON.stringify(payload())));

        expect(acceptedResponse.status).toBe(200);
        expect(mocks.admitFulfillment).toHaveBeenCalledWith(ORDER_ID);
        const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
        await expect(drain()).resolves.toBeUndefined();
        expect(mocks.deliverPayment).toHaveBeenCalledWith({ limit: 10 });
        expect(mocks.advanceAdmittedFulfillment).toHaveBeenCalledWith(
            ADMITTED_IDENTITY
        );
    });

    it('rejects non-JSON, invalid signatures, stale timestamps, and malformed payloads', async () => {
        expect((await POST(request('{}', { contentType: 'text/plain' }))).status).toBe(415);
        expect((await POST(request('{}', { signature: '0'.repeat(64) }))).status).toBe(401);
        expect((await POST(request('{}', {
            timestamp: String(Math.floor(Date.now() / 1_000) - 301),
        }))).status).toBe(401);
        expect((await POST(request('{'))).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();
        const rejected = mocks.emit.mock.calls
            .map(([entry]) => entry as {
                event?: string;
                fields?: { error_code?: string };
            })
            .filter(entry => entry.event === 'groble.webhook_rejected');
        expect(rejected).toHaveLength(4);
        expect(rejected.map(entry => entry.fields?.error_code)).toEqual([
            'VALIDATION_ERROR',
            'UNAUTHORIZED',
            'UNAUTHORIZED',
            'VALIDATION_ERROR',
        ]);
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'groble.webhook_rejected',
            severity: 'warn',
            fields: {
                request_id: '423e4567-e89b-42d3-a456-426614174003',
                trace_id: null,
                route: '/api/webhooks/groble',
                method: 'POST',
                provider: 'groble',
                operation: 'webhook',
                disposition: 'rejected',
                error_code: 'UNAUTHORIZED',
            },
        });
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toContain('delivery_0001');
    });

    it('returns only invalid field paths for a signed Groble test delivery', async () => {
        const body = JSON.stringify(payload({
            buyer: {
                ...payload().data.object.buyer,
                email: 'private-buyer@example.com',
            },
            pricing: {
                ...payload().data.object.pricing,
                finalAmount: '14900',
            },
        }));

        const response = await POST(request(body));

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
            received: false,
            code: 'INVALID_PAYMENT_PAYLOAD',
            invalidFields: ['data.object.pricing.finalAmount'],
        });
        expect(await POST(request(JSON.stringify(payload({
            pricing: {
                ...payload().data.object.pricing,
                finalAmount: 'private-value',
            },
        })))).then(result => result.text())).not.toContain('private-value');
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it('does not expose schema diagnostics for a non-test payment event', async () => {
        const event = payload({
            pricing: {
                ...payload().data.object.pricing,
                finalAmount: 'private-value',
            },
        });
        event.id = 'evt_live_a1b2c3d4e5f60718293a4b5c';

        const response = await POST(request(JSON.stringify(event)));

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
            received: false,
            code: 'INVALID_PAYMENT_PAYLOAD',
        });
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'groble.webhook_rejected',
            severity: 'warn',
            fields: expect.objectContaining({
                provider: 'groble',
                operation: 'webhook',
                disposition: 'rejected',
                error_code: 'VALIDATION_ERROR',
            }),
        });
    });

    it('returns a retryable response when webhook server configuration is unavailable', async () => {
        delete process.env.GROBLE_WEBHOOK_SECRET;

        const response = await POST(request(JSON.stringify(payload())));

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toEqual({
            received: false,
            code: 'WEBHOOK_CONFIGURATION_UNAVAILABLE',
        });
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'groble.webhook_rejected',
            severity: 'error',
            fields: expect.objectContaining({
                provider: 'groble',
                operation: 'webhook',
                disposition: 'rejected',
                error_code: 'INTERNAL_ERROR',
            }),
        });
    });

    it('moves a paid order to refund review for an official cancellation request', async () => {
        const completed = payload();
        const body = JSON.stringify({
            ...completed,
            type: 'payment.cancel_requested',
            data: {
                object: {
                    ...completed.data.object,
                    cancelRequest: {
                        reason: { code: 'CHANGED_MIND', label: '마음이 바뀌었어요' },
                        requestedBy: 'BUYER',
                        requestedAt: '2026-07-18T09:00:00+09:00',
                    },
                },
            },
        });
        mocks.rpc.mockResolvedValue({
            data: [{
                disposition: 'cancel_requested',
                order_id: '123e4567-e89b-42d3-a456-426614174000',
                status: 'refund_pending',
                plan_sequence: 1,
            }],
            error: null,
        });
        const response = await POST(request(body));
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            received: true,
            disposition: 'cancel_requested',
        });
        expect(mocks.rpc).toHaveBeenCalledWith(
            'finalize_earlybird_groble_cancel_request',
            {
                p_event_id: 'evt_test_a1b2c3d4e5f60718293a4b5c',
                p_idempotency_key: 'delivery_0001',
                p_event_type: 'payment.cancel_requested',
                p_occurred_at: '2026-07-17T21:00:00+09:00',
                p_payment_id: 'merchant_0001',
                p_product_id: 'basic_product-01',
                p_amount_krw: 14_900,
                p_requested_at: '2026-07-18T09:00:00+09:00',
            }
        );
    });

    it('finalizes a signed full refund by the original merchant UID', async () => {
        mocks.rpc.mockResolvedValue({
            data: [{
                disposition: 'refunded',
                order_id: '123e4567-e89b-42d3-a456-426614174000',
                status: 'refunded',
                plan_sequence: 1,
            }],
            error: null,
        });

        const response = await POST(request(JSON.stringify(refundedPayload())));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            received: true,
            disposition: 'refunded',
        });
        expect(mocks.rpc).toHaveBeenCalledWith(
            'finalize_earlybird_groble_refund',
            {
                p_event_id: 'evt_refund_a1b2c3d4e5f60718293a4b5c',
                p_idempotency_key: 'delivery_0001',
                p_event_type: 'payment.refunded',
                p_occurred_at: '2026-07-17T21:00:00+09:00',
                p_payment_id: 'merchant_0001',
                p_product_id: 'basic_product-01',
                p_amount_krw: 14_900,
                p_refund_amount_krw: 14_900,
                p_partial_refund: false,
                p_refunded_at: '2026-07-18T09:00:00+09:00',
            }
        );
        expect(JSON.stringify({
            logs: mocks.emit.mock.calls,
        })).not.toMatch(/merchant_0001|basic_product-01|delivery_0001|evt_refund_/);
    });

    it('acknowledges a signed unsupported event without mutating payment state', async () => {
        const body = JSON.stringify({ ...payload(), type: 'payment.purchased' });
        const response = await POST(request(body));
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ received: true, disposition: 'ignored' });
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it('acknowledges the official subscription refund event as ignored', async () => {
        const body = JSON.stringify({
            ...refundedPayload({
                content: {
                    ...payload().data.object.content,
                    paymentType: 'SUBSCRIPTION',
                },
            }),
            type: 'subscription_payment.refunded',
        });

        const response = await POST(request(body));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            received: true,
            disposition: 'ignored',
        });
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it.each([
        ['Pro env unset', {}],
        ['Pro env set to other values', {
            GROBLE_PRO_PRODUCT_ID: 'pro_product-01',
            GROBLE_PRO_PAYMENT_ADDRESS: 'pro-checkout-d4',
        }],
    ])('treats a product id that matches no plan the same way (%s)', async (_label, proEnv) => {
        for (const [name, value] of Object.entries(proEnv)) vi.stubEnv(name, value);
        const unknownContent = { ...payload().data.object.content, id: 'unknown_product-99' };

        // A recurring event for an unknown product is ignored, as it is today.
        const refund = refundedPayload({
            content: { ...unknownContent, paymentType: 'SUBSCRIPTION' },
        });
        const ignored = await POST(request(JSON.stringify({ ...refund, type: 'subscription_payment.refunded' })));
        expect(ignored.status).toBe(200);
        await expect(ignored.json()).resolves.toEqual({ received: true, disposition: 'ignored' });
        expect(mocks.rpc).not.toHaveBeenCalled();

        // A one-time payment for an unknown product resolves to no plan: it reaches the finalizer
        // as the unknown product, is never treated as Pro and starts no fulfillment.
        mocks.rpc.mockResolvedValue({
            data: [{ disposition: 'unmatched', order_id: null, status: null, plan_sequence: null }],
            error: null,
        });
        const unmatched = await POST(request(JSON.stringify(payload({ content: unknownContent }))));
        expect(unmatched.status).toBe(200);
        await expect(unmatched.json()).resolves.toEqual({ received: true, disposition: 'unmatched' });
        expect(mocks.rpc).toHaveBeenCalledTimes(1);
        expect(mocks.rpc).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ p_product_id: 'unknown_product-99' }),
        );
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        expect(mocks.bindCredentialSlot).not.toHaveBeenCalled();
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toContain('"plan_id":"pro"');
    });

    it('hands a Cherry subscription round to Cherry billing instead of ignoring it', async () => {
        mocks.rpc.mockResolvedValueOnce({ data: { disposition: 'renewed' }, error: null });
        const completed = payload();
        const body = JSON.stringify({
            ...completed,
            type: 'subscription_payment.completed',
            data: {
                object: {
                    ...completed.data.object,
                    sellerReference: `chr_${'a'.repeat(32)}`,
                    content: { ...completed.data.object.content, id: 'cherry_subscription-01', paymentType: 'SUBSCRIPTION' },
                    subscription: { billingReason: 'RENEWAL', currentRound: 2, nextBillingDate: '2026-08-17', status: 'ACTIVE', billingCycleMonths: 1 },
                },
            },
        });

        const response = await POST(request(body));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ received: true, disposition: 'renewed' });
        expect(mocks.rpc).toHaveBeenCalledWith('cherry_record_subscription_payment', expect.objectContaining({
            p_billing_reason: 'RENEWAL', p_round: 2, p_next_billing_on: '2026-08-17',
        }));
    });

    it.each(['production', 'preview'])('captures the checkout email only on %s', async environment => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('VERCEL_ENV', environment);
        vi.stubEnv('PAID_RESULT_EMAIL_ENABLED', 'true');
        vi.stubEnv('PAID_RESULT_EMAIL_KEY', Buffer.alloc(32, 19).toString('base64url'));
        mocks.orderDisclosure.mockResolvedValue({
            data: { disclosure_version: 'earlybird-auto-email-v4', seller_reference_confirmed_at: '2026-07-17T12:00:00Z' },
            error: null,
        });
        const buyerEmail = 'checkout-address@example.test';
        const body = JSON.stringify(payload({
            sellerReference: SELLER_REFERENCE,
            buyer: { ...payload().data.object.buyer, email: buyerEmail },
        }));
        const response = await POST(request(body));
        const call = mocks.rpc.mock.calls.find(([name]) => name === 'finalize_paid_analysis_with_result_email_v1');
        if (environment === 'preview') {
            expect(response.status).toBe(503);
            expect(call).toBeUndefined();
            expect(mocks.rpc).not.toHaveBeenCalled();
            return;
        }
        expect(response.status).toBe(200);
        expect(call).toBeDefined();
        const sealed = call?.[1].p_sealed_recipient;
        const key = readResultEmailKey(process.env);
        expect(sealed).not.toContain(buyerEmail);
        expect(openResultEmailRecipient(sealed, SELLER_REFERENCE, key)).toBe(buyerEmail);
        expect(() => openResultEmailRecipient(sealed, `ord.${'b'.repeat(32)}`, key)).toThrow();
        expect(await response.text()).not.toContain(buyerEmail);
    });

    it.each([
        { label: 'the matching pilot', match: true, replayAmount: null, disclosureVersion: 'earlybird-auto-email-v4', admitted: true, http: 200 },
        { label: 'a different automatic order', match: false, replayAmount: null, disclosureVersion: 'earlybird-auto-email-v4', admitted: false, http: 503 },
        { label: 'the same signed payment after preflight recovery', match: false, replayAmount: 14900, disclosureVersion: 'earlybird-auto-email-v4', admitted: false, http: 200 },
        { label: 'a replay with a different amount', match: false, replayAmount: 10900, disclosureVersion: 'earlybird-auto-email-v4', admitted: false, http: 503 },
        { label: 'a legacy automatic order', match: true, replayAmount: null, disclosureVersion: 'earlybird-auto-start-v2', admitted: false, http: 200 },
    ])('isolates signed pilot admission from $label when shared admission is off', async ({ match, replayAmount, disclosureVersion, admitted, http }) => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('VERCEL_ENV', 'production');
        vi.stubEnv('NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT', 'false');
        vi.stubEnv('PAID_RESULT_EMAIL_ENABLED', 'true');
        vi.stubEnv('PAID_RESULT_EMAIL_KEY', Buffer.alloc(32, 19).toString('base64url'));
        vi.stubEnv('EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED', 'false');
        vi.stubEnv('EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE', '2026-07-17T12:00:00Z');
        vi.stubEnv('EARLYBIRD_AUTO_CHECKOUT_PILOT_SHA256', createHash('sha256')
            .update(`${ADMITTED_IDENTITY.userId}:${ADMITTED_IDENTITY.preflightId}`).digest('hex'));
        try {
            const event = payload({ sellerReference: SELLER_REFERENCE });
            mocks.orderDisclosure.mockResolvedValue({
                data: {
                    disclosure_version: disclosureVersion,
                    seller_reference_confirmed_at: '2026-07-17T12:00:00Z',
                    user_id: ADMITTED_IDENTITY.userId,
                    preflight_id: match ? ADMITTED_IDENTITY.preflightId : '123e4567-e89b-42d3-a456-426614174099',
                    plan_id: 'plus',
                    payment_id: replayAmount === null ? null : event.data.object.merchantUid,
                    actual_groble_product_id: event.data.object.content.id,
                    actual_amount_krw: replayAmount,
                },
                error: null,
            });
            const response = await POST(request(JSON.stringify(event)));
            expect(response.status).toBe(http);
            expect(mocks.admitFulfillment.mock.calls).toHaveLength(admitted ? 1 : 0);
            expect(mocks.rpc.mock.calls.some(([name]) => name === 'finalize_paid_analysis_with_result_email_v1')).toBe(admitted);
            if (replayAmount !== null) {
                expect(mocks.rpc).not.toHaveBeenCalled();
                if (http === 200) await expect(response.json()).resolves.toMatchObject({ disposition: 'duplicate_payment' });
            }
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('keeps the first signed automatic delivery retryable when the address cannot be sealed', async () => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('VERCEL_ENV', 'production');
        vi.stubEnv('PAID_RESULT_EMAIL_ENABLED', 'true');
        vi.stubEnv('PAID_RESULT_EMAIL_KEY', 'invalid');
        mocks.orderDisclosure.mockResolvedValue({
            data: { disclosure_version: 'earlybird-auto-email-v4' },
            error: null,
        });
        const response = await POST(request(JSON.stringify(payload({ sellerReference: SELLER_REFERENCE }))));
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: 'RESULT_EMAIL_CAPTURE_UNAVAILABLE' });
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(mocks.admitFulfillment).not.toHaveBeenCalled();
    });

    it('matches with normalized contact inputs without forwarding raw buyer evidence', async () => {
        const body = JSON.stringify(payload({
            buyer: {
                ...payload().data.object.buyer,
                email: 'different-groble-buyer@example.net',
                phoneNumber: '  010-1234-5678  ',
                displayName: '  결제 구매자  ',
            },
        }));
        const response = await POST(request(body));

        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith('finalize_automatic_paid_analysis_v1', {
            p_seller_reference: null,
            p_event_id: 'evt_test_a1b2c3d4e5f60718293a4b5c',
            p_idempotency_key: 'delivery_0001',
            p_event_type: 'payment.completed',
            p_occurred_at: '2026-07-17T21:00:00+09:00',
            p_payment_id: 'merchant_0001',
            p_buyer_email: 'different-groble-buyer@example.net',
            p_buyer_phone_normalized: '+821012345678',
            p_buyer_phone_raw: null,
            p_buyer_display_name: null,
            p_product_id: 'basic_product-01',
            p_amount_krw: 14_900,
            p_paid_at: '2026-07-17T21:00:00+09:00',
        });
        const responseText = await response.text();
        expect(responseText).toContain('accepted');
        expect(responseText).not.toMatch(
            /different-groble-buyer|010-1234-5678|결제 구매자|merchant_0001|basic_product-01/
        );
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'groble.webhook_received',
            severity: 'info',
            fields: {
                request_id: '423e4567-e89b-42d3-a456-426614174003',
                trace_id: null,
                route: '/api/webhooks/groble',
                method: 'POST',
                provider: 'groble',
                operation: 'webhook',
                webhook_event_type: 'payment.completed',
                disposition: 'accepted',
            },
        });
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'groble.webhook_finalized',
            severity: 'info',
            fields: {
                request_id: '423e4567-e89b-42d3-a456-426614174003',
                trace_id: null,
                route: '/api/webhooks/groble',
                method: 'POST',
                provider: 'groble',
                operation: 'webhook',
                webhook_event_type: 'payment.completed',
                order_id: '123e4567-e89b-42d3-a456-426614174000',
                plan_id: 'basic',
                amount_krw: 14_900,
                disposition: 'accepted',
            },
        });
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toMatch(
            /different-groble-buyer|010-1234-5678|결제 구매자|merchant_0001|basic_product-01|delivery_0001|evt_test_/
        );
    });

    it('uses the exact-reference finalizer without logging the reference', async () => {
        const body = JSON.stringify(payload({
            sellerReference: SELLER_REFERENCE,
        }));

        const response = await POST(request(body));

        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith(
            'finalize_automatic_paid_analysis_v1',
            expect.objectContaining({
                p_seller_reference: SELLER_REFERENCE,
                p_event_id: 'evt_test_a1b2c3d4e5f60718293a4b5c',
                p_product_id: 'basic_product-01',
                p_amount_krw: 14_900,
            })
        );
        expect(mocks.rpc).not.toHaveBeenCalledWith(
            'finalize_earlybird_groble_payment',
            expect.anything()
        );
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toContain(
            SELLER_REFERENCE
        );
        expect(await response.text()).not.toContain(SELLER_REFERENCE);
    });

    it('uses the contact finalizer for Groble\'s official NORMAL test payload reference', async () => {
        const vendorReference = 'usr_sample_42';
        const response = await POST(request(JSON.stringify(payload({
            sellerReference: vendorReference,
            content: {
                ...payload().data.object.content,
                inputMode: 'NORMAL',
            },
        }))));

        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith(
            'finalize_automatic_paid_analysis_v1',
            expect.objectContaining({
                p_event_id: 'evt_test_a1b2c3d4e5f60718293a4b5c',
                p_product_id: 'basic_product-01',
                p_amount_krw: 14_900,
            })
        );
        expect(mocks.rpc).not.toHaveBeenCalledWith(
            'finalize_earlybird_groble_payment_by_reference',
            expect.anything()
        );
        const observedOutput = JSON.stringify({
            rpc: mocks.rpc.mock.calls,
            logs: mocks.emit.mock.calls,
            response: await response.text(),
        });
        expect(observedOutput).not.toContain(vendorReference);
    });

    it.each([
        ['absent', undefined],
        ['empty', ''],
        ['long', `private-name-${'x'.repeat(101)}`],
    ])('finalizes a signed payment with %s displayName without forwarding or logging it', async (
        _,
        displayName
    ) => {
        const buyer: Record<string, unknown> = {
            ...payload().data.object.buyer,
        };
        if (displayName === undefined) delete buyer.displayName;
        else buyer.displayName = displayName;

        const response = await POST(request(JSON.stringify(payload({ buyer }))));

        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith(
            'finalize_automatic_paid_analysis_v1',
            expect.objectContaining({ p_buyer_display_name: null })
        );
        const observedOutput = JSON.stringify({
            rpc: mocks.rpc.mock.calls,
            logs: mocks.emit.mock.calls,
            response: await response.text(),
        });
        if (typeof displayName === 'string' && displayName.length > 0) {
            expect(observedOutput).not.toContain(displayName);
        }
    });

    it.each([
        ['absent', undefined, null],
        ['invalid', 'not-a-korean-mobile', 'not-a-korean-mobile'],
    ])('uses a null normalized phone for %s phone evidence without forwarding it', async (
        _,
        phoneNumber,
        expectedRawPhone
    ) => {
        const buyer: Record<string, unknown> = {
            type: 'MEMBER',
            email: 'buyer@example.com',
        };
        if (phoneNumber !== undefined) buyer.phoneNumber = phoneNumber;

        const response = await POST(request(JSON.stringify(payload({ buyer }))));

        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith(
            'finalize_automatic_paid_analysis_v1',
            expect.objectContaining({
                p_buyer_phone_normalized: null,
                p_buyer_phone_raw: null,
                p_buyer_display_name: null,
            })
        );
        if (expectedRawPhone) {
            expect(JSON.stringify(mocks.rpc.mock.calls)).not.toContain(expectedRawPhone);
        }
        const responseText = await response.text();
        expect(responseText).not.toMatch(/buyer@example|not-a-korean-mobile/);
    });

    it.each([
        ['unmatched', null],
        ['ambiguous_buyer', null],
        ['mismatch', 'payment_failed'],
        ['duplicate_event', 'paid'],
        ['duplicate_payment', 'payment_failed'],
        ['overflow_refund_required', 'overflow_refund_required'],
        ['cancel_duplicate_event', 'refund_pending'],
        ['cancel_unmatched', null],
        ['cancel_mismatch', 'payment_failed'],
        ['cancel_before_payment', 'refund_pending'],
        ['late_cancelled_payment', 'refund_pending'],
    ])('acknowledges the %s disposition without asking Groble to retry', async (disposition, status) => {
        mocks.rpc.mockResolvedValue({
            data: [{
                disposition,
                order_id: '123e4567-e89b-42d3-a456-426614174000',
                status,
                plan_sequence: disposition === 'duplicate_event' ? 1 : null,
            }],
            error: null,
        });
        const response = await POST(request(JSON.stringify(payload({
            content: {
                ...payload().data.object.content,
                id: disposition === 'mismatch' ? 'wrong_product' : 'basic_product-01',
            },
        }))));
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ received: true, disposition });
    });

    describe('payment issue alert', () => {
        function finalizeAs(disposition: string, status: string | null, orderId: string | null = ORDER_ID) {
            mocks.rpc.mockResolvedValue({
                data: [{ disposition, order_id: orderId, status, plan_sequence: null }],
                error: null,
            });
        }

        async function drainAll(): Promise<void> {
            for (const [drain] of mocks.after.mock.calls as [() => Promise<unknown>][]) {
                await drain();
            }
        }

        function cancelBody(): string {
            const completed = payload();
            return JSON.stringify({
                ...completed,
                type: 'payment.cancel_requested',
                data: {
                    object: {
                        ...completed.data.object,
                        cancelRequest: {
                            requestedBy: 'BUYER',
                            requestedAt: '2026-07-18T09:00:00+09:00',
                        },
                    },
                },
            });
        }

        it('alerts once after the response for a mismatched payment, without buyer data', async () => {
            finalizeAs('mismatch', 'payment_failed');
            const original = payload().data.object;
            const response = await POST(request(JSON.stringify(payload({
                pricing: { ...original.pricing, finalAmount: 10_900 },
            }))));

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toEqual({ received: true, disposition: 'mismatch' });
            expect(mocks.notifyPaymentIssue).not.toHaveBeenCalled();
            expect(mocks.after).toHaveBeenCalledTimes(1);
            await drainAll();
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledTimes(1);
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledWith({
                eventType: 'payment.completed',
                disposition: 'mismatch',
                orderId: ORDER_ID,
                orderStatus: 'payment_failed',
                productPlanId: 'basic',
                amountKrw: 10_900,
                occurredAt: '2026-07-17T21:00:00+09:00',
            });
            expect(JSON.stringify(mocks.notifyPaymentIssue.mock.calls)).not.toMatch(
                /buyer@example|01000000000|민감한 이름|merchant_0001|evt_test_|delivery_0001/
            );
            expect(mocks.deliverPayment).not.toHaveBeenCalled();
            expect(mocks.admitFulfillment).not.toHaveBeenCalled();
        });

        it('does not alert again when Groble retries the event or resends the payment', async () => {
            finalizeAs('mismatch', 'payment_failed');
            expect((await POST(request(JSON.stringify(payload())))).status).toBe(200);
            finalizeAs('duplicate_event', 'payment_failed');
            expect((await POST(request(JSON.stringify(payload())))).status).toBe(200);
            finalizeAs('duplicate_payment', 'payment_failed');
            expect((await POST(request(JSON.stringify(payload()), {
                idempotencyKey: 'delivery_0002',
            }))).status).toBe(200);

            await drainAll();
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledTimes(1);
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledWith(
                expect.objectContaining({ disposition: 'mismatch' }),
            );
        });

        it.each([
            ['unmatched', null, null],
            ['ambiguous_buyer', null, null],
            ['ambiguous_buyer', 'payment_failed', ORDER_ID],
            ['late_cancelled_payment', 'refund_pending', ORDER_ID],
            ['cancel_before_payment', 'refund_pending', ORDER_ID],
            ['overflow_refund_required', 'overflow_refund_required', ORDER_ID],
        ])('alerts for the %s payment disposition (status %s, order %s)', async (disposition, status, orderId) => {
            finalizeAs(disposition, status, orderId);
            expect((await POST(request(JSON.stringify(payload())))).status).toBe(200);
            await drainAll();
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledTimes(1);
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledWith(expect.objectContaining({
                eventType: 'payment.completed',
                disposition,
                orderId,
                orderStatus: status,
            }));
        });

        it('alerts when a seller reference points at an order whose earlier payment failed', async () => {
            // 2026-12-11: a list-price retry referenced an order already payment_failed by a
            // mismatched first payment, so the RPC kept the order and answered ambiguous_buyer.
            mocks.orderDisclosure.mockResolvedValue({
                data: { disclosure_version: 'earlybird-auto-start-v2', payment_id: 'payment_first' },
                error: null,
            });
            finalizeAs('ambiguous_buyer', 'payment_failed');
            const original = payload().data.object;
            const response = await POST(request(JSON.stringify(payload({
                sellerReference: SELLER_REFERENCE,
                pricing: { ...original.pricing, finalAmount: 3_900 },
            }))));

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toEqual({ received: true, disposition: 'ambiguous_buyer' });
            expect(mocks.admitFulfillment).not.toHaveBeenCalled();
            await drainAll();
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledTimes(1);
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledWith({
                eventType: 'payment.completed',
                disposition: 'ambiguous_buyer',
                orderId: ORDER_ID,
                orderStatus: 'payment_failed',
                productPlanId: 'basic',
                amountKrw: 3_900,
                occurredAt: '2026-07-17T21:00:00+09:00',
            });
        });

        it('alerts when a refund cannot be applied to its order, and only then', async () => {
            finalizeAs('refund_mismatch', 'payment_failed');
            expect((await POST(request(JSON.stringify(refundedPayload())))).status).toBe(200);
            await drainAll();
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledTimes(1);
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledWith({
                eventType: 'payment.refunded',
                disposition: 'refund_mismatch',
                orderId: ORDER_ID,
                orderStatus: 'payment_failed',
                productPlanId: 'basic',
                amountKrw: 14_900,
                occurredAt: '2026-07-18T09:00:00+09:00',
            });

            for (const [disposition, status] of [
                ['refund_duplicate_event', 'payment_failed'],
                ['refunded', 'refunded'],
                ['partial_refund_recorded', 'paid'],
            ] as const) {
                mocks.notifyPaymentIssue.mockClear();
                mocks.after.mockClear();
                finalizeAs(disposition, status);
                expect((await POST(request(JSON.stringify(refundedPayload()), {
                    idempotencyKey: `delivery_${disposition}`,
                }))).status).toBe(200);
                await drainAll();
                expect(mocks.notifyPaymentIssue).not.toHaveBeenCalled();
            }
        });

        it('alerts once for a refund of a payment no order holds', async () => {
            // The refund of the ambiguous_buyer payment above: no order carries its payment_id.
            finalizeAs('refund_unmatched', null, null);
            const original = refundedPayload().data.object;
            const body = JSON.stringify(refundedPayload({
                pricing: { ...original.pricing, finalAmount: 3_900 },
                refund: { ...original.refund, amount: 3_900 },
            }));
            const response = await POST(request(body));
            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toEqual({ received: true, disposition: 'refund_unmatched' });

            finalizeAs('refund_duplicate_event', null, null);
            expect((await POST(request(body))).status).toBe(200);

            await drainAll();
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledTimes(1);
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledWith({
                eventType: 'payment.refunded',
                disposition: 'refund_unmatched',
                orderId: null,
                orderStatus: null,
                productPlanId: 'basic',
                amountKrw: 3_900,
                occurredAt: '2026-07-18T09:00:00+09:00',
            });
            expect(JSON.stringify(mocks.notifyPaymentIssue.mock.calls)).not.toMatch(
                /buyer@example|01000000000|민감한 이름|merchant_0001|evt_refund_|delivery_0001/
            );
        });

        it('does not alert for an accepted payment or a cancellation outcome', async () => {
            finalizeAs('accepted', 'paid');
            expect((await POST(request(JSON.stringify(payload())))).status).toBe(200);
            finalizeAs('cancel_mismatch', 'payment_failed');
            expect((await POST(request(cancelBody(), { idempotencyKey: 'delivery_0002' }))).status).toBe(200);
            await drainAll();
            expect(mocks.notifyPaymentIssue).not.toHaveBeenCalled();
        });

        it('keeps the 200 response when the alert fails or after() is unavailable', async () => {
            finalizeAs('mismatch', 'payment_failed');
            mocks.notifyPaymentIssue.mockRejectedValueOnce(new Error('Discord unavailable'));
            const response = await POST(request(JSON.stringify(payload())));
            expect(response.status).toBe(200);
            const [drain] = mocks.after.mock.calls[0] as [() => Promise<unknown>];
            await expect(drain()).resolves.toBeUndefined();

            mocks.after.mockImplementationOnce(() => {
                throw new Error('outside a request scope');
            });
            mocks.notifyPaymentIssue.mockRejectedValueOnce(new Error('Discord unavailable'));
            const fallback = await POST(request(JSON.stringify(payload()), {
                idempotencyKey: 'delivery_0002',
            }));
            expect(fallback.status).toBe(200);
            await expect(fallback.json()).resolves.toEqual({ received: true, disposition: 'mismatch' });
            expect(mocks.notifyPaymentIssue).toHaveBeenCalledTimes(2);
        });
    });

    it('returns retryable 500 for a persistence failure without leaking its detail', async () => {
        mocks.rpc.mockResolvedValue({
            data: null,
            error: { message: 'database detail buyer@example.com' },
        });
        const response = await POST(request(JSON.stringify(payload())));
        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain('buyer@example.com');
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'groble.webhook_rejected',
            severity: 'error',
            fields: expect.objectContaining({
                webhook_event_type: 'payment.completed',
                plan_id: 'basic',
                amount_krw: 14_900,
                disposition: 'rejected',
                error_code: 'INTERNAL_ERROR',
            }),
        });
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toMatch(
            /database detail|buyer@example|merchant_0001|basic_product-01|delivery_0001|evt_test_/
        );
    });

    it('does not import or invoke automatic analysis dispatchers', () => {
        const source = readFileSync(
            new URL('../../../app/api/webhooks/groble/route.ts', import.meta.url),
            'utf8'
        );
        expect(source).not.toMatch(/analysis_requests|Cloud Tasks|dispatchAnalysis|enqueue/i);
    });
});
