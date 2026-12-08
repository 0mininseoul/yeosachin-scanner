import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PGlite, type Results } from '@electric-sql/pglite';

const migrationsDirectory = new URL('../../supabase/migrations/', import.meta.url);
const budgetMigration = readFileSync(new URL(
    '20260902090000_add_vertex_ai_cost_budget_reservations.sql',
    migrationsDirectory,
), 'utf8');
const fenceMigration = readFileSync(new URL(
    '20260902091000_add_vertex_ai_cost_policy_fences.sql',
    migrationsDirectory,
), 'utf8');
const budgetDenialMigration = readFileSync(new URL(
    '20261126100004_classify_open_vertex_budget_reservations.sql', migrationsDirectory,
), 'utf8');
const paidDayHeadroomMigration = readFileSync(new URL(
    '20261208110000_paid_orders_bring_daily_ai_headroom.sql', migrationsDirectory,
), 'utf8');
const providerKeyAlertMigration = readFileSync(new URL(
    '20261208115000_alert_on_ai_provider_key_balance.sql', migrationsDirectory,
), 'utf8');

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID_V24 = '55555555-5555-4555-8555-555555555555';
const CLAIM_TOKEN = '22222222-2222-4222-8222-222222222222';
const TEST_MODEL = 'gemini-3.1-flash-lite';
const ESTIMATE = 0.00175;

/**
 * This is deliberately a small representative of the current production definitions. The test
 * applies both migrations to a real PostgreSQL-compatible engine, rather than asserting SQL
 * substrings only; the fence migration must discover and rewrite these live definitions.
 */
const currentDefinitions = `
CREATE SCHEMA extensions;
CREATE FUNCTION extensions.gen_random_uuid()
RETURNS UUID
LANGUAGE sql VOLATILE
AS $$
    SELECT (
        substr(md5(random()::text || clock_timestamp()::text), 1, 8) || '-' ||
        substr(md5(random()::text || clock_timestamp()::text), 9, 4) || '-4' ||
        substr(md5(random()::text || clock_timestamp()::text), 14, 3) || '-8' ||
        substr(md5(random()::text || clock_timestamp()::text), 18, 3) || '-' ||
        substr(md5(random()::text || clock_timestamp()::text), 21, 12)
    )::uuid
$$;
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;

CREATE TABLE public.earlybird_orders (
    id UUID PRIMARY KEY,
    result_request_id UUID
);

CREATE TABLE public.analysis_v2_candidate_feature_rows (
    id UUID PRIMARY KEY,
    ai_stage_policy TEXT NOT NULL,
    classification_policy TEXT NOT NULL,
    CONSTRAINT analysis_v2_candidate_feature_pre_feature_admission_check CHECK (
        ai_stage_policy = ANY (ARRAY['ai-stage-policy-v2.11'])
    ),
    CONSTRAINT analysis_v2_candidate_feature_classification_check CHECK (
        classification_policy = ANY (ARRAY['ai-stage-policy-v2.11'])
    )
);

CREATE TABLE public.test_v2_policy_requests (
    id UUID PRIMARY KEY,
    policy_versions_snapshot JSONB NOT NULL
);

CREATE FUNCTION public.analysis_v2_checkpoint_candidate_features_complete(
    p_request_id UUID,
    p_job_key TEXT,
    p_claim_token UUID,
    p_input_hash TEXT,
    p_expected_count INTEGER,
    p_completed_count INTEGER,
    p_features JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
BEGIN
    IF p_features->>'aiStage' IN ('ai-stage-policy-v2.11') THEN
        RETURN TRUE;
    END IF;
    RETURN FALSE;
END;
$$;

CREATE FUNCTION public.claim_analysis_v2_scheduler_operation(
    p_request_id UUID,
    p_job_key TEXT,
    p_claim_token UUID,
    p_input_hash TEXT,
    p_operation_kind TEXT,
    p_operation_id UUID,
    p_attempt INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
    v_request RECORD;
BEGIN
    SELECT policy_versions_snapshot INTO v_request
      FROM public.test_v2_policy_requests WHERE id = p_request_id;
    IF v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.5', 'aiStage', 'ai-stage-policy-v2.11', 'scheduler', 'ai-scheduler-v1') THEN
        RETURN TRUE;
    END IF;
    RETURN FALSE;
END;
$$;

CREATE FUNCTION public.acquire_analysis_v2_scheduler_gemini_lease_v1(
    p_request_id UUID,
    p_job_key TEXT,
    p_operation_key TEXT,
    p_input_hash TEXT,
    p_attempt INTEGER,
    p_claim_token UUID,
    p_lease_seconds INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
    v_request RECORD;
BEGIN
    SELECT policy_versions_snapshot INTO v_request
      FROM public.test_v2_policy_requests WHERE id = p_request_id;
    IF FALSE OR v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.5', 'aiStage', 'ai-stage-policy-v2.11', 'scheduler', 'ai-scheduler-v1') THEN
        RETURN TRUE;
    END IF;
    RETURN FALSE;
END;
$$;

CREATE FUNCTION public.analysis_v2_apply_v211_summary_tone(p_request_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
    request RECORD;
BEGIN
    SELECT policy_versions_snapshot INTO request
      FROM public.test_v2_policy_requests WHERE id = p_request_id;
    IF TRUE AND request.policy_versions_snapshot->>'aiStage' = 'ai-stage-policy-v2.11' THEN
        RETURN TRUE;
    END IF;
    RETURN FALSE;
END;
$$;
`;

