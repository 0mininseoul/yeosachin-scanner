import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';

const migrations = new URL('../../supabase/migrations/', import.meta.url);
const db = new PGlite();

const schema = `
SET TIME ZONE 'UTC';
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE TABLE users (id uuid PRIMARY KEY, name text, gender text, birthyear text, signup_attribution_label text);
CREATE TABLE earlybird_orders (
    id uuid PRIMARY KEY, user_id uuid, result_request_id uuid, status text, actual_amount_krw integer NOT NULL DEFAULT 4900,
    expected_amount_krw integer, preflight_id uuid, payment_id text, disclosure_text text, plan_id text DEFAULT 'basic',
    target_instagram_id text DEFAULT 'example', excluded_instagram_id text, paid_at timestamptz NOT NULL, client_device_label text
);
CREATE TABLE earlybird_fulfillments (order_id uuid PRIMARY KEY, request_id uuid, status text, completed_at timestamptz);
CREATE TABLE analysis_requests (
    id uuid PRIMARY KEY, user_id uuid, status text, completed_at timestamptz, idempotency_key text, pipeline_version text, error_message text
);
CREATE TABLE analysis_v2_failure_receipts (request_id uuid, error_code text);
CREATE TABLE admin_retained_order_request_links (order_id uuid NOT NULL, request_id uuid NOT NULL);
CREATE TABLE analysis_order_audit_bundles (
    order_id uuid, request_id uuid, version integer, completeness_status text, gap_codes text[],
    followers_collected integer, followers_declared integer, following_collected integer, following_declared integer,
    cost_status text, cost_known_usd numeric, cost_conservative_usd numeric, assembled_at timestamptz
);
CREATE TABLE analysis_order_audit_assembly_queue (request_id uuid, purge_fenced_at timestamptz, status text);
CREATE TABLE analysis_v2_cost_rollup_snapshots (
    request_id uuid, usage_unknown boolean, total_known_cost_usd numeric,
    total_conservative_cost_usd numeric, directly_attributable_cost_complete boolean
);
CREATE TABLE admin_preflight_screen_archive (preflight_id uuid);
CREATE FUNCTION admin_console_is_real_order(integer, integer, uuid) RETURNS boolean LANGUAGE sql AS
    $$ SELECT $1 > 0 $$;
CREATE FUNCTION load_earlybird_final_analysis_failures(uuid[], uuid, uuid) RETURNS SETOF uuid LANGUAGE sql AS
    $$ SELECT NULL::uuid WHERE false $$;
CREATE FUNCTION analysis_result_publication_authorized(uuid) RETURNS boolean LANGUAGE sql AS
    $$ SELECT false $$;
CREATE TABLE order_sort_fixture (order_id uuid, request_id uuid, account_id uuid, n integer);
INSERT INTO order_sort_fixture
SELECT ('00000000-0000-4000-8000-00000000000' || n)::uuid,
       ('10000000-0000-4000-8000-00000000000' || n)::uuid,
       '20000000-0000-4000-8000-000000000001'::uuid, n
FROM generate_series(1, 8) AS n;
INSERT INTO earlybird_orders (id, user_id, result_request_id, status, paid_at, disclosure_text)
SELECT order_id, account_id, CASE WHEN n NOT IN (4, 6, 7) THEN request_id END,
       CASE WHEN n=2 THEN 'refunded' WHEN n IN (1, 4) THEN 'paid' ELSE 'completed' END,
       '2026-12-04T09:00:00Z'::timestamptz - n * interval '1 minute',
       CASE WHEN n IN (6,7) THEN 'retained_order_ledger' END
FROM order_sort_fixture WHERE n<8;
INSERT INTO analysis_requests (id, user_id, status, completed_at)
SELECT request_id, account_id, 'completed',
       CASE WHEN n IN (2,3) THEN '2026-12-04T10:00:00.123456Z'::timestamptz
            ELSE '2026-12-04T12:00:00Z'::timestamptz END
FROM order_sort_fixture WHERE n IN (2,3,6);
INSERT INTO earlybird_fulfillments (order_id,request_id,status,completed_at)
SELECT order_id,request_id,'completed','2026-12-04T11:00:00Z' FROM order_sort_fixture WHERE n=5;
INSERT INTO admin_retained_order_request_links
SELECT order_id,request_id FROM order_sort_fixture WHERE n IN (6,7);
INSERT INTO earlybird_fulfillments (order_id,request_id,status,completed_at)
SELECT orders.order_id, earlier.request_id,'completed','2026-12-04T12:30:00Z'
FROM order_sort_fixture AS orders CROSS JOIN order_sort_fixture AS earlier
WHERE orders.n=7 AND earlier.n=1;
`;

beforeAll(async () => {
    await db.exec(schema);
    for (const file of [
        '20261203013000_add_admin_order_status_and_date_filters.sql',
        '20261204201000_sort_admin_orders_by_completion.sql',
        '20261204204500_use_recorded_order_completion_for_admin_sort.sql',
        '20261205173500_use_current_request_for_admin_order_audit.sql',
    ]) {
        await db.exec(readFileSync(new URL(file, migrations), 'utf8'));
    }
});

afterAll(() => db.close());

