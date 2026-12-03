import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = readFileSync(new URL(
    '../../supabase/migrations/20261203141000_count_ever_paid_admin_users.sql',
    import.meta.url,
), 'utf8');
const refundMigration = readFileSync(new URL(
    '../../supabase/migrations/20261203142800_add_admin_refunded_payers.sql',
    import.meta.url,
), 'utf8');

it('counts confirmed payments after refund or cancellation once per user', async () => {
    const db = new PGlite();
    try {
        await db.exec(`
            CREATE TABLE users (
                id INT PRIMARY KEY, gender TEXT, birthyear TEXT,
                signup_attribution_label TEXT, created_at TIMESTAMPTZ
            );
            CREATE TABLE earlybird_orders (
                id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                user_id INT, paid_at TIMESTAMPTZ, payment_id TEXT, status TEXT,
                actual_amount_krw INT, expected_amount_krw INT, preflight_id INT,
                expected_groble_product_id TEXT DEFAULT 'product', actual_groble_product_id TEXT DEFAULT 'product'
            );
            CREATE TABLE earlybird_webhook_events (
                order_id INT, payment_id TEXT, disposition TEXT,
                refund_amount_krw INT, refunded_at TIMESTAMPTZ,
                event_type TEXT, product_id TEXT, amount_krw INT, partial_refund BOOLEAN
            );
            CREATE TABLE cherry_members (user_id INT, signed_up_via_cherry BOOLEAN);
            CREATE TABLE analysis_preflights (id INT, user_id INT, access_mode TEXT);
            CREATE TABLE analysis_requests (user_id INT);
            CREATE FUNCTION admin_console_is_real_order(INT, INT, INT) RETURNS BOOLEAN LANGUAGE sql AS
                'SELECT COALESCE($1, $2, 0) > 0 AND NOT EXISTS (
                    SELECT 1 FROM public.analysis_preflights WHERE id = $3 AND access_mode = ''test_entitlement''
                )';
            INSERT INTO users
                SELECT id, 'female', '2000', 'direct', '2026-12-03 00:00+09'
                FROM generate_series(1, 15) AS t(id);
            INSERT INTO analysis_preflights VALUES (42, 5, 'test_entitlement');
            INSERT INTO earlybird_orders
                (user_id, paid_at, payment_id, status, actual_amount_krw, expected_amount_krw, preflight_id)
            VALUES
                (1, '2026-12-03 01:00+09', 'refund', 'refunded', 3900, 3900, NULL),
                (1, '2026-12-03 01:00+09', 'paid', 'completed', 3900, 3900, NULL),
                (2, '2026-12-03 01:00+09', 'cancel', 'cancelled', 3900, 3900, NULL),
                (3, NULL, NULL, 'cancelled', NULL, 3900, NULL),
                (4, '2026-12-03 01:00+09', 'free', 'completed', 0, 3900, NULL),
                (5, '2026-12-03 01:00+09', 'test', 'completed', 3900, 3900, 42),
                (6, '2026-12-03 01:00+09', 'pending-refund', 'refund_pending', 3900, 3900, NULL),
                (7, NULL, NULL, 'payment_pending', NULL, 3900, NULL),
                (8, '2026-12-03 01:00+09', 'mismatch', 'payment_failed', 6900, 3900, NULL),
                (9, '2026-12-03 01:00+09', NULL, 'cancelled', 3900, 3900, NULL),
                (10, '2026-12-03 01:00+09', 'refund-only', 'refunded', 3900, 3900, NULL),
                (11, '2026-12-03 01:00+09', 'partial', 'paid', 3900, 3900, NULL),
                (12, '2026-12-03 01:00+09', 'unrelated', 'paid', 3900, 3900, NULL),
                (13, '2026-12-03 01:00+09', 'early-partial', 'paid', 3900, 3900, NULL),
                (14, '2026-12-03 01:00+09', 'wrong-product', 'paid', 3900, 3900, NULL),
                (15, '2026-12-03 01:00+09', 'wrong-amount', 'paid', 3900, 3900, NULL);
            INSERT INTO earlybird_webhook_events
                (order_id, payment_id, disposition, refund_amount_krw, refunded_at)
                SELECT id, 'partial', 'partial_refund_recorded', 100, '2026-12-03 02:00+09'::TIMESTAMPTZ
                FROM earlybird_orders WHERE payment_id = 'partial'
                UNION ALL
                SELECT id, 'other-payment', 'partial_refund_recorded', 100, '2026-12-03 02:00+09'
                FROM earlybird_orders WHERE payment_id = 'unrelated';
            INSERT INTO earlybird_webhook_events VALUES
                (NULL, 'early-partial', 'refund_unmatched', 100, '2026-12-03 01:30+09', 'payment.refunded', 'product', 3900, TRUE),
                (NULL, 'wrong-product', 'refund_unmatched', 100, '2026-12-03 01:30+09', 'payment.refunded', 'different', 3900, TRUE),
                (NULL, 'wrong-amount', 'refund_unmatched', 100, '2026-12-03 01:30+09', 'payment.refunded', 'product', 6900, TRUE);
        `);
        await db.exec(migration);
        const { rows } = await db.query<{ stats: Record<string, unknown> }>(
            "SELECT public.load_admin_user_stats('2026-12-03 12:00+09', 30) AS stats",
        );
        expect(rows[0]?.stats).toMatchObject({
            total: 15,
            paidUsers: 9,
            byGenderAge: [{ users: 15, paidUsers: 9 }],
            bySource: [{ users: 15, paidUsers: 9 }],
        });
        await db.exec(refundMigration);
        const { rows: after } = await db.query<{ stats: Record<string, unknown> }>(
            "SELECT public.load_admin_user_stats('2026-12-03 12:00+09', 30) AS stats",
        );
        expect(after[0]?.stats).toEqual({ ...rows[0]?.stats, refundedOrCancelledUsers: 5 });
    } finally {
        await db.close();
    }
});
