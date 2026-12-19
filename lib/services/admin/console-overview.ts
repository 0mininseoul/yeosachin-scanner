import type { OverviewProduct } from '../analytics-product-visits';
import { z } from 'zod';
import { adminAnalysisWaitSchema, type AdminAnalysisWait } from '@/lib/contracts/admin-analysis-wait';
import { paidAnalysisQueueEstimateSchema, type PaidAnalysisQueueEstimate } from '@/lib/contracts/paid-analysis-queue';
import { isEarlybirdAutomaticCheckoutEnabled } from '@/lib/services/earlybird/automatic-checkout';
import {
    EMPTY_VISITOR_METRICS,
    loadAmplitudeVisitorMetrics,
    type AmplitudeVisitorMetrics,
} from '@/lib/services/admin/amplitude-dashboard';

/** Start of the visitor → payer conversion window (11/19 00:00 KST). */
export const DEFAULT_CONVERSION_SINCE = '2026-11-19T00:00:00+09:00';
/**
 * Cherry's rate is payers over plan-card viewers (owner, 2026-12-10), so it counts from the first hour with a plan-card
 * view (cherry_plan_viewed, 12/9 03:00 KST). It used to count visitors from the sales reopening at 12/8 21:00.
 */
export const CHERRY_CONVERSION_SINCE = '2026-12-09T03:00:00+09:00';

export function conversionSince(env: Record<string, string | undefined> = process.env, product?: OverviewProduct): Date {
    const cherry = product === 'cherry';
    const fallback = cherry ? CHERRY_CONVERSION_SINCE : DEFAULT_CONVERSION_SINCE;
    const configured = (cherry ? env.CHERRY_CONSOLE_CONVERSION_SINCE : env.ADMIN_CONSOLE_CONVERSION_SINCE)?.trim();
    const parsed = new Date(configured || fallback);
    return Number.isNaN(parsed.getTime()) ? new Date(fallback) : parsed;
}

type RpcClient = {
    rpc(name: string, params: Record<string, unknown>): PromiseLike<{
        data: unknown;
        error: { message?: string; code?: string } | null;
    }>;
};

const usd = z.coerce.number().finite().nonnegative();
const nonNegativeInt = z.coerce.number().int().nonnegative();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const bucketSchema = z.object({
    start: day,
    signups: nonNegativeInt.optional(),
    payers: nonNegativeInt,
    basicPayers: nonNegativeInt,
    standardPayers: nonNegativeInt,
    standardOnlyPayers: nonNegativeInt.optional(),
    plusPayers: nonNegativeInt.optional(),
    proPayers: nonNegativeInt.optional(),
    /** Reconciled Apify usage + metered AI estimates (all calls, paid or not). */
    knownCostUsd: usd,
    /** knownCostUsd plus max charge / pre-call estimate of unsettled calls. */
    conservativeCostUsd: usd,
    apifyConservativeCostUsd: usd.optional(),
    apifyKnownCostUsd: usd.optional(),
    preflightCostUsd: usd,
    analysisCostUsd: usd,
    aiCostUsd: usd,
    unsettledCalls: nonNegativeInt,
});

export const overviewRpcSchema = z.object({
    signups: z.object({ total: nonNegativeInt, today: nonNegativeInt, last7Days: nonNegativeInt }),
    payersSinceConversion: nonNegativeInt,
    /** Cherry only: paid subscriptions running now, and those among them that will not renew. */
    subscribers: z.object({ total: nonNegativeInt, canceling: nonNegativeInt }).optional(),
    daily: z.array(bucketSchema).length(14),
    weekly: z.array(bucketSchema).length(8),
});

export type OverviewRpcPayload = z.infer<typeof overviewRpcSchema>;

const bucketedTrendSchema = z.object({
    daily: z.record(day, z.number().int().nonnegative()),
    weekly: z.record(day, z.number().int().nonnegative()),
});

type PreflightTrend = z.infer<typeof bucketedTrendSchema>;

const revenueTrendSchema = bucketedTrendSchema.extend({
    since: day,
    totalKrw: nonNegativeInt,
});

type RevenueTrend = z.infer<typeof revenueTrendSchema>;

export type ConsoleOverviewBucket = z.infer<typeof bucketSchema> & {
    visitors: number | null;
    preflightRequests: number | null;
    revenueKrw: number | null;
    /** Cherry only: everyone who had joined by the bucket's end (now for the current bucket). */
    cumulativeSignups?: number;
};

/** First sign-ins by KST day from `since` up to now, and how many came before `since` (Cherry's members). */
export type MemberJoins = Readonly<{ since: string; before: number; days: readonly string[] }>;

