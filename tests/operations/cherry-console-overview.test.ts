import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { kstHour, loadAmplitudeVisitorMetrics, sumHourlyFrom } from '@/lib/services/admin/amplitude-dashboard';
import {
    CHERRY_CONVERSION_SINCE, DEFAULT_CONVERSION_SINCE, conversionSince, loadConsoleOverview,
} from '@/lib/services/admin/console-overview';
import { conversionSinceLabel } from '@/app/admin/console/overview-metrics';

const hourly = (day: string, values: number[]) => ({
    data: {
        xValues: values.map((_, hour) => `${day}T${String(hour).padStart(2, '0')}:00:00`),
        series: [values], seriesCollapsed: [[{ value: 999 }]],
    },
});

describe('Cherry conversion window', () => {
    it('starts at 12/9 03:00 KST (the first plan-card view) for Cherry and keeps the analyzer window', () => {
        expect(conversionSince({}, 'cherry').toISOString()).toBe('2026-12-08T18:00:00.000Z');
        expect(new Date(CHERRY_CONVERSION_SINCE).toISOString()).toBe('2026-12-08T18:00:00.000Z');
        expect(conversionSince({}).toISOString()).toBe(new Date(DEFAULT_CONVERSION_SINCE).toISOString());
        expect(conversionSince({}, 'analyzer').toISOString()).toBe(new Date(DEFAULT_CONVERSION_SINCE).toISOString());
        // Each product reads only its own override, and a broken one falls back.
        expect(conversionSince({ CHERRY_CONSOLE_CONVERSION_SINCE: '2026-12-09T00:00:00+09:00' }, 'cherry').toISOString())
            .toBe('2026-12-08T15:00:00.000Z');
        expect(conversionSince({ ADMIN_CONSOLE_CONVERSION_SINCE: '2026-12-09T00:00:00+09:00' }, 'cherry').toISOString())
            .toBe('2026-12-08T18:00:00.000Z');
        expect(conversionSince({ CHERRY_CONSOLE_CONVERSION_SINCE: 'nope' }, 'cherry').toISOString()).toBe('2026-12-08T18:00:00.000Z');
    });

    it('labels the window with its start hour only when it starts within a day', () => {
        expect(conversionSinceLabel('2026-12-08T12:00:00.000Z')).toEqual({ label: '12/8 21시', withinDay: true });
        expect(conversionSinceLabel('2026-11-18T15:00:00.000Z')).toEqual({ label: '11/19', withinDay: false });
    });

    it('sums the first day hour by hour from the start hour', () => {
        const values = Array.from({ length: 24 }, (_, hour) => (hour >= 21 ? 10 : 1));
        expect(sumHourlyFrom(hourly('2026-12-08', values), 21)).toBe(30);
        expect(sumHourlyFrom(hourly('2026-12-08', values), 0)).toBe(51);
        expect(sumHourlyFrom({ data: { xValues: ['2026-12-08T21:00:00'], series: [[1, 2]] } }, 21)).toBeNull();
        expect(kstHour(new Date('2026-12-08T12:00:00Z'))).toBe(21);
        expect(kstHour(new Date('2026-12-08T15:00:00Z'))).toBe(0);
    });

    it('counts visitors since 21:00 as the start day hour by hour plus the following days deduped', async () => {
        const queries: Record<string, string>[] = [];
        const metrics = await loadAmplitudeVisitorMetrics({
            now: new Date('2026-12-09T03:00:00+09:00'), product: 'cherry',
            conversionSince: new Date('2026-12-08T21:00:00+09:00'),
            env: { AMPLITUDE_API_KEY: 'public', AMPLITUDE_SECRET_KEY: 'test-only' },
            fetchImpl: async input => {
                const params = Object.fromEntries(new URL(input).searchParams);
                queries.push(params);
                if (params.i === '-3600000') return Response.json(hourly('2026-12-08', Array.from({ length: 24 }, (_, h) => (h >= 21 ? 10 : 1))));
                if (params.start === '20261209' && params.end === '20261209') {
                    return Response.json({ data: { xValues: ['2026-12-09'], series: [[40]], seriesCollapsed: [[{ value: 40 }]] } });
                }
                return Response.json({ data: { xValues: ['2026-12-09'], series: [[3]], seriesCollapsed: [[{ value: 7 }]] } });
            },
        });
        expect(metrics.visitorsSinceConversion).toBe(70);
        expect(queries.find(query => query.i === '-3600000')).toMatchObject({ start: '20261208', end: '20261208' });
        // Plan-card viewers are counted the same way, from their own event.
        expect(queries.filter(query => JSON.parse(query.e!).event_type === 'cherry_plan_viewed').map(query => query.i))
            .toEqual(['-3600000', '1']);
        expect(metrics.planViewersSinceConversion).toBe(70);
    });

    it('takes only the start day when the window started today', async () => {
        const metrics = await loadAmplitudeVisitorMetrics({
            now: new Date('2026-12-08T23:30:00+09:00'), product: 'cherry',
            conversionSince: new Date('2026-12-08T21:00:00+09:00'),
            env: { AMPLITUDE_API_KEY: 'public', AMPLITUDE_SECRET_KEY: 'test-only' },
            fetchImpl: async input => {
                const params = new URL(input).searchParams;
                if (params.get('i') === '-3600000') return Response.json(hourly('2026-12-08', Array.from({ length: 24 }, () => 2)));
                return Response.json({ data: { xValues: ['2026-12-08'], series: [[3]], seriesCollapsed: [[{ value: 7 }]] } });
            },
        });
        expect(metrics.visitorsSinceConversion).toBe(6);
    });
});

