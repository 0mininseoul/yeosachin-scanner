import { existsSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MIGRATION = new URL(
    '../../../supabase/migrations/20261213090000_target_private_refund_pending.sql',
    import.meta.url,
);

const ORDER_ID = '30000000-0000-4000-8000-000000000001';
const PREFLIGHT_ID = '20000000-0000-4000-8000-000000000001';
const USER_ID = '10000000-0000-4000-8000-000000000001';

// The columns and shape checks the replaced functions read or write, as in production.
const SCHEMA = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;

CREATE TABLE public.analysis_preflights (
    id UUID PRIMARY KEY,
    admission_status TEXT NOT NULL,
    admission_error_code TEXT
);

CREATE TABLE public.earlybird_orders (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL,
    preflight_id UUID NOT NULL REFERENCES public.analysis_preflights(id),
    plan_id TEXT NOT NULL,
    status TEXT NOT NULL,
    payment_id TEXT,
    paid_at TIMESTAMPTZ,
    expected_amount_krw INTEGER NOT NULL,
    actual_amount_krw INTEGER,
    expected_groble_product_id TEXT NOT NULL,
    actual_groble_product_id TEXT,
    seller_reference_confirmed_at TIMESTAMPTZ,
    disclosure_version TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.earlybird_fulfillments (
    order_id UUID PRIMARY KEY REFERENCES public.earlybird_orders(id),
    status TEXT NOT NULL CHECK (status IN ('awaiting_operator', 'admission_pending', 'analysis_in_progress',
        'completed', 'retryable_failure', 'manual_review')),
    lease_token UUID,
    lease_expires_at TIMESTAMPTZ,
    request_id UUID,
    operator_admitted_at TIMESTAMPTZ,
    last_error_code VARCHAR(64) CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
    last_error_at TIMESTAMPTZ,
    manual_review_at TIMESTAMPTZ,
    capacity_queued_at TIMESTAMPTZ,
    capacity_first_started_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((status = 'manual_review' AND manual_review_at IS NOT NULL)
        OR (status <> 'manual_review' AND manual_review_at IS NULL))
);

CREATE TABLE public.paid_order_holds (
    order_id UUID NOT NULL,
    held_at TIMESTAMPTZ NOT NULL,
    released_at TIMESTAMPTZ
);
`;

interface Seed {
    admissionErrorCode?: string | null;
    admissionStatus?: string;
    orderStatus?: string;
    actualAmountKrw?: number;
}

let db: PGlite;

async function seed(input: Seed = {}): Promise<void> {
    await db.query(
        `INSERT INTO public.analysis_preflights (id, admission_status, admission_error_code) VALUES ($1, $2, $3)`,
        [PREFLIGHT_ID, input.admissionStatus ?? 'blocked',
            input.admissionErrorCode === undefined ? 'ANALYSIS_V2_TARGET_PRIVATE' : input.admissionErrorCode],
    );
    await db.query(
        `INSERT INTO public.earlybird_orders (
            id, user_id, preflight_id, plan_id, status, payment_id, paid_at, expected_amount_krw,
            actual_amount_krw, expected_groble_product_id, actual_groble_product_id,
            seller_reference_confirmed_at, disclosure_version
        ) VALUES ($1, $2, $3, 'basic', $4, 'payment-1', now(), 3900, $5, 'product-1', 'product-1', now(),
            'earlybird-auto-email-v4')`,
        [ORDER_ID, USER_ID, PREFLIGHT_ID, input.orderStatus ?? 'paid', input.actualAmountKrw ?? 3900],
    );
    await db.query(
        `INSERT INTO public.earlybird_fulfillments (order_id, status, operator_admitted_at)
         VALUES ($1, 'admission_pending', now())`,
        [ORDER_ID],
    );
}

async function markManualReview(code = 'TARGET_UNAVAILABLE'): Promise<string> {
    const { rows } = await db.query<{ status: string }>(
        `SELECT public.mark_earlybird_fulfillment_manual_review($1, $2) AS status`,
        [ORDER_ID, code],
    );
    return rows[0].status;
}

async function state() {
    const { rows } = await db.query<{
        order_status: string; fulfillment_status: string; last_error_code: string | null; reason: string | null;
    }>(
        `SELECT o.status AS order_status, f.status AS fulfillment_status, f.last_error_code,
                public.load_earlybird_target_refund_reason_v1(o.id) AS reason
         FROM public.earlybird_orders o JOIN public.earlybird_fulfillments f ON f.order_id = o.id
         WHERE o.id = $1`,
        [ORDER_ID],
    );
    return rows[0];
}

async function alertCandidates() {
    const { rows } = await db.query<{ order_id: string; kind: string }>(
        `SELECT order_id, kind FROM public.paid_analysis_alert_candidates_v1()`,
    );
    return rows;
}

describe('post-payment private target moves the order to refund_pending', () => {
    beforeEach(async () => {
        db = new PGlite();
        await db.exec(SCHEMA);
        expect(existsSync(MIGRATION)).toBe(true);
        await db.exec(readFileSync(MIGRATION, 'utf8'));
    });

    afterEach(async () => {
        await db.close();
    });

    it('moves a paid order whose fresh admission found a private target to refund_pending', async () => {
        await seed();
        expect(await markManualReview()).toBe('manual_review');
        expect(await state()).toEqual({
            order_status: 'refund_pending',
            fulfillment_status: 'manual_review',
            last_error_code: 'TARGET_PRIVATE',
            reason: 'TARGET_PRIVATE',
        });
        expect(await alertCandidates()).toEqual([{ order_id: ORDER_ID, kind: 'manual_review' }]);
    });

    it('records a missing target as TARGET_NOT_FOUND', async () => {
        await seed({ admissionErrorCode: 'ANALYSIS_V2_TARGET_NOT_FOUND' });
        await markManualReview();
        expect(await state()).toMatchObject({
            order_status: 'refund_pending',
            last_error_code: 'TARGET_NOT_FOUND',
            reason: 'TARGET_NOT_FOUND',
        });
    });

    it('keeps a provider outage in TARGET_UNAVAILABLE manual review', async () => {
        await seed({ admissionErrorCode: 'ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE' });
        await markManualReview();
        expect(await state()).toEqual({
            order_status: 'paid',
            fulfillment_status: 'manual_review',
            last_error_code: 'TARGET_UNAVAILABLE',
            reason: null,
        });
        expect(await alertCandidates()).toEqual([{ order_id: ORDER_ID, kind: 'manual_review' }]);
    });

    it('keeps a zero-KRW coupon order in manual review', async () => {
        await seed({ actualAmountKrw: 0 });
        await markManualReview();
        expect(await state()).toMatchObject({ order_status: 'paid', last_error_code: 'TARGET_UNAVAILABLE', reason: null });
    });

    it('leaves an already refunded order alone', async () => {
        await seed({ orderStatus: 'refunded' });
        await markManualReview();
        expect(await state()).toMatchObject({
            order_status: 'refunded',
            fulfillment_status: 'manual_review',
            last_error_code: 'TARGET_UNAVAILABLE',
            reason: null,
        });
    });

    it('keeps other manual review codes unchanged', async () => {
        await seed();
        await markManualReview('PLAN_NOT_ALLOWED');
        expect(await state()).toMatchObject({ order_status: 'paid', last_error_code: 'PLAN_NOT_ALLOWED', reason: null });
    });

    it('drops the alert candidate once the refund lands', async () => {
        await seed();
        await markManualReview();
        await db.query(`UPDATE public.earlybird_orders SET status = 'refunded' WHERE id = $1`, [ORDER_ID]);
        expect(await alertCandidates()).toEqual([]);
        expect((await state()).reason).toBe('TARGET_PRIVATE');
    });

    it('lets only service_role read the refund reason', async () => {
        const { rows } = await db.query<{ anon: boolean; service: boolean }>(
            `SELECT has_function_privilege('anon', 'public.load_earlybird_target_refund_reason_v1(uuid)', 'EXECUTE') AS anon,
                    has_function_privilege('service_role', 'public.load_earlybird_target_refund_reason_v1(uuid)', 'EXECUTE') AS service`,
        );
        expect(rows[0]).toEqual({ anon: false, service: true });
    });
});
