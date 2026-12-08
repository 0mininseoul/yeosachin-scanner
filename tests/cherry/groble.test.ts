import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ rpc: vi.fn(), products: new Set<string>(), pastProducts: new Set<string>(), payments: new Set<string>(), lookups: 0, upsert: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {
    rpc: db.rpc,
    from: (table: string) => ({
        select: () => ({ eq: (column: string, value: string) => ({ limit: async () => {
            db.lookups += 1;
            const known = column === 'groble_product_id' ? (table === 'cherry_offers' ? db.products : db.pastProducts) : db.payments;
            return { data: known.has(value) ? [{ id: 'x' }] : [], error: null };
        } }) }),
        upsert: db.upsert,
    }),
} }));
import { beginCherryCheckout } from '@/lib/services/cherry/checkout';
import { handleCherryGrobleEvent } from '@/lib/services/cherry/groble';
import { cherryPaymentEvent, deliverCherryPaymentAnalytics } from '@/lib/services/cherry/payment-analytics';

const at = '2026-12-01T00:00:00Z';
const body = (type: string, object: Record<string, unknown>) => JSON.stringify({ id: `evt_${type}`, type, version: '1', occurredAt: at, data: { object } });
const content = (id: string) => ({ id, paymentType: 'ONE_TIME', inputMode: 'PAYMENT_WINDOW' });
const completed = (product: string, sellerReference?: string) => body('payment.completed', {
    merchantUid: 'pay', ...(sellerReference ? { sellerReference } : {}), buyer: { email: 'me@example.com', phoneNumber: '010-1234-5678' },
    content: content(product), pricing: { currency: 'KRW', finalAmount: 9900 }, payment: { purchasedAt: at },
});
const ref = `chr_${'a'.repeat(32)}`;

beforeEach(() => {
    db.rpc.mockReset().mockResolvedValue({ data: { disposition: 'activated' }, error: null });
    db.upsert.mockReset().mockResolvedValue({ error: null });
    db.products = new Set(['cherry_product']);
    db.pastProducts = new Set(['old_cherry_product']);
    db.payments = new Set();
    db.lookups = 0;
});

describe('cherry groble events', () => {
    it('leaves analyzer sales untouched without asking the database', async () => {
        expect(await handleCherryGrobleEvent('payment.completed', completed('basic', `ord.${'b'.repeat(32)}`), ['basic', 'standard'])).toBeNull();
        expect(await handleCherryGrobleEvent('payment.completed', completed('basic', ref), ['basic', 'standard'])).toBeNull();
        expect(await handleCherryGrobleEvent('payment.completed', completed('wrong_product', `ord.${'b'.repeat(32)}`), ['basic'])).toBeNull();
        expect(await handleCherryGrobleEvent('payment.completed', '{"broken":true}', ['basic'])).toBeNull();
        expect(db.lookups).toBe(0);
        expect(db.rpc).not.toHaveBeenCalled();
    });

    it('records a Cherry sale by order reference, or by product when the reference is lost', async () => {
        expect(await handleCherryGrobleEvent('payment.completed', completed('cherry_product', ref), ['basic'])).toBe('activated');
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_payment', expect.objectContaining({ p_order_ref: ref, p_amount_krw: 9900, p_buyer_phone: '+821012345678' }));
        expect(await handleCherryGrobleEvent('payment.completed', completed('cherry_product'), ['basic'])).toBe('activated');
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_payment', expect.objectContaining({ p_order_ref: null, p_product_id: 'cherry_product' }));
        expect(await handleCherryGrobleEvent('payment.completed', completed('someone_else'), ['basic'])).toBeNull();
    });

    it('records refunds and cancel requests of Cherry products only', async () => {
        const refund = (product: string) => body('payment.refunded', {
            merchantUid: 'pay', content: content(product), pricing: { currency: 'KRW', finalAmount: 9900 },
            refund: { amount: 4000, currency: 'KRW', partialRefund: true, cancelledBy: 'SELLER', refundedAt: at },
        });
        expect(await handleCherryGrobleEvent('payment.refunded', refund('basic'), ['basic'])).toBeNull();
        await handleCherryGrobleEvent('payment.refunded', refund('old_cherry_product'), ['basic']);
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_refund', expect.objectContaining({ p_amount_krw: 4000, p_partial: true }));
        expect(await handleCherryGrobleEvent('payment.cancel_requested', body('payment.cancel_requested', {
            merchantUid: 'pay', content: content('cherry_product'), pricing: { currency: 'KRW', finalAmount: 9900 },
            cancelRequest: { requestedBy: 'BUYER', requestedAt: at },
        }), ['basic'])).toBe('cancel_requested');
    });

    it('fails loudly so Groble retries when the event cannot be stored', async () => {
        db.rpc.mockResolvedValue({ data: null, error: { code: '40001', message: 'x' } });
        await expect(handleCherryGrobleEvent('payment.completed', completed('cherry_product', ref), ['basic'])).rejects.toThrow('CHERRY_DATABASE_ERROR');
    });
});

