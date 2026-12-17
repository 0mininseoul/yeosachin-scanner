import { productForPage, PRODUCT_VISITOR_EVENTS } from '@/lib/services/analytics-product-visits';
import { describe, expect, it } from 'vitest';
import {
    attributionLabelFromCookieHeader,
    classifyClientDevice,
} from '@/lib/services/admin/client-signals';
import {
    EMPTY_VISITOR_METRICS,
    loadAmplitudeVisitorMetrics,
    parseRealtimeActiveUsers,
    parseSegmentationSeries,
    parseSegmentationTotal,
} from '@/lib/services/admin/amplitude-dashboard';
import { assembleConsoleOverview, overviewRpcSchema } from '@/lib/services/admin/console-overview';
import { adminOrderStatus, inventoryEnvelopeSchema, type AdminOrderRow, type LeadInputRow } from '@/app/admin/console/console-data';
import { preflightStatusOf } from '@/app/admin/console/preflight-view';
import {
    AdminConsoleCursorInvalidError,
    decodeLeadCursor,
    displayGender,
    encodeLeadCursor,
} from '@/lib/services/admin/console-records';

describe('admin console client signals', () => {
    it.each([
        ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', 'iPhone · Safari'],
        ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 10.8.0', 'iPhone · 카카오톡 인앱'],
        ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 330.0.0', 'iPhone · 인스타 인앱'],
        ['Mozilla/5.0 (Linux; Android 14; SM-S918N) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0 Mobile Safari/537.36', 'Android · 삼성 인터넷'],
        ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36 Edg/125.0', 'Windows · Edge'],
        ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36', 'Mac · Chrome'],
    ])('classifies %s', (userAgent, label) => {
        expect(classifyClientDevice(userAgent)).toBe(label);
    });

    it('returns null without a user agent', () => {
        expect(classifyClientDevice(null)).toBeNull();
        expect(classifyClientDevice('   ')).toBeNull();
    });

    it('reads only the bounded attribution label from the cookie header', () => {
        const value = encodeURIComponent('UTM: 인스타그램|https://l.instagram.com/');
        expect(attributionLabelFromCookieHeader(`a=1; kakao_signup_attribution=${value}`)).toBe('UTM: 인스타그램');
        expect(attributionLabelFromCookieHeader(`kakao_signup_attribution=${encodeURIComponent('<script>')}`)).toBeNull();
        expect(attributionLabelFromCookieHeader(null)).toBeNull();
    });
});

