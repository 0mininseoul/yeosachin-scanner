import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = readFileSync(new URL(
    '../../supabase/migrations/20261203094500_add_admin_analyzer_revenue_trend.sql',
    import.meta.url,
), 'utf8');

it('buckets settled revenue by KST payment day and subtracts only accepted partial refunds', async () => {
    const db = new PGlite();
    try {
        await db.exec(`
            CREATE ROLE anon;
            CREATE ROLE authenticated;
            CREATE ROLE service_role;
            CREATE TABLE earlybird_orders (
                id INT PRIMARY KEY, paid_at TIMESTAMPTZ, payment_id TEXT,
                actual_amount_krw INT, expected_amount_krw INT, preflight_id UUID, status TEXT
            );
            CREATE TABLE earlybird_webhook_events (
                order_id INT, payment_id TEXT, disposition TEXT, refunded_at TIMESTAMPTZ, refund_amount_krw INT
            );
            CREATE FUNCTION admin_console_is_real_order(int, int, uuid) RETURNS bool LANGUAGE sql AS 'SELECT $2 > 0';
            INSERT INTO earlybird_orders VALUES
                (1, '2026-11-18 23:59:59.999999+09', 'before', 100, 100, NULL, 'paid'),
                (2, '2026-11-19 00:00+09', 'partial', 14900, 14900, NULL, 'completed'),
                (3, '2026-11-23 00:00+09', 'week-start', 5900, 5900, NULL, 'analysis_in_progress'),
                (4, '2026-11-22 23:59:59+09', 'refund', 100, 100, NULL, 'refunded'),
                (5, '2026-11-22 23:59:59+09', 'cancel', 100, 100, NULL, 'cancelled'),
                (6, '2026-11-22 23:59:59+09', 'pending-refund', 100, 100, NULL, 'refund_pending'),
                (7, '2026-11-22 23:59:59+09', 'overflow', 100, 100, NULL, 'overflow_refund_required'),
                (8, '2026-11-22 23:59:59+09', 'test', 100, 0, NULL, 'paid'),
                (9, '2026-11-23 00:00:01+09', 'future-payment', 100, 100, NULL, 'paid');
            INSERT INTO earlybird_webhook_events VALUES
                (2, 'partial', 'partial_refund_recorded', '2026-11-22 00:00+09', 3000),
                (2, 'partial', 'refund_mismatch', '2026-11-22 00:00+09', 100),
                (2, 'other-payment', 'partial_refund_recorded', '2026-11-22 00:00+09', 100),
                (2, 'partial', 'partial_refund_recorded', '2026-11-23 00:00:01+09', 100);
        `);
        await db.exec(migration);
        const { rows } = await db.query(`
            SELECT public.load_admin_analyzer_revenue_trend('2026-11-23 00:00+09') AS revenue,
                   has_function_privilege('service_role', 'load_admin_analyzer_revenue_trend(timestamptz)', 'execute') AS service_access,
                   has_function_privilege('authenticated', 'load_admin_analyzer_revenue_trend(timestamptz)', 'execute') AS user_access
        `);
        expect(rows).toEqual([{
            revenue: {
                since: '2026-11-19',
                totalKrw: 17800,
                daily: { '2026-11-19': 11900, '2026-11-20': 0, '2026-11-21': 0, '2026-11-22': 0, '2026-11-23': 5900 },
                weekly: { '2026-11-16': 11900, '2026-11-23': 5900 },
            },
            service_access: true,
            user_access: false,
        }]);
    } finally {
        await db.close();
    }
});