function kstDay(at: Date): string {
    return new Date(at.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
}

/** Everyone who had signed in by now, and those who first did today or in the last 7 KST days (today included). */
export function memberSignups(joins: MemberJoins, now: Date): OverviewRpcPayload['signups'] {
    const today = kstDay(now);
    const weekStart = addDays(today, -6);
    return {
        total: joins.before + joins.days.length,
        today: joins.days.filter(day => day === today).length,
        last7Days: joins.days.filter(day => day >= weekStart).length,
    };
}

function addDays(day: string, days: number): string {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

/**
 * New members in each bucket and the running total at its end. Left as it was when the joins start after a bucket,
 * so a total is never short.
 */
export function attachMemberJoins(buckets: readonly ConsoleOverviewBucket[], joins: MemberJoins | undefined, spanDays: number): ConsoleOverviewBucket[] {
    if (!joins || buckets.some(bucket => bucket.start < joins.since)) return [...buckets];
    return buckets.map(bucket => {
        const end = addDays(bucket.start, spanDays);
        return {
            ...bucket,
            signups: joins.days.filter(day => day >= bucket.start && day < end).length,
            cumulativeSignups: joins.before + joins.days.filter(day => day < end).length,
        };
    });
}

export type ConsoleOverview = Readonly<{
    generatedAt: string;
    conversionSince: string;
    activeUsersNow: number | null;
    analysisWait: AdminAnalysisWait | null;
    customerQueue: PaidAnalysisQueueEstimate | null;
    /** Cherry counts everyone who has signed in to Cherry, as its 가입 유저 chart does; null when those cannot be read. */
    signups: OverviewRpcPayload['signups'] | null;
    subscribers: NonNullable<OverviewRpcPayload['subscribers']> | null;
    /** The analyzer divides by visitors; Cherry by plan-card viewers (`planViewers`). */
    conversion: Readonly<{ payers: number; visitors: number | null; planViewers: number | null; base: 'visitors' | 'plan_viewers'; ratePercent: number | null }>;
    revenue: Pick<RevenueTrend, 'since' | 'totalKrw'> | null;
    today: ConsoleOverviewBucket;
    daily: readonly ConsoleOverviewBucket[];
    weekly: readonly ConsoleOverviewBucket[];
    visitorSource: 'amplitude' | 'unavailable';
}>;

function attachTrendMetrics(
    buckets: OverviewRpcPayload['daily'],
    visitors: AmplitudeVisitorMetrics['daily'],
    preflight: PreflightTrend['daily'] | undefined,
    revenue: RevenueTrend['daily'] | undefined,
): ConsoleOverviewBucket[] {
    const byDay = new Map(visitors?.map(point => [point.start, point.visitors]));
    return buckets.map(bucket => ({
        ...bucket,
        visitors: byDay.get(bucket.start) ?? null,
        preflightRequests: preflight ? (preflight[bucket.start] ?? 0) : null,
        revenueKrw: revenue?.[bucket.start] ?? null,
    }));
}

/** Pure assembly so the arithmetic is testable without network or DB. */
export function assembleConsoleOverview(input: {
    rpc: OverviewRpcPayload;
    visitors: AmplitudeVisitorMetrics;
    preflight?: PreflightTrend;
    revenue?: RevenueTrend;
    memberJoins?: MemberJoins;
    analysisWait?: AdminAnalysisWait | null;
    customerQueue?: PaidAnalysisQueueEstimate | null;
    now: Date;
    conversionSince: Date;
    product?: OverviewProduct;
}): ConsoleOverview {
    const daily = attachMemberJoins(attachTrendMetrics(input.rpc.daily, input.visitors.daily, input.preflight?.daily, input.revenue?.daily), input.memberJoins, 1);
    const weekly = attachMemberJoins(attachTrendMetrics(input.rpc.weekly, input.visitors.weekly, input.preflight?.weekly, input.revenue?.weekly), input.memberJoins, 7);
    const visitors = input.visitors.visitorsSinceConversion;
    const planViewers = input.visitors.planViewersSinceConversion;
    const base = input.product === 'cherry' ? 'plan_viewers' : 'visitors';
    const denominator = base === 'plan_viewers' ? planViewers : visitors;
    const payers = input.rpc.payersSinceConversion;
    return {
        generatedAt: input.now.toISOString(),
        conversionSince: input.conversionSince.toISOString(),
        revenue: input.revenue ? { since: input.revenue.since, totalKrw: input.revenue.totalKrw } : null,
        activeUsersNow: input.visitors.activeNow,
        analysisWait: input.analysisWait ?? null,
        customerQueue: input.customerQueue ?? null,
        // The RPC counts only Cherry sign-ups; the card counts the same people as the chart, or says it cannot.
        signups: input.product === 'cherry'
            ? (input.memberJoins && input.memberJoins.since <= addDays(kstDay(input.now), -6) ? memberSignups(input.memberJoins, input.now) : null)
            : input.rpc.signups,
        subscribers: input.rpc.subscribers ?? null,
        conversion: {
            payers,
            visitors,
            planViewers,
            base,
            ratePercent: denominator && denominator > 0 ? Math.round((payers / denominator) * 10_000) / 100 : null,
        },
        today: daily[daily.length - 1]!,
        daily,
        weekly,
        visitorSource: input.visitors === EMPTY_VISITOR_METRICS ? 'unavailable' : 'amplitude',
    };
}

async function loadPreflightTrend(client: RpcClient, now: string): Promise<PreflightTrend | undefined> {
    const { data, error } = await client.rpc('load_admin_preflight_trend', { p_now: now });
    if (error) return undefined;
    const parsed = bucketedTrendSchema.safeParse(data);
    return parsed.success ? parsed.data : undefined;
}

async function loadRevenueTrend(client: RpcClient, now: string, cherry: boolean): Promise<RevenueTrend | undefined> {
    const { data, error } = await client.rpc(cherry ? 'load_admin_cherry_revenue_trend' : 'load_admin_analyzer_revenue_trend', { p_now: now });
    if (error) return undefined;
    const parsed = revenueTrendSchema.safeParse(data);
    return parsed.success ? parsed.data : undefined;
}

async function loadAnalysisWait(client: RpcClient, now: string): Promise<AdminAnalysisWait | null> {
    const { data, error } = await client.rpc('load_admin_analysis_wait', { p_now: now });
    if (error) return null;
    const parsed = adminAnalysisWaitSchema.safeParse(data);
    return parsed.success ? parsed.data : null;
}

async function loadCustomerQueue(client: RpcClient, now: string, env?: Record<string, string | undefined>): Promise<PaidAnalysisQueueEstimate | null> {
    if (!isEarlybirdAutomaticCheckoutEnabled(now, { env })) return { waiting: false };
    const { data, error } = await client.rpc('load_admin_paid_analysis_queue_v1', {});
    if (error) return null;
    const parsed = paidAnalysisQueueEstimateSchema.safeParse(data);
    return parsed.success ? parsed.data : null;
}

export async function loadConsoleOverview(input: {
    client: RpcClient;
    product?: OverviewProduct;
    now?: Date;
    env?: Record<string, string | undefined>;
    /** Cherry's 가입 유저 chart: first sign-ins from a KST day. Without it the chart's values stay unknown. */
    loadMemberJoins?: (since: string, now: Date) => Promise<MemberJoins>;
}): Promise<ConsoleOverview> {
    const now = input.now ?? new Date();
    const since = conversionSince(input.env, input.product);
    const nowIso = now.toISOString();
    const cherry = input.product === 'cherry';
    // Before the earliest bucket either series can start (the weekly one, at most 55 days back).
    const joinsSince = addDays(kstDay(now), -62);
    const [rpcResult, visitors, preflight, analysisWait, customerQueue, revenue, memberJoins] = await Promise.all([
        input.client.rpc(cherry ? 'load_admin_cherry_overview' : 'load_admin_console_overview', {
            p_now: nowIso,
            p_conversion_since: since.toISOString(),
        }),
        loadAmplitudeVisitorMetrics({ product: input.product, now, conversionSince: since, env: input.env })
            .catch(() => EMPTY_VISITOR_METRICS),
        cherry ? undefined : loadPreflightTrend(input.client, nowIso).catch(() => undefined),
        cherry ? null : loadAnalysisWait(input.client, nowIso).catch(() => null),
        cherry ? null : loadCustomerQueue(input.client, nowIso, input.env).catch(() => null),
        loadRevenueTrend(input.client, nowIso, cherry).catch(() => undefined),
        cherry && input.loadMemberJoins ? input.loadMemberJoins(joinsSince, now).catch(() => undefined) : undefined,
    ]);
    if (rpcResult.error) throw new Error('ADMIN_CONSOLE_OVERVIEW_UNAVAILABLE');
    const rpc = overviewRpcSchema.parse(rpcResult.data);
    return assembleConsoleOverview({
        rpc, visitors, preflight, analysisWait, customerQueue, revenue, memberJoins, now, conversionSince: since, product: input.product,
    });
}