describe('amplitude dashboard parsing', () => {
    it('pairs daily uniques with dates and reads the range total', () => {
        const body = { data: { xValues: ['2026-11-18', '2026-11-19'], series: [[347, 296]], seriesCollapsed: [[{ value: 540 }]] } };
        expect(parseSegmentationSeries(body)).toEqual([
            { start: '2026-11-18', visitors: 347 },
            { start: '2026-11-19', visitors: 296 },
        ]);
        expect(parseSegmentationTotal(body)).toBe(540);
        expect(parseSegmentationSeries({ data: { xValues: ['2026-11-19'], series: [[1, 2]] } })).toBeNull();
    });

    it('uses the last complete KST interval across midnight, ignoring future zeros', () => {
        const now = new Date('2026-12-02T00:03:00+09:00');
        expect(parseRealtimeActiveUsers({
            data: { xValues: ['2026-12-01T23:55:00', '2026-12-02T00:00:00'], series: [[23, 0]] },
        }, now)).toBe(23);
        expect(parseRealtimeActiveUsers({ nope: true }, now)).toBeNull();
    });

    it.each(['analyzer', 'cherry'] as const)('scopes every %s query to one union of product events', async product => {
        const urls: URL[] = [];
        const metrics = await loadAmplitudeVisitorMetrics({
            now: new Date('2026-12-02T06:20:00+09:00'), product,
            conversionSince: new Date('2026-11-19T00:00:00+09:00'),
            env: { AMPLITUDE_API_KEY: 'public', AMPLITUDE_SECRET_KEY: 'test-only' },
            fetchImpl: async input => {
                urls.push(new URL(input));
                return Response.json({ data: { xValues: ['2026-12-02'], series: [[3]], seriesCollapsed: [[{ value: 7 }]] } });
            },
        });
        expect(metrics.visitorsSinceConversion).toBe(7);
        expect(metrics.weekly?.at(-1)).toEqual({ start: '2026-11-30', visitors: 7 });
        // Cherry also counts plan-card viewers from their own event, the base of its conversion rate.
        const planQueries = urls.filter(url => JSON.parse(url.searchParams.get('e')!).event_type === 'cherry_plan_viewed');
        expect(planQueries.length).toBe(product === 'cherry' ? 1 : 0);
        expect(metrics.planViewersSinceConversion).toBe(product === 'cherry' ? 7 : null);
        for (const url of urls) {
            expect(url.pathname).toBe('/api/2/events/segmentation');
            if (planQueries.includes(url)) continue;
            expect(JSON.parse(url.searchParams.get('e')!).filters).toEqual([{
                subprop_type: 'event', subprop_key: 'event_type_value', subprop_op: 'is', subprop_value: PRODUCT_VISITOR_EVENTS[product],
            }]);
        }
        expect(PRODUCT_VISITOR_EVENTS.analyzer.filter(event => (PRODUCT_VISITOR_EVENTS.cherry as readonly string[]).includes(event))).toEqual([]);
    });

    it.each([
        ['cherry.yeosachin.com', '/', null, 'cherry'],
        ['yeosachin.com', '/cherry', null, 'cherry'],
        ['yeosachin.com', '/cherry/reports/example', null, 'cherry'],
        ['yeosachin.com', '/login', '/cherry/home', 'cherry'],
        ['yeosachin.com', '/result/example', null, 'analyzer'],
        ['yeosachin.com', '/', null, 'analyzer'],
        ['yeosachin.com', '/terms', null, null],
        ['yeosachin.com', '/privacy', null, null],
        ['yeosachin.com', '/admin0min', null, null],
        ['yeosachin.com', '/cherrypick', null, null],
        ['example.test', '/', null, null],
    ])('classifies %s%s locally', (host, path, destination, expected) => {
        expect(productForPage(host!, path!, destination)).toBe(expected);
    });

    it('returns empty metrics without credentials', async () => {
        const metrics = await loadAmplitudeVisitorMetrics({
            now: new Date('2026-11-19T05:00:00Z'),
            conversionSince: new Date('2026-11-18T15:00:00Z'),
            env: {},
        });
        expect(metrics).toBe(EMPTY_VISITOR_METRICS);
    });
});

describe('console overview assembly', () => {
    const bucket = (start: string, payers = 0) => ({
        start, payers, basicPayers: 0, standardPayers: payers,
        knownCostUsd: 1.5, conservativeCostUsd: 2, preflightCostUsd: 0.5, analysisCostUsd: 0.7, aiCostUsd: 0.3,
        unsettledCalls: 0,
    });
    const days = Array.from({ length: 14 }, (_, index) => {
        const date = new Date(Date.UTC(2026, 10, 6 + index));
        return date.toISOString().slice(0, 10);
    });
    const rpc = overviewRpcSchema.parse({
        signups: { total: 4812, today: 37, last7Days: 214 },
        payersSinceConversion: 4,
        daily: days.map((day, index) => bucket(day, index === 13 ? 4 : 1)),
        weekly: ['2026-09-28', '2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16']
            .map(week => bucket(week, 5)),
    });

    it('computes conversion and keeps unknown visitors as null', () => {
        const overview = assembleConsoleOverview({
            rpc,
            visitors: {
                activeNow: 23,
                daily: [{ start: '2026-11-19', visitors: 296 }],
                weekly: [{ start: '2026-11-16', visitors: 1904 }],
                visitorsSinceConversion: 296,
                planViewersSinceConversion: 40,
            },
            now: new Date('2026-11-19T05:00:00Z'),
            conversionSince: new Date('2026-11-18T15:00:00Z'),
        });
        // The analyzer keeps dividing by visitors even when plan viewers are known.
        expect(overview.conversion).toEqual({ payers: 4, visitors: 296, planViewers: 40, base: 'visitors', ratePercent: 1.35 });
        expect(overview.today.start).toBe('2026-11-19');
        expect(overview.today.visitors).toBe(296);
        expect(overview.daily[0]!.visitors).toBeNull();
        expect(overview.weekly[7]!.visitors).toBe(1904);
        expect(overview.visitorSource).toBe('amplitude');
    });

    it('keeps Pro payers optional and carries them through the assembled buckets', () => {
        const withPro = (start: string) => ({ ...bucket(start, 3), standardOnlyPayers: 1, plusPayers: 1, proPayers: 1 });
        const proRpc = overviewRpcSchema.parse({
            signups: { total: 1, today: 0, last7Days: 1 },
            payersSinceConversion: 3,
            daily: days.map(withPro),
            weekly: rpc.weekly.map(week => withPro(week.start)),
        });
        const assemble = (source: typeof rpc) => assembleConsoleOverview({
            rpc: source, visitors: EMPTY_VISITOR_METRICS,
            now: new Date('2026-11-19T05:00:00Z'), conversionSince: new Date('2026-11-18T15:00:00Z'),
        });

        expect(assemble(proRpc).today.proPayers).toBe(1);
        expect(assemble(proRpc).weekly.every(week => week.proPayers === 1)).toBe(true);
        // An older overview response has no Pro field and still parses.
        expect(assemble(rpc).today.proPayers).toBeUndefined();
        expect(() => overviewRpcSchema.parse({ ...proRpc, daily: days.map(day => ({ ...withPro(day), proPayers: -1 })) })).toThrow();
    });

    it('never divides by an unknown visitor count', () => {
        const overview = assembleConsoleOverview({
            rpc, visitors: EMPTY_VISITOR_METRICS,
            now: new Date('2026-11-19T05:00:00Z'), conversionSince: new Date('2026-11-18T15:00:00Z'),
        });
        expect(overview.conversion.ratePercent).toBeNull();
        expect(overview.activeUsersNow).toBeNull();
        expect(overview.visitorSource).toBe('unavailable');
    });
});

