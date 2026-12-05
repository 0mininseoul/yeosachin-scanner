import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = (name: string) =>
    readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), 'utf8');

const queue = migration('20261126100000_add_paid_analysis_capacity_queue.sql');
const originalRecoveryPriority = migration('20261203210000_prioritize_dec02_paid_recoveries.sql');
const newPaymentPriority = migration('20261205135000_prioritize_new_paid_analysis.sql');

const sqlBetween = (source: string, start: string, end: string) =>
    source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

const fixture = `
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.earlybird_orders (
    id uuid PRIMARY KEY, user_id uuid, status text, result_request_id uuid,
    preflight_id uuid, plan_id text
);
CREATE TABLE public.analysis_requests (id uuid PRIMARY KEY, user_id uuid, idempotency_key text, status text);
CREATE TABLE public.earlybird_fulfillments (
    order_id uuid PRIMARY KEY, status text, request_id uuid, operator_admitted_at timestamptz,
    capacity_queued_at timestamptz, capacity_acquired_at timestamptz, capacity_waited boolean DEFAULT false,
    capacity_first_started_at timestamptz, capacity_expected_minutes integer,
    lease_token uuid, lease_expires_at timestamptz, next_attempt_at timestamptz DEFAULT '-infinity',
    created_at timestamptz DEFAULT now()
);
CREATE TABLE public.paid_analysis_capacity_policy (
    singleton boolean PRIMARY KEY, max_active integer, expected_basic_max_minutes integer,
    expected_standard_max_minutes integer
);
INSERT INTO public.paid_analysis_capacity_policy VALUES (true, 2, 40, 40);
CREATE TABLE public.paid_analysis_priority_recoveries (order_id uuid PRIMARY KEY, paid_at timestamptz);
CREATE FUNCTION public.paid_analysis_capacity_available_v1(p_limit integer) RETURNS integer
LANGUAGE sql STABLE AS $$
    SELECT p_limit - count(*)::integer FROM public.earlybird_fulfillments
    WHERE capacity_acquired_at IS NOT NULL
$$;
`;

const key = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;

it('ranks first paid analyses ahead of recoveries for estimates, sweeps and slot claims', async () => {
    const db = new PGlite();
    try {
        await db.exec(fixture);
        await db.exec(sqlBetween(queue, 'CREATE FUNCTION public.paid_analysis_capacity_has_room_v1', '-- Only the verified webhook'));
        await db.exec(sqlBetween(queue, 'CREATE FUNCTION public.claim_paid_analysis_capacity_v1', '-- Fence older'));
        await db.exec(sqlBetween(queue, 'CREATE FUNCTION public.list_signed_paid_analysis_admissions_v1', 'CREATE FUNCTION public.recover_signed_paid_analysis_admission_v1'));
        await db.exec(sqlBetween(queue, 'CREATE OR REPLACE FUNCTION public.list_recoverable_earlybird_fulfillments', 'CREATE FUNCTION public.load_paid_analysis_capacity_v1'));
        await db.exec(migration('20261203010000_share_paid_analysis_queue_estimate.sql'));
        await db.exec(sqlBetween(originalRecoveryPriority, 'CREATE VIEW public.due_paid_analysis_queue_v1', 'COMMIT;'));
        await db.exec(`
            INSERT INTO public.earlybird_orders (id, user_id, status, plan_id) VALUES
              ('${key(1)}', '${key(10)}', 'paid', 'basic'), ('${key(2)}', '${key(10)}', 'paid', 'basic'),
              ('${key(3)}', '${key(10)}', 'paid', 'basic'), ('${key(4)}', '${key(10)}', 'paid', 'basic'),
              ('${key(5)}', '${key(10)}', 'analysis_in_progress', 'basic');
            INSERT INTO public.analysis_requests VALUES ('${key(11)}', '${key(10)}', 'earlybird:${key(2)}', 'failed');
            INSERT INTO public.paid_analysis_priority_recoveries VALUES ('${key(1)}', '2026-12-02T18:00+09');
            INSERT INTO public.earlybird_fulfillments
              (order_id, status, capacity_queued_at, capacity_acquired_at, capacity_waited, operator_admitted_at) VALUES
              ('${key(1)}', 'awaiting_operator', '2026-12-02T18:00+09', NULL, true, NULL),
              ('${key(2)}', 'awaiting_operator', '2026-12-02T17:00+09', NULL, true, NULL),
              ('${key(3)}', 'awaiting_operator', now() - interval '2 minutes', NULL, true, NULL),
              ('${key(4)}', 'awaiting_operator', now() - interval '1 minute', NULL, true, NULL),
              ('${key(5)}', 'analysis_in_progress', '2026-12-05T13:30+09', '2026-12-05T13:31+09', false, now());
        `);

        const signed = () => db.query('SELECT order_id FROM public.list_signed_paid_analysis_admissions_v1(10)');
        expect((await signed()).rows[0]).toEqual({ order_id: key(1) });
        await db.exec(newPaymentPriority);
        expect((await signed()).rows).toEqual([3, 4, 1, 2].map(id => ({ order_id: key(id) })));
        expect((await db.query(`
            SELECT public.load_paid_analysis_capacity_v1('${key(1)}', '${key(10)}')
                       -> 'queuePosition' AS recovery_position,
                   public.load_admin_paid_analysis_queue_v1() -> 'peopleAhead' AS projected_ahead
        `)).rows).toEqual([{ recovery_position: 3, projected_ahead: 3 }]);

        await db.exec(`
            UPDATE public.earlybird_fulfillments SET status = 'admission_pending', operator_admitted_at = now()
            WHERE status = 'awaiting_operator';
        `);
        expect((await db.query('SELECT order_id FROM public.list_recoverable_earlybird_fulfillments(10)'))
            .rows).toEqual([{ order_id: key(3) }]);
        const claim = (id: number) => db.query('SELECT public.claim_paid_analysis_capacity_v1($1) AS status', [key(id)]);
        expect((await claim(1)).rows).toEqual([{ status: 'waiting' }]);
        expect((await claim(4)).rows).toEqual([{ status: 'waiting' }]);
        expect((await claim(3)).rows).toEqual([{ status: 'ready' }]);
        expect((await claim(4)).rows).toEqual([{ status: 'waiting' }]);
        expect((await db.query(`
            SELECT capacity_acquired_at = '2026-12-05T13:31+09' AS original_slot_kept
            FROM public.earlybird_fulfillments WHERE order_id = '${key(5)}'
        `)).rows).toEqual([{ original_slot_kept: true }]);
    } finally {
        await db.close();
    }
});
