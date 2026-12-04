import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migrations = (filename: string) =>
    readFileSync(new URL(`../../../supabase/migrations/${filename}`, import.meta.url), 'utf8');

const fixture = String.raw`
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, deleted_at timestamptz);
CREATE TABLE public.users (id uuid PRIMARY KEY, lifecycle text NOT NULL);
CREATE TABLE public.paid_relationship_coverage_rollout (singleton boolean PRIMARY KEY, starts_at timestamptz);
CREATE TABLE public.earlybird_orders (
    id uuid PRIMARY KEY, user_id uuid, preflight_id uuid, plan_id text, target_instagram_id text,
    paid_at timestamptz, seller_reference_confirmed_at timestamptz, payment_id text,
    status text, result_request_id uuid, operator_paid_checkout_pilot boolean,
    actual_amount_krw integer, expected_amount_krw integer,
    actual_groble_product_id text, expected_groble_product_id text
);
CREATE TABLE public.earlybird_fulfillments (
    order_id uuid PRIMARY KEY, request_id uuid, status text,
    lease_token uuid, lease_expires_at timestamptz, completed_at timestamptz
);
CREATE TABLE public.analysis_requests (
    id uuid PRIMARY KEY, user_id uuid, preflight_id uuid, idempotency_key text,
    pipeline_version text, plan_access_mode_snapshot text, selected_plan_id_snapshot text,
    target_instagram_id text, status text, relationship_coverage_policy text
);
CREATE TABLE public.analysis_preflights (
    id uuid PRIMARY KEY, user_id uuid, consumed_request_id uuid, admission_selected_plan_id text,
    status text, pii_scrubbed_at timestamptz, target_instagram_id text
);
CREATE TABLE public.earlybird_webhook_events (
    order_id uuid, payment_id text, product_id text, amount_krw integer,
    event_type text, disposition text, refunded_at timestamptz, refund_amount_krw integer
);
CREATE TABLE public.analysis_v2_relationship_sides (
    request_id uuid, side text, declared_count int, collected_count int,
    relationship_coverage_policy text, input_hash text, result_hash text,
    PRIMARY KEY(request_id, side)
);
CREATE TABLE public.analysis_v2_result_summaries (
    request_id uuid PRIMARY KEY, plan_id text, following_declared int, following_collected int,
    relationship_coverage_policy text
);
CREATE TABLE public.paid_result_email_outbox (order_id uuid);
CREATE TABLE public.analysis_pipeline_jobs (request_id uuid, status text, lease_token uuid);
CREATE FUNCTION public.analysis_v2_basic_0251_coverage_exception(p_request uuid)
RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.analysis_v2_relationship_side_json(p_side public.analysis_v2_relationship_sides)
RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.analysis_v2_relationship_coverage_policy_json(p_side.relationship_coverage_policy)
        || CASE WHEN public.analysis_v2_basic_0251_coverage_exception(p_side.request_id)
            THEN '{"paidBasic0251RetainedPair":true}'::jsonb ELSE '{}'::jsonb END;
$$;
CREATE FUNCTION public.analysis_v2_result_summary_json(p_summary public.analysis_v2_result_summaries)
RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.analysis_v2_relationship_coverage_policy_json(p_summary.relationship_coverage_policy)
        || CASE WHEN (
              (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected)=('basic',357,356)
            ) THEN '{"coverageWaiver":"one_follower_shortfall"}'::jsonb ELSE '{}'::jsonb END;
$$;
`;

const key = (family: number, index: number) => `00000000-0000-4000-8000-${(100 * family + index).toString().padStart(12, '0')}`;