describe('cherry groble subscription events', () => {
    const subscriptionContent = (id: string) => ({ id, title: '체리', type: 'SERVICE', paymentType: 'SUBSCRIPTION', inputMode: 'PAYMENT_WINDOW' });
    const pricing = { currency: 'KRW', originalAmount: 39000, finalAmount: 39000 };
    const paid = (reason: 'INITIAL' | 'RENEWAL', round: number, sellerReference?: string, product = 'cherry_product') => body('subscription_payment.completed', {
        merchantUid: `mu_${round}`, ...(sellerReference ? { sellerReference } : {}), buyer: { type: 'MEMBER', email: 'me@example.com', phoneNumber: '010-1234-5678' },
        content: subscriptionContent(product), pricing, payment: { purchasedAt: at },
        subscription: { billingReason: reason, currentRound: round, nextBillingDate: '2027-06-01', status: 'ACTIVE', activatedAt: at, billingCycleMonths: 6 },
    });

    it('records each paid round of a Cherry subscription with its billing cycle', async () => {
        expect(await handleCherryGrobleEvent('subscription_payment.completed', paid('INITIAL', 1, ref), ['basic'])).toBe('activated');
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_subscription_payment', {
            p_event_id: 'evt_subscription_payment.completed', p_order_ref: ref, p_provider_payment_id: 'mu_1', p_product_id: 'cherry_product',
            p_amount_krw: 39000, p_paid_at: at, p_billing_reason: 'INITIAL', p_round: 1, p_next_billing_on: '2027-06-01', p_cycle_months: 6,
            p_buyer_phone: '+821012345678',
        });
        await handleCherryGrobleEvent('subscription_payment.completed', paid('RENEWAL', 2, ref), ['basic']);
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_subscription_payment', expect.objectContaining({ p_billing_reason: 'RENEWAL', p_round: 2, p_provider_payment_id: 'mu_2' }));
        db.rpc.mockClear();
        expect(await handleCherryGrobleEvent('subscription_payment.completed', paid('RENEWAL', 2, undefined, 'someone_else'), ['basic'])).toBeNull();
        expect(await handleCherryGrobleEvent('subscription_payment.completed', paid('INITIAL', 1, `ord.${'b'.repeat(32)}`), ['basic'])).toBeNull();
        expect(db.rpc).not.toHaveBeenCalled();
    });

    it('fails so Groble retries when a recurring event cannot be read, instead of dropping a paid round', async () => {
        await expect(handleCherryGrobleEvent('subscription_payment.completed', '{"broken":true}', ['basic'])).rejects.toThrow();
        await expect(handleCherryGrobleEvent('subscription.terminated', body('subscription.terminated', { merchantUid: 'mu_2' }), ['basic'])).rejects.toThrow();
        expect(db.rpc).not.toHaveBeenCalled();
    });

    it('reads a next billing date sent with a time, and an end without its own time', async () => {
        const withTime = JSON.parse(paid('RENEWAL', 2, ref));
        withTime.data.object.subscription.nextBillingDate = '2027-06-01T00:00:00+09:00';
        await handleCherryGrobleEvent('subscription_payment.completed', JSON.stringify(withTime), ['basic']);
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_subscription_payment', expect.objectContaining({ p_next_billing_on: '2027-06-01' }));
        await handleCherryGrobleEvent('subscription.terminated', body('subscription.terminated', {
            merchantUid: 'mu_2', sellerReference: ref, content: subscriptionContent('cherry_product'), termination: { reason: 'PERIOD_END' },
        }), ['basic']);
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_subscription_event', expect.objectContaining({ p_occurred_at: at }));
    });

    it('records failures, cancel requests and the end by their documented idempotency keys', async () => {
        await handleCherryGrobleEvent('subscription_payment.failed', body('subscription_payment.failed', {
            merchantUid: 'att_1', sellerReference: ref, content: subscriptionContent('cherry_product'), pricing,
            subscription: { billingReason: 'RENEWAL', currentRound: 2, status: 'PAST_DUE' },
            failure: { attemptNumber: 4, isFinal: true, reason: 'CARD_EXPIRED', failedAt: at, gracePeriodEndsAt: at },
        }), ['basic']);
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_subscription_event', {
            p_event_id: 'gsub-failed:att_1:4', p_event_type: 'subscription_payment.failed', p_order_ref: ref,
            p_provider_payment_id: 'att_1', p_amount_krw: 39000, p_occurred_at: at, p_final: true,
        });
        await handleCherryGrobleEvent('subscription.cancel_requested', body('subscription.cancel_requested', {
            merchantUid: 'mu_2', sellerReference: ref, content: subscriptionContent('cherry_product'), pricing,
            subscription: { status: 'CANCELLED', currentRound: 2, nextBillingDate: '2027-06-01' },
            cancelRequest: { reason: {}, detailReason: '판매자 해지', requestedBy: 'SELLER', requestedAt: at },
        }), ['basic']);
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_subscription_event', expect.objectContaining({
            p_event_id: `gsub-cancel:${ref}:${at}`, p_event_type: 'subscription.cancel_requested', p_final: false,
        }));
        await handleCherryGrobleEvent('subscription.terminated', body('subscription.terminated', {
            merchantUid: 'mu_2', sellerReference: ref, content: subscriptionContent('cherry_product'), pricing,
            subscription: { status: 'CANCELLED', currentRound: 2 }, termination: { reason: 'PERIOD_END', terminatedAt: at },
        }), ['basic']);
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_subscription_event', expect.objectContaining({
            p_event_id: `gsub-terminated:mu_2:${at}`, p_event_type: 'subscription.terminated', p_occurred_at: at,
        }));
        db.rpc.mockClear();
        expect(await handleCherryGrobleEvent('subscription.terminated', body('subscription.terminated', {
            merchantUid: 'mu_9', content: subscriptionContent('someone_else'), termination: { reason: 'PERIOD_END', terminatedAt: at },
        }), ['basic'])).toBeNull();
        expect(db.rpc).not.toHaveBeenCalled();
    });

    it('records a refunded round of a Cherry product only', async () => {
        const refunded = (product: string) => body('subscription_payment.refunded', {
            merchantUid: 'mu_1', content: subscriptionContent(product), pricing,
            refund: { amount: 9000, currency: 'KRW', partialRefund: true, cancelledBy: 'SELLER', refundedAt: at },
            subscription: { refundedRound: 1, currentRound: 2, status: 'ACTIVE' },
        });
        await handleCherryGrobleEvent('subscription_payment.refunded', refunded('old_cherry_product'), ['basic']);
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_record_subscription_refund', {
            p_event_id: `gsub-refund:mu_1:${at}`, p_provider_payment_id: 'mu_1', p_amount_krw: 9000, p_partial: true,
        });
        db.rpc.mockClear();
        expect(await handleCherryGrobleEvent('subscription_payment.refunded', refunded('someone_else'), ['basic'])).toBeNull();
        expect(db.rpc).not.toHaveBeenCalled();
    });
});