describe('Cherry overview loading', () => {
    const bucket = (start: string) => ({
        start, payers: 1, basicPayers: 0, standardPayers: 0, knownCostUsd: 0, conservativeCostUsd: 0,
        preflightCostUsd: 0, analysisCostUsd: 0, aiCostUsd: 0, unsettledCalls: 0,
    });
    const days = Array.from({ length: 14 }, (_, index) => new Date(Date.UTC(2026, 10, 26 + index)).toISOString().slice(0, 10));
    const weeks = Array.from({ length: 8 }, (_, index) => new Date(Date.UTC(2026, 9, 19 + index * 7)).toISOString().slice(0, 10));

    it('asks for payers since 12/9 03:00 and attaches the Cherry revenue trend', async () => {
        const calls: [string, Record<string, unknown>][] = [];
        const overview = await loadConsoleOverview({
            product: 'cherry', now: new Date('2026-12-09T03:00:00+09:00'), env: {},
            client: {
                rpc: async (name, params) => {
                    calls.push([name, params]);
                    if (name === 'load_admin_cherry_overview') {
                        return { data: { signups: { total: 3, today: 1, last7Days: 3 }, payersSinceConversion: 2,
                            subscribers: { total: 108, canceling: 6 }, daily: days.map(bucket), weekly: weeks.map(bucket) }, error: null };
                    }
                    if (name === 'load_admin_cherry_revenue_trend') {
                        return { data: { since: '2026-12-01', totalKrw: 15800, daily: { [days[13]!]: 7900, [days[12]!]: 7900 },
                            weekly: { [weeks[7]!]: 15800 } }, error: null };
                    }
                    return { data: null, error: { message: 'unexpected' } };
                },
            },
        });
        expect(calls.map(([name]) => name).sort()).toEqual(['load_admin_cherry_overview', 'load_admin_cherry_revenue_trend']);
        expect(calls.find(([name]) => name === 'load_admin_cherry_overview')![1]).toMatchObject({ p_conversion_since: '2026-12-08T18:00:00.000Z' });
        expect(overview.conversionSince).toBe('2026-12-08T18:00:00.000Z');
        expect(overview.conversion.payers).toBe(2);
        expect(overview.conversion.base).toBe('plan_viewers');
        expect(overview.subscribers).toEqual({ total: 108, canceling: 6 });
        expect(overview.revenue).toEqual({ since: '2026-12-01', totalKrw: 15800 });
        expect(overview.daily.at(-1)!.revenueKrw).toBe(7900);
        expect(overview.daily[0]!.revenueKrw).toBeNull();
        expect(overview.weekly.at(-1)!.revenueKrw).toBe(15800);
        // No member loader: the 가입 유저 chart and the 누적 가입자 card read unknown, never zero or the RPC's Cherry-only count.
        expect(overview.daily.every(bucket => bucket.signups === undefined && bucket.cumulativeSignups === undefined)).toBe(true);
        expect(overview.signups).toBeNull();
    });

    const rpc = async (name: string) => name === 'load_admin_cherry_overview'
        ? { data: { signups: { total: 3, today: 1, last7Days: 3 }, payersSinceConversion: 2, daily: days.map(bucket), weekly: weeks.map(bucket) }, error: null }
        : { data: null, error: { message: 'unavailable' } };

    it('counts first Cherry sign-ins per bucket and as a running total since launch', async () => {
        const asked: string[] = [];
        const overview = await loadConsoleOverview({
            product: 'cherry', now: new Date('2026-12-09T03:00:00+09:00'), env: {}, client: { rpc },
            loadMemberJoins: async since => {
                asked.push(since);
                return { since, before: 5, days: [days[0]!, days[12]!, days[13]!, days[13]!] };
            },
        });
        expect(asked).toEqual(['2026-10-08']);
        expect(overview.daily.map(bucket => bucket.signups)).toEqual([1, ...Array(11).fill(0), 1, 2]);
        expect(overview.daily.map(bucket => bucket.cumulativeSignups)).toEqual([6, ...Array(11).fill(6), 7, 9]);
        expect(overview.weekly.map(bucket => bucket.signups)).toEqual([0, 0, 0, 0, 0, 1, 0, 3]);
        expect(overview.weekly.map(bucket => bucket.cumulativeSignups)).toEqual([5, 5, 5, 5, 5, 6, 6, 9]);
        // The card counts the same people as the chart: everyone so far, today (12/9) and since 12/3.
        expect(overview.signups).toEqual({ total: 9, today: 2, last7Days: 3 });
    });

    it('leaves the chart unknown when the sign-ins cannot be read or start after a bucket', async () => {
        const failed = await loadConsoleOverview({
            product: 'cherry', now: new Date('2026-12-09T03:00:00+09:00'), env: {}, client: { rpc },
            loadMemberJoins: async () => { throw new Error('unavailable'); },
        });
        expect(failed.daily.every(bucket => bucket.signups === undefined)).toBe(true);
        expect(failed.signups).toBeNull();
        const short = await loadConsoleOverview({
            product: 'cherry', now: new Date('2026-12-09T03:00:00+09:00'), env: {}, client: { rpc },
            loadMemberJoins: async () => ({ since: '2026-12-04', before: 5, days: [] }),
        });
        expect(short.signups).toBeNull();
        const late = await loadConsoleOverview({
            product: 'cherry', now: new Date('2026-12-09T03:00:00+09:00'), env: {}, client: { rpc },
            loadMemberJoins: async () => ({ since: weeks[1]!, before: 5, days: [] }),
        });
        expect(late.weekly.every(bucket => bucket.cumulativeSignups === undefined)).toBe(true);
    });
});

