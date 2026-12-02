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

export function conversionSince(env: Record<string, string | undefined> = process.env): Date {
    const configured = env.ADMIN_CONSOLE_CONVERSION_SINCE?.trim();
    const parsed = new Date(configured || DEFAULT_CONVERSION_SINCE);
    return Number.isNaN(parsed.getTime()) ? new Date(DEFAULT_CONVERSION_SINCE) : parsed;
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
    payers: nonNegativeInt,
    basicPayers: nonNegativeInt,
    standardPayers: nonNegativeInt,
    standardOnlyPayers: nonNegativeInt.optional(),
    plusPayers: nonNegativeInt.optional(),
    /** Reconciled Apify usage + metered AI estimates (all calls, paid or not). */
    knownCostUsd: usd,
    /** knownCostUsd plus max charge / pre-call estimate of unsettled calls. */
    conservativeCostUsd: usd,
    preflightCostUsd: usd,
    analysisCostUsd: usd,
    aiCostUsd: usd,
    unsettledCalls: nonNegativeInt,
});

export const overviewRpcSchema = z.object({
    signups: z.object({ total: nonNegativeInt, today: nonNegativeInt, last7Days: nonNegativeInt }),
    payersSinceConversion: nonNegativeInt,
    daily: z.array(bucketSchema).length(14),
    weekly: z.array(bucketSchema).length(8),
});

export type OverviewRpcPayload = z.infer<typeof overviewRpcSchema>;

const preflightTrendSchema = z.object({
    daily: z.record(day, z.number().int().nonnegative()),
    weekly: z.record(day, z.number().int().nonnegative()),
});

type PreflightTrend = z.infer<typeof preflightTrendSchema>;

export type ConsoleOverviewBucket = z.infer<typeof bucketSchema> & {
    visitors: number | null;
    preflightRequests: number | null;
};

export type ConsoleOverview = Readonly<{
    generatedAt: string;
    conversionSince: string;
    activeUsersNow: number | null;
    analysisWait: AdminAnalysisWait | null;
    customerQueue: PaidAnalysisQueueEstimate | null;
    signups: OverviewRpcPayload['signups'];
    conversion: Readonly<{ payers: number; visitors: number | null; ratePercent: number | null }>;
    today: ConsoleOverviewBucket;
    daily: readonly ConsoleOverviewBucket[];
    weekly: readonly ConsoleOverviewBucket[];
    visitorSource: 'amplitude' | 'unavailable';
}>;

function attachTrendMetrics(
    buckets: OverviewRpcPayload['daily'],
    visitors: AmplitudeVisitorMetrics['daily'],
    preflight: PreflightTrend['daily'] | undefined,
): ConsoleOverviewBucket[] {
    const byDay = new Map(visitors?.map(point => [point.start, point.visitors]));
    return buckets.map(bucket => ({
        ...bucket,
        visitors: byDay.get(bucket.start) ?? null,
        preflightRequests: preflight ? (preflight[bucket.start] ?? 0) : null,
    }));
}

/** Pure assembly so the arithmetic is testable without network or DB. */
export function assembleConsoleOverview(input: {
    rpc: OverviewRpcPayload;
    visitors: AmplitudeVisitorMetrics;
    preflight?: PreflightTrend;
    analysisWait?: AdminAnalysisWait | null;
    customerQueue?: PaidAnalysisQueueEstimate | null;
    now: Date;
    conversionSince: Date;
}): ConsoleOverview {
    const daily = attachTrendMetrics(input.rpc.daily, input.visitors.daily, input.preflight?.daily);
    const weekly = attachTrendMetrics(input.rpc.weekly, input.visitors.weekly, input.preflight?.weekly);
    const visitors = input.visitors.visitorsSinceConversion;
    const payers = input.rpc.payersSinceConversion;
    return {
        generatedAt: input.now.toISOString(),
        conversionSince: input.conversionSince.toISOString(),
        activeUsersNow: input.visitors.activeNow,
        analysisWait: input.analysisWait ?? null,
        customerQueue: input.customerQueue ?? null,
        signups: input.rpc.signups,
        conversion: {
            payers,
            visitors,
            ratePercent: visitors && visitors > 0 ? Math.round((payers / visitors) * 10_000) / 100 : null,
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
    const parsed = preflightTrendSchema.safeParse(data);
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
}): Promise<ConsoleOverview> {
    const now = input.now ?? new Date();
    const since = conversionSince(input.env);
    const nowIso = now.toISOString();
    const cherry = input.product === 'cherry';
    const [rpcResult, visitors, preflight, analysisWait, customerQueue] = await Promise.all([
        input.client.rpc(cherry ? 'load_admin_cherry_overview' : 'load_admin_console_overview', {
            p_now: nowIso,
            p_conversion_since: since.toISOString(),
        }),
        loadAmplitudeVisitorMetrics({ product: input.product, now, conversionSince: since, env: input.env })
            .catch(() => EMPTY_VISITOR_METRICS),
        cherry ? undefined : loadPreflightTrend(input.client, nowIso).catch(() => undefined),
        cherry ? null : loadAnalysisWait(input.client, nowIso).catch(() => null),
        cherry ? null : loadCustomerQueue(input.client, nowIso, input.env).catch(() => null),
    ]);
    if (rpcResult.error) throw new Error('ADMIN_CONSOLE_OVERVIEW_UNAVAILABLE');
    const rpc = overviewRpcSchema.parse(rpcResult.data);
    return assembleConsoleOverview({ rpc, visitors, preflight, analysisWait, customerQueue, now, conversionSince: since });
}
