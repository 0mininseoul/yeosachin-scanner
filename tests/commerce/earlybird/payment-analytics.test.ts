import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc } }));
vi.mock('@/lib/constants/dev-ui', () => ({ isDevUiTelemetryDisabled: () => false }));

import { GET } from '@/app/api/internal/earlybird-payment-analytics/route';
import { deliverEarlybirdPaymentAnalytics } from '@/lib/services/earlybird/payment-analytics';

const user = '123e4567-e89b-42d3-a456-426614174000';
const order = '223e4567-e89b-42d3-a456-426614174000';
const paidAt = '2026-12-03T02:20:00+09:00';
const leaseUntil = '2026-12-03T02:21:00+09:00';

afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe('Groble approval analytics delivery', () => {
    it('uses the backfill identity and paid timestamp, and acknowledges only an accepted batch', async () => {
        vi.stubEnv('VERCEL_ENV', 'production');
        vi.stubEnv('AMPLITUDE_API_KEY', 'test-ingestion-key');
        const claimed = [{ user_id: user, order_id: order, paid_at: paidAt, lease_until: leaseUntil, plan_id: 'basic', amount_krw: 3900 }];
        rpc.mockResolvedValueOnce({ data: claimed }).mockResolvedValueOnce({ data: true })
            .mockResolvedValueOnce({ data: claimed });
        const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ events_ingested: 1 }))
            .mockResolvedValueOnce(Response.json({ code: 500 }, { status: 500 }));
        vi.stubGlobal('fetch', fetcher);
        expect(await deliverEarlybirdPaymentAnalytics({ orderId: order, limit: 1 })).toBe(1);
        expect(JSON.parse(fetcher.mock.calls[0][1].body).events).toEqual([{
            user_id: user,
            event_type: 'earlybird_payment_approved',
            time: Date.parse(paidAt),
            insert_id: `groble-payment-approved:${order}`,
            event_properties: { plan_id: 'basic', amount_krw: 3900, traffic_class: 'external' },
        }]);
        expect(rpc.mock.calls[1]).toEqual(['mark_earlybird_payment_analytics_sent', {
            p_order_id: order, p_lease_until: leaseUntil,
        }]);
        await expect(deliverEarlybirdPaymentAnalytics()).rejects.toThrow('PAYMENT_ANALYTICS_UPLOAD_FAILED');
        expect(rpc).toHaveBeenCalledTimes(3);
    });

    it('restricts the recovery route to the cron secret and rejects preview ingestion', async () => {
        vi.stubEnv('CRON_SECRET', 'test-cron');
        vi.stubEnv('VERCEL_ENV', 'preview');
        vi.stubEnv('AMPLITUDE_API_KEY', 'test-ingestion-key');
        const endpoint = 'https://example.test/api/internal/earlybird-payment-analytics';
        expect((await GET(new Request(endpoint))).status).toBe(401);
        const response = await GET(new Request(endpoint, { headers: { authorization: 'Bearer test-cron' } }));
        expect(await response.json()).toEqual({ sent: 0 });
        expect(rpc).not.toHaveBeenCalled();
    });

    it('claims only accepted external lineage once, rejects stale receipts and skips sent rows', async () => {
        const db = await PGlite.create();
        try {
            await db.exec(`
                CREATE ROLE anon;
                CREATE ROLE authenticated;
                CREATE ROLE service_role;
                CREATE TABLE users (id uuid PRIMARY KEY, traffic_class text);
                CREATE TABLE earlybird_orders (
                    id uuid PRIMARY KEY, user_id uuid REFERENCES users, plan_id text,
                    actual_amount_krw integer, paid_at timestamptz, payment_id text
                );
                CREATE TABLE earlybird_webhook_events (
                    order_id uuid, payment_id text, amount_krw integer, event_type text, disposition text, processed_at timestamptz
                );
                INSERT INTO users VALUES ('${user}', 'external');
                INSERT INTO earlybird_orders VALUES ('${order}', '${user}', 'basic', 3900, '${paidAt}', 'test-payment');
                INSERT INTO earlybird_webhook_events VALUES ('${order}', 'test-payment', 3900, 'payment.completed', 'duplicate', '${paidAt}');
            `);
            await db.exec(readFileSync(new URL(
                '../../../supabase/migrations/20261203024000_add_earlybird_payment_analytics_delivery.sql',
                import.meta.url,
            ), 'utf8'));
            const claim = () => db.query<{ order_id: string; lease: string }>(
                'SELECT order_id, lease_until::text AS lease FROM claim_earlybird_payment_analytics()',
            );
            expect((await claim()).rows).toEqual([]);
            await db.exec("UPDATE earlybird_webhook_events SET disposition = 'accepted'; UPDATE users SET traffic_class = 'internal_tester'");
            expect((await claim()).rows).toEqual([]);
            await db.exec(`UPDATE users SET traffic_class = 'external';
                UPDATE earlybird_orders SET paid_at = '2026-12-03T02:18:00+09:00'`);
            const first = (await claim()).rows[0];
            expect(first.order_id).toBe(order);
            expect((await claim()).rows).toEqual([]);
            const ack = (lease: string) => db.query<{ sent: boolean }>(
                'SELECT mark_earlybird_payment_analytics_sent($1, $2) AS sent', [order, lease],
            );
            expect((await ack(paidAt)).rows[0].sent).toBe(false);
            expect((await ack(first.lease)).rows[0].sent).toBe(true);
            expect((await claim()).rows).toEqual([]);
            const privileges = await db.query<{ allowed: boolean }>(
                "SELECT has_function_privilege('anon', 'claim_earlybird_payment_analytics(uuid,integer)', 'execute') AS allowed",
            );
            expect(privileges.rows[0].allowed).toBe(false);
        } finally {
            await db.close();
        }
    }, 30_000);
});
