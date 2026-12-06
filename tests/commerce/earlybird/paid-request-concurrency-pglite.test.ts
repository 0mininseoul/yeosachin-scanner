import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const migration = readFileSync(new URL(
    '../../../supabase/migrations/20261205220700_allow_distinct_signed_paid_targets.sql',
    import.meta.url,
), 'utf8');

const buyer = '00000000-0000-4000-8000-000000000001';
const orderFor = (number: number) => `10000000-0000-4000-8000-00000000000${number}`;
const preflightFor = (number: number) => `20000000-0000-4000-8000-00000000000${number}`;

describe('distinct signed paid requests sharing a buyer', () => {
    let db: PGlite;

    beforeAll(async () => {
        db = await PGlite.create();
        await db.exec(`
            CREATE ROLE anon;
            CREATE ROLE authenticated;
            CREATE ROLE service_role;
            CREATE TABLE users (id uuid PRIMARY KEY, account_class text, traffic_class text, lifecycle text);
            CREATE TABLE analysis_requests (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, target_instagram_id text NOT NULL,
                preflight_id uuid, idempotency_key text, status text NOT NULL, pipeline_version text,
                plan_access_mode_snapshot text
            );
            CREATE TABLE analysis_preflights (
                id uuid PRIMARY KEY, user_id uuid, target_instagram_id text, access_mode text,
                status text, admission_status text, admission_dispatch_workload_role text,
                admission_dispatch_contract_version smallint, admission_entitlement_jti_hash text,
                admission_selected_plan_id text, consumed_request_id uuid
            );
            CREATE TABLE earlybird_orders (
                id uuid PRIMARY KEY, user_id uuid, preflight_id uuid, target_instagram_id text, plan_id text,
                status text, payment_id text, seller_reference_confirmed_at timestamptz, paid_at timestamptz,
                actual_amount_krw integer, expected_amount_krw integer, actual_groble_product_id text,
                expected_groble_product_id text, result_request_id uuid, disclosure_version text
            );
            CREATE TABLE earlybird_fulfillments (
                order_id uuid PRIMARY KEY, request_id uuid, status text, operator_admitted_at timestamptz,
                capacity_queued_at timestamptz, capacity_acquired_at timestamptz
            );
            CREATE TABLE earlybird_webhook_events (
                order_id uuid, payment_id text, product_id text, event_type text, disposition text,
                amount_krw integer, refunded_at timestamptz, refund_amount_krw integer
            );
            CREATE UNIQUE INDEX idx_analysis_requests_one_active_per_user ON analysis_requests(user_id)
                WHERE status IN ('pending','processing');
            CREATE FUNCTION reject_concurrent_analysis_request() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RETURN NEW; END;
            $$;
            CREATE TRIGGER reject_concurrent_analysis_request
                BEFORE INSERT ON analysis_requests FOR EACH ROW EXECUTE FUNCTION reject_concurrent_analysis_request();

            -- Use the creator's exact predecessor guard and same materialized link updates.
            CREATE FUNCTION create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)
            RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
            DECLARE
                v_order public.earlybird_orders%ROWTYPE;
                v_request_id uuid;
            BEGIN
                SELECT * INTO STRICT v_order FROM public.earlybird_orders WHERE id = $1;
    IF EXISTS (SELECT 1 FROM public.analysis_requests AS active_request WHERE active_request.user_id = v_order.user_id
        AND active_request.status IN ('pending', 'processing')) THEN
                    RETURN 'ACTIVE_REQUEST_CONFLICT';
                END IF;
                INSERT INTO public.analysis_requests (
                    user_id,target_instagram_id,preflight_id,idempotency_key,status,pipeline_version,plan_access_mode_snapshot
                ) VALUES (v_order.user_id,v_order.target_instagram_id,v_order.preflight_id,
                    'earlybird:' || v_order.id::text,'pending','v2','production') RETURNING id INTO v_request_id;
                UPDATE public.earlybird_orders SET status='analysis_in_progress',result_request_id=v_request_id WHERE id=$1;
                UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',request_id=v_request_id WHERE order_id=$1;
                UPDATE public.analysis_preflights SET status='consumed',consumed_request_id=v_request_id
                    WHERE id=v_order.preflight_id;
                RETURN 'analysis_in_progress';
            END;
            $$;
        `);
        await db.exec(migration);
    });

    beforeEach(async () => {
        await db.exec(`TRUNCATE analysis_requests, analysis_preflights, earlybird_orders,
            earlybird_fulfillments, earlybird_webhook_events, users;
            INSERT INTO users VALUES ('${buyer}','production','external','active')`);
    });

    afterAll(async () => { await db.close(); });

    async function seedOrder(number: number, target: string, options: {
        plan?: string; capacity?: boolean; amount?: number; payment?: string; signed?: boolean;
        disclosureVersion?: string;
    } = {}) {
        const {
            plan = 'basic', capacity = true, amount = 3900, payment = `payment-${number}`,
            signed = true, disclosureVersion = null,
        } = options;
        const order = orderFor(number);
        const preflight = preflightFor(number);
        await db.query(`INSERT INTO analysis_preflights VALUES ($1,$2,$3,'production','ready','ready','paid',2,
            encode(sha256(convert_to('earlybird-fulfillment-admission-v1'||chr(10)||$4::text,'UTF8')),'hex'),$5,NULL)`,
        [preflight, buyer, target, order, plan]);
        await db.query(`INSERT INTO earlybird_orders VALUES ($1,$2,$3,$4,$5,'paid',$6,now(),now(),$7,3900,
            'test-product','test-product',NULL,$8)`, [order, buyer, preflight, target, plan, payment, amount, disclosureVersion]);
        await db.query(`INSERT INTO earlybird_fulfillments VALUES ($1,NULL,'admission_pending',now(),now(),
            CASE WHEN $2::boolean THEN now() END)`, [order, capacity]);
        if (signed) await db.query(`INSERT INTO earlybird_webhook_events VALUES
            ($1,$2,'test-product','payment.completed','accepted',$3,NULL,NULL)`, [order, payment, amount]);
    }

    async function startOrder(number: number) {
        const { rows } = await db.query<{ status: string }>(
            `SELECT create_or_replay_earlybird_fulfillment_request($1,NULL,1) AS status`, [orderFor(number)],
        );
        return rows[0].status;
    }

    it('runs two independently signed paid targets and keeps a third without capacity out', async () => {
        await seedOrder(1, 'first.target', { plan: 'standard' });
        await seedOrder(2, 'second.target', { plan: 'plus' });
        await seedOrder(3, 'third.target', { capacity: false });
        expect(await startOrder(1)).toBe('analysis_in_progress');
        await db.exec(`UPDATE analysis_requests SET status='processing' WHERE target_instagram_id='first.target'`);
        expect(await startOrder(2)).toBe('analysis_in_progress');
        expect(await startOrder(3)).toBe('ACTIVE_REQUEST_CONFLICT');
        expect((await db.query(`SELECT count(*)::integer AS count FROM analysis_requests`)).rows[0]).toEqual({ count: 2 });
    });

    it('allows separately signed zero-won v4 coupons as incoming and running orders', async () => {
        const coupon = { amount: 0, disclosureVersion: 'earlybird-auto-email-v4' };
        await seedOrder(1, 'first.target', coupon);
        await seedOrder(2, 'second.target', coupon);
        expect(await startOrder(1)).toBe('analysis_in_progress');
        expect(await startOrder(2)).toBe('analysis_in_progress');
    });

    it('blocks the same target case-insensitively, a reused payment and unsupported or unsigned orders', async () => {
        await seedOrder(1, 'first.target');
        expect(await startOrder(1)).toBe('analysis_in_progress');
        await seedOrder(2, 'FIRST.Target');
        await seedOrder(3, 'third.target', { payment: 'payment-1' });
        await seedOrder(4, 'fourth.target', { amount: 0 });
        await seedOrder(5, 'fifth.target', { signed: false });
        await seedOrder(6, 'sixth.target', { amount: 0, disclosureVersion: 'earlybird-auto-email-v4', signed: false });
        for (const number of [2, 3, 4, 5, 6]) {
            expect(await startOrder(number)).toBe('ACTIVE_REQUEST_CONFLICT');
        }
    });

    it('keeps legacy admission and terminal reactivation mutually exclusive with paid work', async () => {
        await db.query(`INSERT INTO analysis_requests(user_id,target_instagram_id,status)
            VALUES ($1,'legacy.target','pending')`, [buyer]);
        await seedOrder(1, 'first.target');
        expect(await startOrder(1)).toBe('ACTIVE_REQUEST_CONFLICT');
        await db.exec(`UPDATE analysis_requests SET status='failed' WHERE target_instagram_id='legacy.target'`);
        expect(await startOrder(1)).toBe('analysis_in_progress');
        await expect(db.exec(`UPDATE analysis_requests SET status='pending' WHERE target_instagram_id='legacy.target'`))
            .rejects.toThrow('ANALYSIS_ALREADY_IN_PROGRESS');
        await expect(db.query(`INSERT INTO analysis_requests(user_id,target_instagram_id,status)
            VALUES ($1,'other.legacy','pending')`, [buyer])).rejects.toThrow('ANALYSIS_ALREADY_IN_PROGRESS');
    });
});
