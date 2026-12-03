import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = readFileSync(new URL(
    '../../supabase/migrations/20261203141000_count_ever_paid_admin_users.sql',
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
                user_id INT, paid_at TIMESTAMPTZ, payment_id TEXT, status TEXT,
                actual_amount_krw INT, expected_amount_krw INT, preflight_id INT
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
                FROM generate_series(1, 10) AS t(id);
            INSERT INTO analysis_preflights VALUES (42, 5, 'test_entitlement');
            INSERT INTO earlybird_orders VALUES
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
                (10, '2026-12-03 01:00+09', 'refund-only', 'refunded', 3900, 3900, NULL);
        `);
        await db.exec(migration);
        const { rows } = await db.query<{ stats: Record<string, unknown> }>(
            "SELECT public.load_admin_user_stats('2026-12-03 12:00+09', 30) AS stats",
        );
        expect(rows[0]?.stats).toMatchObject({
            total: 10,
            paidUsers: 4,
            byGenderAge: [{ users: 10, paidUsers: 4 }],
            bySource: [{ users: 10, paidUsers: 4 }],
        });
    } finally {
        await db.close();
    }
});