const v212Snapshot = {
    pipeline: 'v2',
    risk: 'risk-policy-v2.5',
    aiStage: 'ai-stage-policy-v2.12',
    scheduler: 'ai-scheduler-v1',
};
const v212RiskV24Snapshot = {
    ...v212Snapshot,
    risk: 'risk-policy-v2.4',
};

let db: PGlite;

async function query<T>(sql: string, params: unknown[] = []): Promise<Results<T>> {
    return db.query<T>(sql, params);
}

async function asService<T>(sql: string, params: unknown[] = []): Promise<Results<T>> {
    await db.exec('SET ROLE service_role');
    try {
        return await query<T>(sql, params);
    } finally {
        await db.exec('RESET ROLE');
    }
}

interface ReservationRow {
    reservation_id: string;
    reservation_key: string;
    run_id: string;
    order_id: string;
    day_key: string | Date;
    estimated_cost_usd: number;
    actual_cost_usd: number | null;
}

function dayKeyValue(value: string | Date): string {
    return value instanceof Date ? value.toISOString().slice(0, 10) : value;
}

async function reserve(
    reservationKey: string,
    options: {
        runId?: string;
        orderId?: string;
        operationKey?: string;
        dayKey?: string | null;
        estimatedCost?: number;
        perRun?: number;
        perOrder?: number;
        daily?: number;
    } = {},
): Promise<ReservationRow> {
    const result = await asService<ReservationRow>(
        `SELECT * FROM public.reserve_vertex_ai_budget(
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15
        )`,
        [
            reservationKey,
            options.runId ?? `run-${reservationKey}`,
            options.orderId ?? `order-${reservationKey}`,
            options.operationKey ?? 'operation-1',
            1,
            'default',
            TEST_MODEL,
            'global',
            1_000,
            1_000,
            options.estimatedCost ?? ESTIMATE,
            options.dayKey ?? null,
            options.perRun ?? 1,
            options.perOrder ?? 2,
            options.daily ?? 3,
        ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('VERTEX_AI_PGLITE_RESERVATION_MISSING');
    return row;
}

describe('Vertex AI cost migrations in PGlite', () => {
    beforeAll(async () => {
        db = await PGlite.create();
        await db.exec(currentDefinitions);
        await db.exec(budgetMigration);
        await db.exec(budgetDenialMigration);
        await db.exec(fenceMigration);
        await db.exec(`ALTER TABLE public.earlybird_orders
            ADD COLUMN paid_at TIMESTAMPTZ,
            ADD COLUMN actual_amount_krw INTEGER,
            ADD COLUMN status TEXT NOT NULL DEFAULT 'paid'`);
        await db.exec(paidDayHeadroomMigration);
        await db.exec(providerKeyAlertMigration);
        await query(
            `INSERT INTO public.test_v2_policy_requests(id, policy_versions_snapshot)
             VALUES ($1, $2::jsonb), ($3, $4::jsonb)`,
            [
                REQUEST_ID,
                JSON.stringify(v212Snapshot),
                REQUEST_ID_V24,
                JSON.stringify(v212RiskV24Snapshot),
            ],
        );
    }, 30_000);

    afterAll(async () => {
        await db?.close();
    });

    it('defers only open holds at the original limits and settles the retried operation once', async () => {
        const c = { runId: 'six-run', orderId: 'six-order', dayKey: '1998-11-01', perRun: 2, perOrder: 5, daily: 100 };
        const settle = async (row: ReservationRow, actual: number | null) => asService(
            'SELECT * FROM public.settle_vertex_ai_budget($1,$2,$3)', [row.reservation_key, row.reservation_id, actual],
        );
        const base = await reserve('six-base', { ...c, estimatedCost: 0.1 });
        await settle(base, 0.05);
        const holds: ReservationRow[] = [];
        for (let i = 0; i < 30; i++) holds.push(await reserve('six-held-' + i, { ...c, estimatedCost: 0.065 }));
        const next = () => reserve('six-next', { ...c, estimatedCost: 0.065 });
        const denied = await next().then(() => null, (error: {code: string; hint?: string; detail: string}) => error);
        expect(denied).toMatchObject({ code: 'P0001', hint: 'VERTEX_AI_BUDGET_CAPACITY_PENDING' });
        expect(JSON.parse(denied!.detail)).toEqual({
            scope: 'run', limitUsd: 2, settledUsd: 0.05, freshReservedUsd: 1.95, staleReservedUsd: 0, requestedUsd: 0.065,
        });
        const count = async () => (await query<{n: number}>(
            "SELECT count(*)::int AS n FROM public.vertex_ai_budget_reservations WHERE reservation_key='six-next'",
        )).rows[0].n;
        expect(await count()).toBe(0);
        await settle(holds[0], null);
        await expect(next()).rejects.toMatchObject({ hint: 'VERTEX_AI_BUDGET_CAPACITY_PENDING' });
        await settle(holds[1], 0.000126);
        await asService('SELECT public.cancel_vertex_ai_budget($1,$2)', [holds[2].reservation_key, holds[2].reservation_id]);
        const granted = await next();
        expect((await next()).reservation_id).toBe(granted.reservation_id);
        await settle(granted, 0.000126);
        expect(Number((await next()).actual_cost_usd)).toBe(0.000126);
        expect(await count()).toBe(1);
    });

    it.each(['order', 'day'] as const)('gives a hard %s limit priority over a temporarily blocked run', async scope => {
        const c = { runId: 'cross-' + scope, orderId: 'cross-order-' + scope, dayKey: scope === 'order' ? '1998-11-02' : '1998-11-03',
            perRun: 2, perOrder: scope === 'order' ? 2 : 5, daily: scope === 'day' ? 2 : 100 };
        const other = await reserve('settled-' + scope, { ...c, runId: 'different-' + scope, estimatedCost: 1.9 });
        await asService('SELECT * FROM public.settle_vertex_ai_budget($1,$2,$3)', [other.reservation_key, other.reservation_id, null]);
        const first = await reserve('fresh-' + scope, { ...c, estimatedCost: 1.9, perOrder: 10, daily: 100 });
        await expect(reserve('again-' + scope, { ...c, estimatedCost: 0.2 })).rejects.toMatchObject({
            code: 'P0001', message: 'VERTEX_AI_BUDGET_EXCEEDED:run:' + c.runId, hint: undefined,
        });
        expect((await reserve('fresh-' + scope, { ...c, estimatedCost: 1.9 })).reservation_id).toBe(first.reservation_id);
    });

    it.each(['old', 'future'] as const)('keeps %s open reservations charged without rescheduling indefinitely', async when => {
        const c = { runId: 'expired-' + when, dayKey: '1998-11-04', perRun: 2, daily: 100 };
        const held = await reserve('age-' + when, { ...c, estimatedCost: 1.99 });
        const interval = when === 'old' ? '-241 seconds' : '1 hour';
        await query(`UPDATE public.vertex_ai_budget_reservations SET created_at=clock_timestamp()+$2::interval,
            updated_at=clock_timestamp()+$2::interval WHERE reservation_id=$1`, [held.reservation_id, interval]);
        const failure = await reserve('age-next-' + when, { ...c, estimatedCost: 0.02 })
            .then(() => null, (error: {hint?: string; detail: string}) => error);
        expect(failure?.hint).toBeUndefined();
        expect(JSON.parse(failure!.detail)).toMatchObject({ freshReservedUsd: 0, staleReservedUsd: 1.99 });
        expect((await asService<{ allowed: boolean }>(
            "SELECT has_function_privilege(current_user,'public.vertex_ai_budget_denial_detail_v1(text,text,text,date,numeric,numeric,numeric,numeric)','EXECUTE') AS allowed",
        )).rows[0].allowed).toBe(false);
    });

    it('applies both migrations and exercises ACL/RLS plus dynamic v2.12 fence rewrites', async () => {
        const relation = await query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
            `SELECT relrowsecurity, relforcerowsecurity
               FROM pg_catalog.pg_class
              WHERE oid = 'public.vertex_ai_budget_reservations'::pg_catalog.regclass`,
        );
        expect(relation.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

        for (const role of ['anon', 'authenticated', 'service_role'] as const) {
            await db.exec(`SET ROLE ${role}`);
            try {
                await expect(query('SELECT * FROM public.vertex_ai_budget_reservations'))
                    .rejects.toThrow(/permission denied/i);
            } finally {
                await db.exec('RESET ROLE');
            }
        }

        const constraints = await query<{ conname: string; definition: string }>(
            `SELECT conname, pg_catalog.pg_get_constraintdef(oid, TRUE) AS definition
               FROM pg_catalog.pg_constraint
              WHERE conrelid = 'public.analysis_v2_candidate_feature_rows'::pg_catalog.regclass
                AND conname IN (
                    'analysis_v2_candidate_feature_pre_feature_admission_check',
                    'analysis_v2_candidate_feature_classification_check'
                )
              ORDER BY conname`,
        );
        expect(constraints.rows).toHaveLength(2);
        expect(constraints.rows.every(row => row.definition.includes('ai-stage-policy-v2.12')))
            .toBe(true);
        await query(
            `INSERT INTO public.analysis_v2_candidate_feature_rows(
                id, ai_stage_policy, classification_policy
            ) VALUES ($1, 'ai-stage-policy-v2.12', 'ai-stage-policy-v2.12')`,
            ['33333333-3333-4333-8333-333333333333'],
        );

        for (const [requestId, snapshot] of [
            [REQUEST_ID, v212Snapshot],
            [REQUEST_ID_V24, v212RiskV24Snapshot],
        ] as const) {
            expect((await query<{ admitted: boolean }>(
                `SELECT public.analysis_v2_checkpoint_candidate_features_complete(
                    $1, 'job', $2, 'hash', 1, 1, $3::jsonb
                ) AS admitted`,
                [requestId, CLAIM_TOKEN, JSON.stringify(snapshot)],
            )).rows[0]?.admitted).toBe(true);
            expect((await query<{ admitted: boolean }>(
                `SELECT public.claim_analysis_v2_scheduler_operation(
                    $1, 'job', $2, 'hash', 'stage', $3, 1
                ) AS admitted`,
                [requestId, CLAIM_TOKEN, '44444444-4444-4444-8444-444444444444'],
            )).rows[0]?.admitted).toBe(true);
            expect((await query<{ admitted: boolean }>(
                `SELECT public.acquire_analysis_v2_scheduler_gemini_lease_v1(
                    $1, 'job', 'operation', 'hash', 1, $2, 240
                ) AS admitted`,
                [requestId, CLAIM_TOKEN],
            )).rows[0]?.admitted).toBe(true);
            expect((await query<{ admitted: boolean }>(
                'SELECT public.analysis_v2_apply_v211_summary_tone($1) AS admitted',
                [requestId],
            )).rows[0]?.admitted).toBe(true);
        }
    });

    it('atomically admits only one concurrent reservation under a shared limit', async () => {
        await db.exec('SET ROLE service_role');
        const attempts = await Promise.allSettled([
            query<ReservationRow>(
                `SELECT * FROM public.reserve_vertex_ai_budget(
                    $1,$2,$3,'operation-a',1,'default',$4,'global',1000,1000,$5,NULL,$6,$7,$8
                )`,
                ['atomic-a', 'atomic-run', 'atomic-order', TEST_MODEL, ESTIMATE, ESTIMATE, 2, ESTIMATE],
            ),
            query<ReservationRow>(
                `SELECT * FROM public.reserve_vertex_ai_budget(
                    $1,$2,$3,'operation-b',1,'default',$4,'global',1000,1000,$5,NULL,$6,$7,$8
                )`,
                ['atomic-b', 'atomic-run', 'atomic-order', TEST_MODEL, ESTIMATE, ESTIMATE, 2, ESTIMATE],
            ),
        ]);
        await db.exec('RESET ROLE');

        expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toHaveLength(1);
        expect(attempts.filter(attempt => attempt.status === 'rejected')).toHaveLength(1);
        const rejection = attempts.find(attempt => attempt.status === 'rejected');
        expect(rejection?.status === 'rejected' && String(rejection.reason)).toContain(
            'VERTEX_AI_BUDGET_EXCEEDED',
        );
    });

    it('settles usage, preserves reserved/settled identity across UTC-day recovery, and re-admits cancelled work', async () => {
        const reserved = await reserve('cross-day-reserved', { dayKey: '2000-01-01' });
        const recoveredReserved = await reserve('cross-day-reserved', { dayKey: null });
        expect(recoveredReserved.reservation_id).toBe(reserved.reservation_id);
        expect(dayKeyValue(recoveredReserved.day_key)).toBe('2000-01-01');

        const settled = await reserve('cross-day-settled', { dayKey: '2000-01-01' });
        const settledResult = await asService<ReservationRow>(
            'SELECT * FROM public.settle_vertex_ai_budget($1,$2,$3)',
            [settled.reservation_key, settled.reservation_id, 0.001],
        );
        expect(settledResult.rows[0]?.actual_cost_usd).toBe('0.001000000000');

        const recoveredSettled = await reserve('cross-day-settled', { dayKey: null });
        expect(recoveredSettled.reservation_id).toBe(settled.reservation_id);
        expect(dayKeyValue(recoveredSettled.day_key)).toBe('2000-01-01');

        const cancelled = await reserve('cross-day-cancelled', { dayKey: '2000-01-01' });
        await asService(
            'SELECT public.cancel_vertex_ai_budget($1,$2)',
            [cancelled.reservation_key, cancelled.reservation_id],
        );
        const retried = await reserve('cross-day-cancelled', { dayKey: null });
        expect(retried.reservation_id).not.toBe(cancelled.reservation_id);
        expect(dayKeyValue(retried.day_key)).not.toBe('2000-01-01');
    });

    describe('paid orders bring their own daily headroom', () => {
        const PAID_1 = 'aaaaaaaa-0000-4000-8000-000000000001';
        const PAID_2 = 'aaaaaaaa-0000-4000-8000-000000000002';
        const COUPON = 'aaaaaaaa-0000-4000-8000-000000000003';
        const REFUNDED = 'aaaaaaaa-0000-4000-8000-000000000004';
        type BudgetError = { code: string; message: string; hint?: string; detail: string };

        const setPolicy = (patch: string) => query(`UPDATE public.vertex_ai_budget_day_policy SET ${patch}`);
        const settle = async (row: ReservationRow, actual: number | null) => asService(
            'SELECT * FROM public.settle_vertex_ai_budget($1,$2,$3)', [row.reservation_key, row.reservation_id, actual],
        );
        const denial = (promise: Promise<unknown>) => promise.then(
            () => { throw new Error('expected a day denial'); },
            (error: BudgetError) => error,
        );

        beforeAll(async () => {
            await query(`INSERT INTO public.earlybird_orders (id, paid_at, actual_amount_krw, status) VALUES
                ($1, now(), 3900, 'analysis_in_progress'), ($2, now(), 6900, 'completed'),
                ($3, now(), 0, 'analysis_in_progress'), ($4, now(), 3900, 'refunded')`,
            [PAID_1, PAID_2, COUPON, REFUNDED]);
        });

        afterEach(async () => {
            await setPolicy('enabled = true, paid_order_allowance_usd = 5, hard_ceiling_usd = 1000, warn_ratio = 0.8');
        });

        it('lets each paid order add its allowance while free spend keeps the base limit on its own', async () => {
            await setPolicy('paid_order_allowance_usd = 0.5, hard_ceiling_usd = 10');
            const day = { dayKey: '1999-02-01', daily: 1, perRun: 2, perOrder: 2 };
            await settle(await reserve('pd-free-a', { ...day, estimatedCost: 0.9 }), 0.9);
            // Past the base limit of 1: one paid order may spend up to 1 + 1 x 0.5.
            await settle(await reserve('pd-paid1-a', { ...day, orderId: PAID_1, estimatedCost: 0.5 }), 0.5);
            const volume = await denial(reserve('pd-paid1-b', { ...day, orderId: PAID_1, estimatedCost: 0.2 }));
            expect(volume).toMatchObject({ code: 'P0001', message: 'VERTEX_AI_BUDGET_EXCEEDED:day:1999-02-01', hint: undefined });
            expect(JSON.parse(volume.detail)).toEqual({
                scope: 'day', pool: 'paid', binding: 'paid_volume', limitUsd: 1.5, paidOrders: 1,
                settledUsd: 1.4, staleReservedUsd: 0, freshReservedUsd: 0, requestedUsd: 0.2,
            });
            // A second paid order brings its own allowance.
            await reserve('pd-paid2-a', { ...day, orderId: PAID_2, estimatedCost: 0.2 });
            // Free spend is 0.9 of its own base limit 1, whatever paid orders spent.
            const free = await denial(reserve('pd-free-b', { ...day, estimatedCost: 0.2 }));
            expect(JSON.parse(free.detail)).toMatchObject({ pool: 'free', binding: 'base', limitUsd: 1, settledUsd: 0.9 });
            await reserve('pd-free-c', { ...day, estimatedCost: 0.1 });
            // Coupon and refunded orders are not paid spend.
            for (const orderId of [COUPON, REFUNDED]) {
                const refused = await denial(reserve('pd-unpaid-' + orderId.slice(-1), { ...day, orderId, estimatedCost: 0.05 }));
                expect(JSON.parse(refused.detail)).toMatchObject({ pool: 'free', binding: 'base' });
            }
        });

        it('waits on a fresh paid hold and stops every pool at the hard ceiling', async () => {
            await setPolicy('hard_ceiling_usd = 1.2');
            const day = { dayKey: '1999-02-02', daily: 1, perRun: 2, perOrder: 2 };
            const first = await reserve('hc-paid1-a', { ...day, orderId: PAID_1, estimatedCost: 1 });
            const second = await reserve('hc-paid1-b', { ...day, orderId: PAID_1, estimatedCost: 0.15 });
            const pending = await denial(reserve('hc-paid1-c', { ...day, orderId: PAID_1, estimatedCost: 0.1 }));
            expect(pending.hint).toBe('VERTEX_AI_BUDGET_CAPACITY_PENDING');
            expect(JSON.parse(pending.detail)).toMatchObject({ pool: 'paid', binding: 'hard_ceiling', limitUsd: 1.2 });
            await settle(first, 1);
            await settle(second, 0.15);
            const hard = await denial(reserve('hc-paid1-c', { ...day, orderId: PAID_1, estimatedCost: 0.1 }));
            expect(hard.hint).toBeUndefined();
            await reserve('hc-free-a', { ...day, estimatedCost: 0.01 });
            const free = await denial(reserve('hc-free-b', { ...day, estimatedCost: 0.1 }));
            expect(JSON.parse(free.detail)).toMatchObject({ pool: 'free', binding: 'hard_ceiling', limitUsd: 1.2 });
        });

        it('keeps a run overrun on its own fresh hold retryable while a paid day is past the base limit', async () => {
            await setPolicy('paid_order_allowance_usd = 0.5, hard_ceiling_usd = 10');
            const day = { dayKey: '1999-02-04', daily: 1, perRun: 0.6, perOrder: 100, runId: 'rp-run', orderId: PAID_1 };
            await settle(await reserve('rp-free-a', { ...day, runId: 'rp-free-run', orderId: undefined, perRun: 2, estimatedCost: 0.9 }), 0.9);
            // Day total 1.3 is past the base limit 1 but inside the paid limit 1 + 1 x 0.5.
            const held = await reserve('rp-paid1-a', { ...day, estimatedCost: 0.4 });
            const retry = { ...day, estimatedCost: 0.3 };
            const pending = await denial(reserve('rp-paid1-b', retry));
            expect(pending.message).toMatch(/^VERTEX_AI_BUDGET_EXCEEDED:run:/);
            expect(pending.hint).toBe('VERTEX_AI_BUDGET_CAPACITY_PENDING');
            // With the policy off the day is past its single shared limit, so the overrun is final.
            await setPolicy('enabled = false');
            expect((await denial(reserve('rp-paid1-b', retry))).hint).toBeUndefined();
            await setPolicy('enabled = true');
            await settle(held, 0.25);
            await expect(reserve('rp-paid1-b', retry)).resolves.toMatchObject({ reservation_key: 'rp-paid1-b' });
        });

        it('restores the single shared limit when the policy is switched off', async () => {
            await setPolicy('enabled = false');
            const day = { dayKey: '1999-02-03', daily: 1, perRun: 2, perOrder: 100 };
            await reserve('off-free-a', { ...day, estimatedCost: 0.6 });
            const refused = await denial(reserve('off-paid1-a', { ...day, orderId: PAID_1, estimatedCost: 0.5 }));
            expect(JSON.parse(refused.detail)).toMatchObject({ pool: 'shared', binding: 'base', limitUsd: 1 });
        });

        it('queues one alert per budget day and level and keeps the policy private', async () => {
            const claim = async () => (await asService<{ level: string; spent_usd: string; paid_orders: number }>(
                'SELECT level, spent_usd, paid_orders FROM public.claim_vertex_ai_budget_alerts_v1(5)',
            )).rows;
            const today = { dayKey: null, daily: 100, perRun: 100, perOrder: 100 };
            await setPolicy('paid_order_allowance_usd = 0.05, hard_ceiling_usd = 100');
            const orders = Array.from({ length: 10 }, (_, index) =>
                `bbbbbbbb-0000-4000-8000-${String(index).padStart(12, '0')}`);
            for (const orderId of orders) {
                await query(`INSERT INTO public.earlybird_orders (id, paid_at, actual_amount_krw, status)
                    VALUES ($1, now(), 3900, 'analysis_in_progress')`, [orderId]);
                await reserve('alert-' + orderId.slice(-2), { ...today, orderId, estimatedCost: 0.045 });
            }
            expect((await claim()).map(row => [row.level, row.paid_orders])).toEqual([['paid_average', 10]]);
            await setPolicy('paid_order_allowance_usd = 0.05, hard_ceiling_usd = 0.45');
            expect((await claim()).map(row => row.level).sort()).toEqual(['ceiling', 'warn']);
            expect(await claim()).toEqual([]);
            const privileges = await asService<{ policy: boolean; decision: boolean; claim: boolean }>(
                `SELECT has_table_privilege(current_user, 'public.vertex_ai_budget_day_policy', 'SELECT') AS policy,
                        has_function_privilege(current_user,
                            'public.vertex_ai_budget_day_decision_v1(text,date,numeric,numeric,numeric)', 'EXECUTE') AS decision,
                        has_function_privilege(current_user, 'public.claim_vertex_ai_budget_alerts_v1(integer)', 'EXECUTE') AS claim`,
            );
            expect(privileges.rows[0]).toEqual({ policy: false, decision: false, claim: true });
        });

        it('queues OpenRouter key floor, low-balance and expiry alerts once per day, level and key', async () => {
            const record = async (keyRef: string, remaining: number | null, expiresAt: string | null = null, today = 3.5) => (
                await asService<{ levels: string[] }>(
                    'SELECT public.record_ai_provider_key_status_v1($1, 134, $2, $3, $4) AS levels',
                    [keyRef, remaining, today, expiresAt],
                )
            ).rows[0].levels;
            type KeyRow = {
                id: string; claim_token: string; level: string; key_ref: string; key_remaining_usd: number | null;
                key_recent_daily_usd: number | null; key_expires_at: Date | null;
            };
            const claimKeys = async () => (await asService<KeyRow>(
                `SELECT id, claim_token, level, key_ref, key_remaining_usd::float8 AS key_remaining_usd,
                        key_recent_daily_usd::float8 AS key_recent_daily_usd, key_expires_at
                   FROM public.claim_vertex_ai_budget_alerts_v2(10) WHERE level LIKE 'key\\_%'`,
            )).rows.map(row => [row.level, row.key_ref, row.key_remaining_usd, row.key_recent_daily_usd,
                row.key_expires_at !== null, row.id, row.claim_token] as const);
            const complete = (id: string, token: string, outcome: 'sent' | 'retry') => asService(
                'SELECT public.complete_vertex_ai_budget_alert_v1($1, $2, $3, NULL, 900)', [id, token, outcome],
            );
            const outbox = async () => (await query<{ row: string }>(
                `SELECT concat_ws(' ', key_ref, level, status, failure_code) AS row
                   FROM public.vertex_ai_budget_alert_outbox WHERE level LIKE 'key\\_%' ORDER BY key_ref, level`,
            )).rows.map(row => row.row);
            // 30 settled yesterday: 10 a day over the last three complete UTC days.
            const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
            await settle(await reserve('key-recent', {
                dayKey: yesterday, daily: 100, perRun: 100, perOrder: 100, estimatedCost: 30,
            }), 30);
            const [keyA, keyB, keyC] = ['aaaaaaaaaaa1', 'bbbbbbbbbbb2', 'ccccccccccc3'];
            const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
            expect(await record(keyA, 100)).toEqual([]);
            expect(await record(keyA, 19)).toEqual(['key_low']);
            expect(await record(keyA, 18)).toEqual([]);
            // The floor replaces the low alert that has not gone out yet.
            expect(await record(keyA, 9)).toEqual(['key_floor']);

            // The deployed worker's v1 claim cannot render key alerts and never takes them.
            expect((await asService<{ level: string }>('SELECT level FROM public.claim_vertex_ai_budget_alerts_v1(10)'))
                .rows.filter(row => row.level.startsWith('key_'))).toEqual([]);
            const floorA = await claimKeys();
            expect(floorA.map(row => row.slice(0, 5))).toEqual([['key_floor', keyA, 9, 10, false]]);
            // Discord asked to retry later. A higher balance (limit raised, or an older reading saved
            // late) drops the waiting alert, and it queues again the same day when the balance falls.
            await complete(floorA[0][5], floorA[0][6], 'retry');
            expect(await outbox()).toEqual([`${keyA} key_floor pending`]);
            expect(await record(keyA, 100)).toEqual([]);
            expect(await outbox()).toEqual([]);
            expect(await record(keyA, 8)).toEqual(['key_floor']);
            // The workers moved to key B: key A's alert is not sent.
            expect(await record(keyB, 100, soon)).toEqual(['key_expiring']);
            expect(await outbox()).toEqual([`${keyB} key_expiring pending`]);

            // An unknown balance never counts as zero and reaches the alert as unknown; the expiry still warns.
            expect(await record(keyC, null, soon)).toEqual(['key_expiring']);
            const expiringC = await claimKeys();
            expect(expiringC.map(row => row.slice(0, 5))).toEqual([['key_expiring', keyC, null, 10, true]]);
            // An alert already handed to the sender is left alone.
            expect(await record('ddddddddddd4', null, null)).toEqual([]);
            expect(await outbox()).toEqual([`${keyC} key_expiring sending`]);
            await complete(expiringC[0][5], expiringC[0][6], 'sent');
            // Spend outside the ledger (the key's own 30 today) sets the burn rate: 40 < 2 x 30.
            expect(await record('eeeeeeeeeee5', 40, null, 30)).toEqual(['key_low']);
            // The same key still below the line keeps its alert waiting, and is not queued twice.
            expect(await record('eeeeeeeeeee5', 39, null, 30)).toEqual([]);
            await expect(asService(
                "SELECT public.record_ai_provider_key_status_v1('sk-or-v1-raw', 1, 1, 1, NULL)",
            )).rejects.toMatchObject({ message: 'AI_PROVIDER_KEY_STATUS_INVALID' });
            expect(await outbox()).toEqual([`${keyC} key_expiring sent`, 'eeeeeeeeeee5 key_low pending']);
            expect((await claimKeys()).map(row => row.slice(0, 5))).toEqual([['key_low', 'eeeeeeeeeee5', 40, 30, false]]);
            const privileges = await query<{ anon: boolean; service: boolean }>(
                `SELECT has_function_privilege('anon',
                            'public.record_ai_provider_key_status_v1(text,numeric,numeric,numeric,timestamptz)', 'EXECUTE') AS anon,
                        has_function_privilege('service_role',
                            'public.record_ai_provider_key_status_v1(text,numeric,numeric,numeric,timestamptz)', 'EXECUTE') AS service`,
            );
            expect(privileges.rows[0]).toEqual({ anon: false, service: true });
        });
    });
});