describe('cherry checkout from the start page that predates the plan card', () => {
    it('opens the one-month plan the page showed when no plan is named', async () => {
        db.rpc.mockReset()
            .mockResolvedValueOnce({ data: [
                { code: 'earlybird_monthly', price_krw: 7900, billing_months: 1, audience: 'everyone' },
                { code: 'earlybird_6m', price_krw: 39000, billing_months: 6, audience: 'everyone' },
            ], error: null })
            .mockResolvedValueOnce({ data: { outcome: 'sales_closed' }, error: null });
        expect(await beginCherryCheckout('user', { targetCheckId: 'check', expectedAmountKrw: 7900 })).toEqual({ outcome: 'sales_closed' });
        expect(db.rpc).toHaveBeenLastCalledWith('cherry_begin_plan_checkout', expect.objectContaining({ p_offer_code: 'earlybird_monthly', p_expected_amount: 7900 }));
    });
});

describe('cherry payment analytics', () => {
    const payment = {
        id: '44444444-4444-4444-8444-444444444444', user_id: '55555555-5555-4555-8555-555555555555', cycle: 1,
        provider: 'groble' as const, offer_code: 'earlybird_6m', amount_krw: 39000, paid_at: '2026-12-09T01:00:00Z',
        variant: 'crush' as const, source: null,
    };

    it('sends one event per payment, keyed so a resend is dropped as a repeat', () => {
        expect(cherryPaymentEvent(payment)).toEqual({
            user_id: payment.user_id, event_type: 'cherry_payment_approved', time: Date.parse(payment.paid_at),
            insert_id: `cherry-payment-approved:${payment.id}`,
            event_properties: { offer_code: 'earlybird_6m', amount_krw: 39000, cycle: 1, renewal: false, payment_provider: 'groble', variant: 'crush' },
        });
        expect(cherryPaymentEvent({ ...payment, cycle: 2, variant: null, source: 'threads' }).event_properties)
            .toEqual({ offer_code: 'earlybird_6m', amount_krw: 39000, cycle: 2, renewal: true, payment_provider: 'groble', source: 'threads' });
    });

    it('sends nothing outside production', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        await expect(deliverCherryPaymentAnalytics()).resolves.toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
    });
});