describe('Cherry conversion rate', () => {
    it('divides payers by plan-card viewers, not visitors', async () => {
        const { assembleConsoleOverview } = await import('@/lib/services/admin/console-overview');
        const day = (start: string) => ({ start, payers: 0, basicPayers: 0, standardPayers: 0, knownCostUsd: 0, conservativeCostUsd: 0,
            preflightCostUsd: 0, analysisCostUsd: 0, aiCostUsd: 0, unsettledCalls: 0 });
        const rpc = { signups: { total: 0, today: 0, last7Days: 0 }, payersSinceConversion: 3,
            daily: [day('2026-12-10')], weekly: [day('2026-12-07')] };
        const visitors = { activeNow: 1, daily: null, weekly: null, visitorsSinceConversion: 600, planViewersSinceConversion: 60 };
        const at = { now: new Date('2026-12-10T14:00:00Z'), conversionSince: new Date(CHERRY_CONVERSION_SINCE) };
        const cherry = assembleConsoleOverview({ rpc, visitors, ...at, product: 'cherry' });
        expect(cherry.conversion).toEqual({ payers: 3, visitors: 600, planViewers: 60, base: 'plan_viewers', ratePercent: 5 });
        // Unknown plan viewers never fall back to visitors.
        expect(assembleConsoleOverview({ rpc, visitors: { ...visitors, planViewersSinceConversion: null }, ...at, product: 'cherry' })
            .conversion.ratePercent).toBeNull();
    });
});

describe('load_admin_cherry_revenue_trend', () => {
    let db: PGlite;
    beforeAll(async () => {
        db = await PGlite.create();
        await db.exec(`
            create role anon nologin; create role authenticated nologin; create role service_role nologin;
            create table public.cherry_payments (
                id serial primary key, granted boolean not null, paid_at timestamptz, amount_krw integer not null,
                refunded_krw integer not null default 0
            );
            insert into public.cherry_payments (granted, paid_at, amount_krw, refunded_krw) values
                (true,  '2026-12-08 21:30:00+09', 7900, 0),     -- 12/8
                (true,  '2026-12-08 23:59:00+09', 39000, 0),    -- 12/8
                (true,  '2026-12-09 00:10:00+09', 7900, 2000),  -- 12/9, partly refunded
                (true,  '2026-12-09 01:00:00+09', 4900, 4900),  -- 12/9, zeroed owner test
                (false, '2026-12-09 01:30:00+09', 7900, 0),     -- under review: never granted
                (true,  null, 7900, 0),                         -- not paid
                (true,  '2026-12-09 05:00:00+09', 7900, 0),     -- after p_now
                (true,  '2026-11-30 12:00:00+09', 7900, 0);     -- before Cherry opened
        `);
        await db.exec(readFileSync(new URL('../../supabase/migrations/20261209032000_add_admin_cherry_revenue_trend.sql', import.meta.url), 'utf8'));
    });
    afterAll(async () => { await db.close(); });

    it('sums net granted revenue by KST day and week', async () => {
        const { rows } = await db.query<{ value: { since: string; totalKrw: number; daily: Record<string, number>; weekly: Record<string, number> } }>(
            `select public.load_admin_cherry_revenue_trend('2026-12-09 03:00:00+09') as value`);
        const value = rows[0]!.value;
        expect(value.since).toBe('2026-12-01');
        expect(value.totalKrw).toBe(7900 + 39000 + 5900);
        expect(value.daily['2026-12-08']).toBe(46900);
        expect(value.daily['2026-12-09']).toBe(5900);
        expect(value.daily['2026-12-01']).toBe(0);
        expect(value.daily['2026-11-30']).toBeUndefined();
        expect(Object.keys(value.daily)).toHaveLength(9);
        expect(value.weekly['2026-12-07']).toBe(52800);
        expect(value.weekly['2026-11-30']).toBe(0);
        expect(value.weekly['2026-11-23']).toBeUndefined();
    });
});