it('pins current and later paid recoveries while keeping protected requests and source hashes', async () => {
    const db = new PGlite();
    try {
        const previous = migrations('20261205033037_apply_paid_relationship_coverage_policy.sql');
        const start = previous.indexOf('CREATE FUNCTION public.pin_original_paid_relationship_coverage_policy()');
        const end = previous.indexOf('ALTER TABLE public.analysis_v2_relationship_sides', start);
        // Install the actual prior trigger and policy helpers before fixture JSON routines resolve them.
        const jsonFixture = fixture.indexOf('CREATE FUNCTION public.analysis_v2_basic_0251_coverage_exception');
        await db.exec(fixture.slice(0, jsonFixture));
        await db.exec(previous.slice(start, end));
        await db.exec(fixture.slice(jsonFixture));
        await db.exec(`
            INSERT INTO public.paid_relationship_coverage_rollout VALUES (true, now()-interval '1 day');
            INSERT INTO public.users VALUES ('${key(1, 1)}', 'active'), ('${key(1, 2)}', 'retired');
            INSERT INTO auth.users VALUES ('${key(1, 1)}', NULL), ('${key(1, 2)}', now());
        `);
        for (let index = 1; index <= 9; index += 1) {
            const owner = key(1, index === 4 ? 2 : 1);
            const request = key(2, index);
            const order = key(3, index);
            const preflight = key(4, index);
            await db.exec(`
                INSERT INTO public.earlybird_orders VALUES (
                    '${order}', '${owner}', '${preflight}', 'standard', 'example',
                    now()-interval '3 days', now(), 'pay${index}',
                    '${index === 7 || index === 8 ? 'paid' : 'analysis_in_progress'}',
                    ${index === 7 || index === 8 ? 'NULL' : `'${request}'`},
                    false, 6900, 6900, 'product', 'product'
                );
                INSERT INTO public.earlybird_webhook_events VALUES
                    ('${order}', 'pay${index}', 'product', 6900, 'payment.completed', 'accepted', NULL, NULL);
            `);
            if (index === 7) continue;
            await db.exec(`
                INSERT INTO public.analysis_requests VALUES (
                    '${request}', '${owner}', '${preflight}', 'earlybird:${order}',
                    'v2', 'production', 'standard', '${index === 9 ? 'wrong.example' : 'example'}',
                    '${index === 5 ? 'processing' : 'failed'}', NULL
                );
            `);
            if (index === 1 || index === 8 || index === 9) {
                await db.exec(`
                    INSERT INTO public.analysis_preflights VALUES
                        ('${preflight}', '${owner}', '${request}', 'standard', 'consumed', now(),
                         'retained.' || substr(replace('${preflight}', '-', ''), 1, 20));
                    UPDATE public.analysis_requests
                    SET target_instagram_id = 'retained.' || substr(replace(id::text, '-', ''), 1, 20)
                    WHERE id = '${request}' AND ${index !== 9};
                `);
            }
            if (index === 8) {
                await db.exec(`
                    UPDATE public.earlybird_orders SET preflight_id = '${key(4, 12)}' WHERE id = '${order}';
                `);
            }
            if (index === 8) continue;
            await db.exec(`
                INSERT INTO public.earlybird_fulfillments VALUES (
                    '${order}', '${request}', '${index === 5 ? 'analysis_in_progress' : 'manual_review'}', NULL, NULL, NULL
                );
                INSERT INTO public.analysis_v2_relationship_sides VALUES (
                    '${request}', 'followers', ${index === 6 ? '1200, 1188' : '428, 426'}, NULL,
                    'input-unchanged', 'result-unchanged'
                );
            `);
        }
        await db.exec(`
            INSERT INTO public.earlybird_webhook_events VALUES
                ('${key(3, 2)}', 'pay2', 'product', 6900, 'payment.refunded', 'accepted', now(), 6900);
            INSERT INTO public.analysis_v2_result_summaries VALUES ('${key(2, 3)}', 'standard', 357, 353, NULL);
            INSERT INTO public.analysis_pipeline_jobs VALUES ('${key(2, 5)}', 'processing', '${key(5, 1)}');
        `);
        await db.exec(migrations('20261205051000_apply_relationship_coverage_to_unpublished_paid_orders.sql'));
        const promoted = await db.query(`
            SELECT request.relationship_coverage_policy AS policy, side.relationship_coverage_policy AS side_policy,
                   side.input_hash, side.result_hash, paid.status AS order_status, fulfillment.status AS fulfillment_status
            FROM public.analysis_requests request
            JOIN public.analysis_v2_relationship_sides side ON side.request_id = request.id
            JOIN public.earlybird_orders paid ON paid.result_request_id = request.id
            JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id = paid.id
            ORDER BY paid.id
        `);
        expect(promoted.rows).toEqual(Array.from({ length: 7 }, (_, index) => ({
            policy: index === 0 || index === 5 ? 'allow_missing_10_v1' : null,
            side_policy: index === 0 ? 'allow_missing_10_v1' : null,
            input_hash: 'input-unchanged', result_hash: 'result-unchanged', order_status: 'analysis_in_progress',
            fulfillment_status: index === 4 ? 'analysis_in_progress' : 'manual_review',
        })));
        const cases = await db.query(`
            SELECT public.apply_unpublished_paid_relationship_coverage('${key(2, 1)}') AS repeat,
                   public.apply_unpublished_paid_relationship_coverage('${key(2, 6)}') AS insufficient,
                   has_function_privilege('anon', 'public.apply_unpublished_paid_relationship_coverage(uuid)', 'EXECUTE') AS anon,
                   public.analysis_v2_relationship_side_json(relationship_side) AS side_json
            FROM public.analysis_v2_relationship_sides relationship_side WHERE relationship_side.request_id = '${key(2, 1)}'
        `);
        expect(cases.rows).toEqual([{
            repeat: false, insufficient: false, anon: false, side_json: { relationshipCoveragePolicy: 'allow_missing_10_v1' },
        }]);
        await db.exec(`
            INSERT INTO public.analysis_requests VALUES
                ('${key(2, 7)}', '${key(1, 1)}', '${key(4, 7)}', 'earlybird:${key(3, 7)}',
                 'v2', 'production', 'standard', 'example', 'pending', NULL),
                ('${key(2, 12)}', '${key(1, 1)}', '${key(4, 12)}', 'earlybird:${key(3, 8)}.r1',
                 'v2', 'production', 'standard', 'example', 'pending', NULL);
        `);
        expect((await db.query(`
            SELECT relationship_coverage_policy AS policy FROM public.analysis_requests
            WHERE id IN ('${key(2, 7)}', '${key(2, 12)}') ORDER BY id
        `)).rows).toEqual([{ policy: 'allow_missing_10_v1' }, { policy: 'allow_missing_10_v1' }]);
    } finally {
        await db.close();
    }
});
