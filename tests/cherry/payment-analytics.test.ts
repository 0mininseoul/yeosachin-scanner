import { afterEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({ calls: [] as unknown[][], tables: {} as Record<string, Row[] | Row> }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { from: (table: string) => {
    const query: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'in', 'gte', 'or', 'order', 'limit']) {
        query[method] = (...args: unknown[]) => {
            db.calls.push([table, method, ...args]);
            return query;
        };
    }
    const result = () => Promise.resolve({ data: db.tables[table], error: null });
    query.single = result;
    query.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => result().then(resolve, reject);
    return query;
} } }));
vi.mock('@/lib/constants/dev-ui', () => ({ isDevUiTelemetryDisabled: () => false }));

import { GET } from '@/app/api/internal/cherry-payment-analytics/route';
import { cherryPaymentEvent, cherryReportablePayments, deliverCherryPaymentAnalytics } from '@/lib/services/cherry/payment-analytics';

const NOW = Date.parse('2026-12-09T03:00:00Z');
const member = '55555555-5555-4555-8555-555555555555';
const tester = '66666666-6666-4666-8666-666666666666';
const staff = '77777777-7777-4777-8777-777777777777';
const payment = {
    id: '44444444-4444-4444-8444-444444444444', user_id: member, cycle: 1, provider: 'groble' as const, offer_code: 'earlybird_6m',
    amount_krw: 39000, paid_at: '2026-12-09T01:00:00Z', provider_payment_id: 'pay-member', variant: 'crush' as const, source: null,
};
const row = (id: string, user: string, providerPaymentId: string) => ({ ...payment, id, user_id: user, provider_payment_id: providerPaymentId });

afterEach(() => {
    db.calls = [];
    db.tables = {};
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe('cherry payment analytics', () => {
    it('sends one event per payment, keyed so a resend is dropped as a repeat', () => {
        expect(cherryPaymentEvent(payment)).toEqual({
            user_id: member, event_type: 'cherry_payment_approved', time: Date.parse(payment.paid_at),
            insert_id: `cherry-payment-approved:${payment.id}`,
            event_properties: { offer_code: 'earlybird_6m', amount_krw: 39000, cycle: 1, renewal: false, payment_provider: 'groble', variant: 'crush' },
        });
        expect(cherryPaymentEvent({ ...payment, cycle: 2, variant: null, source: 'threads' }).event_properties).toEqual({
            offer_code: 'earlybird_6m', amount_krw: 39000, cycle: 2, renewal: true, payment_provider: 'groble', attribution_source: 'threads',
        });
    });

    it('counts only external members who are not testers, at what was actually charged', () => {
        const rows = [row('a', member, 'p1'), row('b', tester, 'p2'), row('c', staff, 'p3'), row('d', member, 'p4'), row('e', member, 'p5')];
        expect(cherryReportablePayments(rows, {
            externalUsers: new Set([member, tester]), testers: new Set([tester]), charged: new Map([['p4', 0], ['p5', 5000]]),
        }).map(kept => [kept.id, kept.amount_krw])).toEqual([['a', 39000], ['e', 5000]]);
    });

    it('resends recently paid or approved payments still inside the dedup window, without the excluded ones', async () => {
        vi.stubEnv('VERCEL_ENV', 'production');
        vi.stubEnv('AMPLITUDE_API_KEY', 'test-ingestion-key');
        db.tables = {
            cherry_payments: [row('11111111-1111-4111-8111-111111111111', member, 'p1'), row('22222222-2222-4222-8222-222222222222', tester, 'p2'),
                row('33333333-3333-4333-8333-333333333333', staff, 'p3'), row('44444444-4444-4444-8444-444444444445', member, 'p4')],
            users: [{ id: member }, { id: tester }],
            cherry_settings: { tester_user_ids: [tester] },
            // The query asks for completed events only (checked below), so a 0원 cancel on the same payment never shows up here.
            cherry_payment_events: [{ provider_payment_id: 'p4', amount_krw: 0 }, { provider_payment_id: 'p1', amount_krw: 39000 }],
        };
        const fetcher = vi.fn().mockResolvedValue(Response.json({ code: 200 }));
        vi.stubGlobal('fetch', fetcher);

        await expect(deliverCherryPaymentAnalytics({ now: NOW, limit: 200 })).resolves.toBe(1);
        const events = JSON.parse(fetcher.mock.calls[0][1].body).events;
        expect(events.map((event: { insert_id: string }) => event.insert_id)).toEqual(['cherry-payment-approved:11111111-1111-4111-8111-111111111111']);
        const payments = db.calls.filter(([table]) => table === 'cherry_payments');
        expect(payments).toEqual(expect.arrayContaining([
            ['cherry_payments', 'eq', 'granted', true],
            ['cherry_payments', 'in', 'status', ['paid', 'partially_refunded', 'refunded']],
            ['cherry_payments', 'gte', 'paid_at', '2026-12-03T03:00:00.000Z'],
            ['cherry_payments', 'or', 'paid_at.gte."2026-12-07T03:00:00.000Z",updated_at.gte."2026-12-07T03:00:00.000Z"'],
            ['cherry_payments', 'limit', 200],
        ]));
        expect(db.calls).toEqual(expect.arrayContaining([
            ['users', 'eq', 'traffic_class', 'external'],
            ['cherry_payment_events', 'in', 'event_type', ['payment.completed', 'subscription_payment.completed']],
            ['cherry_payment_events', 'gte', 'received_at', '2026-12-02T03:00:00.000Z'],
        ]));
    });

    it('sends nothing outside production', async () => {
        const fetcher = vi.fn();
        vi.stubGlobal('fetch', fetcher);
        await expect(deliverCherryPaymentAnalytics()).resolves.toBe(0);
        expect(fetcher).not.toHaveBeenCalled();
        expect(db.calls).toEqual([]);
    });

    it('lets only the cron secret run the daily resend', async () => {
        vi.stubEnv('CRON_SECRET', 'test-cron');
        vi.stubEnv('VERCEL_ENV', 'preview');
        const endpoint = 'https://example.test/api/internal/cherry-payment-analytics';
        expect((await GET(new Request(endpoint))).status).toBe(401);
        const response = await GET(new Request(endpoint, { headers: { authorization: 'Bearer test-cron' } }));
        expect(await response.json()).toEqual({ sent: 0 });
        expect(db.calls).toEqual([]);
    });
});