type Row = {
    orderId: string;
    requestId: string | null;
    bundle: { version: number } | null;
    cursorPaidAt: string;
    completedAt: string | null;
};

async function sorted(cursor?: Row, status?: string, from?: string) {
    const { rows } = await db.query<{ data: { rows: Row[] } }>(
        "SELECT public.load_admin_orders_sorted($1,$2,2,$3,$4,NULL,NULL,NULL,'completedAt',$5) AS data",
        [cursor?.cursorPaidAt ?? null, cursor?.orderId ?? null, status ?? null, from ?? null, cursor?.completedAt ?? null],
    );
    return rows[0].data.rows;
}

const orderNumbers = (rows: Row[]) => rows.map(row => Number(row.orderId.at(-1)));

it('sorts completion evidence before pagination, including refunded and retained orders, and continues through nulls', async () => {
    const first = await sorted();
    expect(orderNumbers(first)).toEqual([6, 5]);
    const second = await sorted(first[1]);
    expect(orderNumbers(second)).toEqual([2, 3]);
    expect(second[0].completedAt).toBe(second[1].completedAt);
    const third = await sorted(second[1]);
    expect(orderNumbers(third)).toEqual([1, 4]);
    expect(third.every(row => row.completedAt === null)).toBe(true);
    expect(orderNumbers(await sorted(third[0]))).toEqual([4, 7]);
    const fourth = await sorted(third[1]);
    expect(orderNumbers(fourth)).toEqual([7]);
    expect(fourth[0].completedAt).toBeNull();
    expect(await sorted(fourth[0])).toEqual([]);
    expect(orderNumbers(await sorted(undefined, 'completed', '2026-12-04T08:56:30Z'))).toEqual([3]);

    const { rows } = await db.query<{ data: { rows: Row[] }; allowed: boolean }>(`
        SELECT public.load_admin_orders(NULL,NULL,2) AS data, pg_catalog.has_function_privilege(
            'authenticated',
            'public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
            'EXECUTE'
        ) AS allowed
    `);
    expect(orderNumbers(rows[0].data.rows)).toEqual([1, 2]);
    expect(rows[0].allowed).toBe(false);
});

it('moves a recovered order to the top only when its fulfillment actually completes', async () => {
    await db.exec('BEGIN');
    try {
        await db.exec(`
            UPDATE earlybird_orders SET status='analysis_in_progress'
            WHERE id=(SELECT order_id FROM order_sort_fixture WHERE n=1);
            INSERT INTO analysis_requests (id,user_id,status,completed_at)
            SELECT request_id,account_id,'completed','2026-12-04T12:25:00Z' FROM order_sort_fixture WHERE n=8;
            INSERT INTO earlybird_fulfillments (order_id,request_id,status)
            SELECT earlier.order_id,recovered.request_id,'analysis_in_progress'
            FROM order_sort_fixture AS earlier CROSS JOIN order_sort_fixture AS recovered
            WHERE earlier.n=1 AND recovered.n=8;
        `);
        expect(orderNumbers(await sorted())).toEqual([6, 5]);

        await db.exec(`
            UPDATE earlybird_fulfillments SET status='completed', completed_at='2026-12-04T13:15:00.123456Z'
            WHERE order_id=(SELECT order_id FROM order_sort_fixture WHERE n=1);
            UPDATE earlybird_orders SET status='completed', result_request_id=(SELECT request_id FROM order_sort_fixture WHERE n=8)
            WHERE id=(SELECT order_id FROM order_sort_fixture WHERE n=1);
        `);
        const first = await sorted();
        expect(orderNumbers(first)).toEqual([1, 6]);
        expect(first[0].completedAt).toBe('2026-12-04T13:15:00.123456+00:00');
    } finally {
        await db.exec('ROLLBACK');
    }
});

it('opens the currently linked audit for a paid order and preserves direct access to an earlier attempt', async () => {
    await db.exec('BEGIN');
    try {
        const { rows: fixtures } = await db.query<{ order_id: string; request_id: string }>(
            'SELECT order_id, request_id FROM order_sort_fixture WHERE n IN (1,8) ORDER BY n',
        );
        const [current, previous] = fixtures;
        await db.query(`
            INSERT INTO analysis_order_audit_bundles (order_id,request_id,version)
            VALUES ($1,$2,1),($1,$3,3)
        `, [current.order_id, current.request_id, previous.request_id]);

        const load = async (orderId: string | null, requestId: string | null) => {
            const { rows } = await db.query<{ data: { rows: Row[] } }>(`
                SELECT public.load_admin_orders_sorted(NULL,NULL,2,NULL,NULL,NULL,$1,$2,'paidAt',NULL) AS data
            `, [orderId, requestId]);
            return rows[0].data.rows[0];
        };

        expect(await load(current.order_id, null)).toMatchObject({
            requestId: current.request_id, bundle: { version: 1 },
        });
        expect(await load(null, previous.request_id)).toMatchObject({
            requestId: previous.request_id, bundle: { version: 3 },
        });

        await db.query('DELETE FROM analysis_order_audit_bundles WHERE request_id=$1', [current.request_id]);
        expect(await load(current.order_id, null)).toMatchObject({
            requestId: current.request_id, bundle: null,
        });
    } finally {
        await db.exec('ROLLBACK');
    }
});
