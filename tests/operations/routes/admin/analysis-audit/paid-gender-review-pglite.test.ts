import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';
import { genderReviewSchema } from '@/lib/contracts/admin-gender-review';

const migration = readFileSync(new URL(
    '../../../../../supabase/migrations/20261205142000_add_paid_gender_reviews.sql', import.meta.url,
), 'utf8');
const requestId = '00000000-0000-4000-8000-000000000001';
const buyerId = '00000000-0000-4000-8000-000000000002';
const orderId = '00000000-0000-4000-8000-000000000003';
const reviewer = '00000000-0000-4000-8000-000000000004';

const schema = `
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.users (id uuid PRIMARY KEY, lifecycle text);
CREATE TABLE public.analysis_requests (
    id uuid PRIMARY KEY, user_id uuid, status text, pipeline_version text, plan_access_mode_snapshot text
);
CREATE TABLE public.earlybird_orders (
    id uuid PRIMARY KEY, user_id uuid, result_request_id uuid, status text, payment_id text,
    seller_reference_confirmed_at timestamptz, operator_paid_checkout_pilot boolean,
    actual_amount_krw int, expected_amount_krw int, actual_groble_product_id text, expected_groble_product_id text
);
CREATE TABLE public.earlybird_fulfillments (order_id uuid PRIMARY KEY, request_id uuid, status text);
CREATE TABLE public.earlybird_webhook_events (
    order_id uuid, payment_id text, product_id text, amount_krw int, event_type text,
    disposition text, refunded_at timestamptz, refund_amount_krw int
);
CREATE TABLE public.analysis_v2_result_summaries (request_id uuid PRIMARY KEY);
CREATE TABLE public.paid_result_email_outbox (order_id uuid PRIMARY KEY);
CREATE TABLE public.analysis_order_audit_bundles (request_id uuid, version int);
CREATE TABLE public.analysis_order_audit_candidates (request_id uuid, version int, candidate_id text, is_private bool, username text);
CREATE TABLE public.analysis_v2_mutual_rows (request_id uuid, username text, is_private bool, detailed_ordinal int);
CREATE FUNCTION public.analysis_v2_result_candidate_id(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT 'candidate:' || $1
$$;
INSERT INTO public.users VALUES ('${buyerId}', 'active');
INSERT INTO public.analysis_requests VALUES ('${requestId}', '${buyerId}', 'failed', 'v2', 'production');
INSERT INTO public.earlybird_orders VALUES (
    '${orderId}', '${buyerId}', '${requestId}', 'analysis_in_progress', 'payment1', now(),
    false, 3900, 3900, 'product1', 'product1'
);
INSERT INTO public.earlybird_fulfillments VALUES ('${orderId}', '${requestId}', 'manual_review');
INSERT INTO public.earlybird_webhook_events VALUES ('${orderId}', 'payment1', 'product1', 3900, 'payment.completed', 'accepted', NULL, NULL);
INSERT INTO public.analysis_order_audit_bundles VALUES ('${requestId}', 1);
INSERT INTO public.analysis_order_audit_candidates VALUES
  ('${requestId}',1,'candidate:a',false,'a'),
  ('${requestId}',1,'candidate:b',false,'b'),
  ('${requestId}',1,'candidate:private',true,'private'),
  ('${requestId}',1,'candidate:unselected',false,'unselected');
INSERT INTO public.analysis_v2_mutual_rows VALUES
  ('${requestId}','a',false,1), ('${requestId}','b',false,2),
  ('${requestId}','unselected',false,NULL), ('${requestId}','private',true,3);
`;

it('keeps revisioned decisions scoped to the current unpublished paid review, without rewriting audit evidence', async () => {
    const db = new PGlite();
    try {
        await db.exec(schema);
        await db.exec(migration);
        const load = async () => {
            const result = await db.query<{ view: unknown }>(
                'SELECT public.load_admin_paid_gender_review_v1($1) AS view', [requestId],
            );
            return genderReviewSchema.parse(result.rows[0].view);
        };
        const save = async (revision: number, changes: ReadonlyArray<{ candidateId: string; decision: string }>, version = 1) => {
            const result = await db.query<{ view: unknown }>(
                'SELECT public.save_admin_paid_gender_review_v1($1,$2,$3,$4,$5) AS view',
                [requestId, version, revision, reviewer, JSON.stringify(changes)],
            );
            return genderReviewSchema.parse(result.rows[0].view);
        };

        await db.exec('SET ROLE service_role');
        expect(await load()).toMatchObject({ editable: true, bundleVersion: 1, revision: 0, decisions: [], editableCandidateIds: ['candidate:a', 'candidate:b'] });
        const first = await save(0, [{ candidateId: 'candidate:a', decision: 'male' }]);
        expect(first).toMatchObject({ editable: true, revision: 1, decisions: [{ candidateId: 'candidate:a', decision: 'male' }] });
        expect(await load()).toEqual(first);
        await expect(save(0, [{ candidateId: 'candidate:b', decision: 'female' }])).rejects.toMatchObject({ code: '40001' });
        await expect(save(1, [{ candidateId: 'candidate:private', decision: 'female' }])).rejects.toMatchObject({ code: '22023' });
        await expect(save(1, [{ candidateId: 'candidate:unselected', decision: 'male' }])).rejects.toMatchObject({ code: '22023' });
        await expect(save(1, [{ candidateId: 'candidate:other-order', decision: 'male' }])).rejects.toMatchObject({ code: '22023' });
        await expect(save(1, [{ candidateId: 'candidate:a', decision: 'female' }, { candidateId: 'candidate:a', decision: 'unknown' }]))
            .rejects.toMatchObject({ code: '22023' });
        const second = await save(1, [{ candidateId: 'candidate:b', decision: 'unknown' }]);
        expect(second).toMatchObject({ revision: 2, decisions: [
            { candidateId: 'candidate:a', decision: 'male' },
            { candidateId: 'candidate:b', decision: 'unknown' },
        ] });
        await expect(db.query('SELECT * FROM public.analysis_v2_paid_gender_reviews')).rejects.toMatchObject({ code: '42501' });

        await db.exec('RESET ROLE');
        expect((await db.query('SELECT count(*)::int AS count FROM public.analysis_order_audit_candidates')).rows).toEqual([{ count: 4 }]);
        await db.exec(`
            INSERT INTO public.analysis_order_audit_bundles VALUES ('${requestId}',2);
            INSERT INTO public.analysis_order_audit_candidates VALUES ('${requestId}',2,'candidate:a',false,'a');
        `);
        await db.exec('SET ROLE service_role');
        expect(await load()).toMatchObject({ bundleVersion: 2, revision: 2, decisions: [{ candidateId: 'candidate:a', decision: 'male' }] });
        await expect(save(2, [{ candidateId: 'candidate:a', decision: 'female' }])).rejects.toMatchObject({ code: '40001' });

        await db.exec('RESET ROLE');
        await db.exec(`INSERT INTO public.earlybird_webhook_events VALUES (
            '${orderId}', 'payment1', 'product1', 3900, 'payment.refunded', 'refunded', now(), 3900
        )`);
        await db.exec('SET ROLE service_role');
        expect(await load()).toMatchObject({ editable: false, revision: 2 });
        await expect(save(2, [{ candidateId: 'candidate:a', decision: 'female' }], 2)).rejects.toMatchObject({ code: '55000' });
        await db.exec('RESET ROLE; SET ROLE authenticated');
        await expect(load()).rejects.toMatchObject({ code: '42501' });
    } finally {
        await db.close();
    }
});