describe('console records helpers', () => {
    it('round-trips lead cursors and rejects tampered ones', () => {
        const cursor = encodeLeadCursor('2026-11-19T05:05:00.000+00:00', '123e4567-e89b-42d3-a456-426614174000');
        expect(decodeLeadCursor(cursor)).toEqual({
            createdAt: '2026-11-19T05:05:00.000+00:00', id: '123e4567-e89b-42d3-a456-426614174000',
        });
        expect(() => decodeLeadCursor('not-a-cursor')).toThrow(AdminConsoleCursorInvalidError);
    });

    it('normalizes gender values', () => {
        expect(displayGender('female')).toBe('여성');
        expect(displayGender('남성')).toBe('남성');
        expect(displayGender('other')).toBeNull();
    });
});

describe('console order status', () => {
    const base: AdminOrderRow = {
        orderId: '30000000-0000-4000-8000-000000000001', requestId: null, orderStatus: 'completed', preflightId: null, preflightScreenArchived: false, planId: 'basic',
        targetInstagramId: 't.one', excludedInstagramId: null, paidAt: '2026-11-18T00:00:00.000Z', paidAmountKrw: 14900,
        userName: null, gender: null, birthyear: null, attributionLabel: null, deviceLabel: null, bundle: null, costSnapshot: null,
    };
    const now = Date.parse('2026-11-20T00:00:00.000Z');

    it('keeps completed orders without a bundle visible but neutral', () => {
        expect(adminOrderStatus(base, now)).toMatchObject({ tone: 'none', label: '번들 없음' });
    });

    it('distinguishes waiting, running, and delayed analyses', () => {
        expect(adminOrderStatus({ ...base, orderStatus: 'analysis_in_progress' }, now)).toMatchObject({ tone: 'warn', label: '분석 지연' });
        expect(adminOrderStatus({ ...base, orderStatus: 'paid' }, now)).toMatchObject({ tone: 'warn', label: '분석 대기' });
        const recentOrder = { ...base, paidAt: '2026-11-19T20:00:00.000Z' };
        expect(adminOrderStatus({ ...recentOrder, orderStatus: 'paid' }, now)).toMatchObject({ tone: 'none', label: '분석 대기' });
        expect(adminOrderStatus({ ...recentOrder, orderStatus: 'analysis_in_progress' }, now))
            .toMatchObject({ tone: 'none', badgeTone: 'info', label: '분석 중' });
    });

    it('separates finished refunds from refunds that still need action', () => {
        expect(adminOrderStatus({ ...base, orderStatus: 'refunded' }, now).tone).toBe('none');
        expect(adminOrderStatus({ ...base, orderStatus: 'overflow_refund_required' }, now).tone).toBe('warn');
    });

    it('labels failed payments that have a recorded payment time', () => {
        expect(adminOrderStatus({ ...base, orderStatus: 'payment_failed' }, now))
            .toMatchObject({ tone: 'block', label: '결제 실패' });
    });

    it('keeps the filtered analysis badge aligned with the database time', () => {
        expect(adminOrderStatus({ ...base, orderStatus: 'analysis_in_progress', appliedAnalysisStatus: 'analysis_in_progress' }, now))
            .toMatchObject({ label: '분석 중' });
        expect(adminOrderStatus({ ...base, orderStatus: 'analysis_in_progress', appliedAnalysisStatus: 'precision_review' }, now))
            .toMatchObject({ label: '정밀 분석 필요' });
    });

    it('uses the bundle verdict when one exists', () => {
        expect(adminOrderStatus({ ...base, bundle: {
            version: 1, completenessStatus: 'inconsistent', gapCodes: [], costStatus: 'complete', knownUsd: 1, conservativeUsd: 1,
            assembledAt: '2026-11-18T00:00:00.000Z', retentionState: 'retained',
        } }, now)).toMatchObject({ tone: 'block', label: '차단' });
    });

    it('accepts the paid-refresh response that also carries the secondary snapshot', () => {
        const slots = ['primary', 'secondary', 'tertiary', 'quaternary', 'quinary', 'senary', 'septenary', 'octonary', 'nonary', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth'];
        const inventory = slots.map(slot => ({
            credentialSlot: slot, workloadRole: slot === 'secondary' ? 'paid' : 'free', healthState: 'healthy', freshnessState: 'fresh',
            monthlyLimitUsd: 5, monthlyUsageUsd: 1, effectiveRemainingUsd: 4,
            billingCycleStartAt: '2026-11-01T00:00:00.000Z', billingCycleEndAt: '2026-12-01T00:00:00.000Z', cycleResetAt: '2026-12-01T00:00:00.000Z',
            observedAt: '2026-11-19T00:00:00.000Z', refreshedAt: '2026-11-19T00:00:00.000Z', manuallyExcluded: false,
        }));
        expect(inventoryEnvelopeSchema.safeParse({ inventory }).success).toBe(true);
        expect(inventoryEnvelopeSchema.safeParse({ inventory, secondary: { credentialSlot: 'secondary' } }).success).toBe(true);
    });
});

describe('preflight status labels', () => {
    const lead = (patch: Partial<LeadInputRow>): LeadInputRow => ({
        inputAt: '2026-11-19T05:00:00.000Z', mappingStatus: 'anonymous_device', userName: null, attributionLabel: null,
        targetInstagramId: 't', excludedInstagramId: null, preflightId: null, preflightStatus: null, preflightStage: null,
        preflightErrorCode: null, preflightOutcomeAt: null, preflightFollowersCount: null, preflightFollowingCount: null,
        preflightIsPrivate: null, preflightRequiredPlanId: null, preflightScreenAvailable: false, ...patch,
    });

    it('shows missing status with or without a linked preflight', () => {
        expect(preflightStatusOf(lead({}))).toEqual({ tone: 'none', label: '기록 없음' });
        expect(preflightStatusOf(lead({ preflightId: '50000000-0000-4000-8000-000000000001' }))).toEqual({ tone: 'none', label: '기록 없음' });
        expect(preflightStatusOf(lead({ preflightId: '50000000-0000-4000-8000-000000000001', preflightStatus: 'completed' })).label).toBe('완료');
        expect(preflightStatusOf(lead({ preflightStatus: 'failed', preflightErrorCode: 'PROVIDER_TEMPORARY_FAILURE' }))).toEqual({ tone: 'block', label: '실패' });
        expect(preflightStatusOf(lead({ preflightStatus: 'failed', preflightErrorCode: 'TARGET_PRIVATE', preflightRestricted: true }))).toEqual({ tone: 'restricted', label: '제한' });
    });
});
