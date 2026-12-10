import { z } from 'zod';
import { CHERRY_EVENTS, PRODUCT_VISITOR_EVENTS, type OverviewProduct } from '../analytics-product-visits';

/**
 * Server-side reader for Amplitude's Dashboard REST API (visitor counts only).
 * Requires AMPLITUDE_API_KEY (or NEXT_PUBLIC_AMPLITUDE_API_KEY) and
 * AMPLITUDE_SECRET_KEY. Any failure yields null so the console shows "미상"
 * instead of inventing a number.
 */

const DEFAULT_BASE_URL = 'https://amplitude.com';
const REQUEST_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 60_000;
export type AmplitudeCredentials = Readonly<{ apiKey: string; secretKey: string; baseUrl: string }>;

export type VisitorSeriesPoint = Readonly<{ start: string; visitors: number }>;

export type AmplitudeVisitorMetrics = Readonly<{
    activeNow: number | null;
    daily: readonly VisitorSeriesPoint[] | null;
    weekly: readonly VisitorSeriesPoint[] | null;
    visitorsSinceConversion: number | null;
    /** Cherry only: who saw the plan card since the conversion start, the base of its conversion rate. */
    planViewersSinceConversion: number | null;
}>;

export const EMPTY_VISITOR_METRICS: AmplitudeVisitorMetrics = Object.freeze({
    activeNow: null, daily: null, weekly: null, visitorsSinceConversion: null, planViewersSinceConversion: null,
});

export function amplitudeCredentials(
    env: Record<string, string | undefined> = process.env,
): AmplitudeCredentials | null {
    const apiKey = (env.AMPLITUDE_API_KEY ?? env.NEXT_PUBLIC_AMPLITUDE_API_KEY)?.trim();
    const secretKey = env.AMPLITUDE_SECRET_KEY?.trim();
    if (!apiKey || !secretKey) return null;
    const baseUrl = env.AMPLITUDE_DASHBOARD_BASE_URL?.trim() || DEFAULT_BASE_URL;
    if (baseUrl !== DEFAULT_BASE_URL && baseUrl !== 'https://analytics.eu.amplitude.com') return null;
    return { apiKey, secretKey, baseUrl };
}

const count = z.number().finite().nonnegative();

const segmentationSchema = z.object({
    data: z.object({
        xValues: z.array(z.string()),
        series: z.array(z.array(count)),
        seriesCollapsed: z.array(z.array(z.object({ value: count }))).optional(),
    }),
});

/** Pairs Amplitude's xValues with the first series (no group-by is requested). */
export function parseSegmentationSeries(body: unknown): VisitorSeriesPoint[] | null {
    const parsed = segmentationSchema.safeParse(body);
    if (!parsed.success) return null;
    const values = parsed.data.data.series[0];
    if (!values || values.length !== parsed.data.data.xValues.length) return null;
    return parsed.data.data.xValues.map((start, index) => ({
        start: start.slice(0, 10),
        visitors: Math.round(values[index]!),
    }));
}

/** Unique users over the whole requested range (the bar-chart value). */
export function parseSegmentationTotal(body: unknown): number | null {
    const parsed = segmentationSchema.safeParse(body);
    const value = parsed.success ? parsed.data.data.seriesCollapsed?.[0]?.[0]?.value : undefined;
    return value === undefined ? null : Math.round(value);
}

/**
 * Visitors from a start hour to the end of that KST day, from an hourly uniques series. Amplitude dedupes uniques
 * only by whole days and ignores an hour in `start`, so each hour counts on its own: a visitor seen in two of those
 * hours counts twice.
 */
export function sumHourlyFrom(body: unknown, startHour: number): number | null {
    const parsed = segmentationSchema.safeParse(body);
    if (!parsed.success) return null;
    const values = parsed.data.data.series[0];
    if (!values || values.length !== parsed.data.data.xValues.length) return null;
    let total = 0;
    parsed.data.data.xValues.forEach((label, index) => {
        const hour = Number(/T(\d{2}):/.exec(label)?.[1] ?? Number.NaN);
        if (Number.isInteger(hour) && hour >= startHour) total += values[index]!;
    });
    return Math.round(total);
}

/** KST hour (0–23) of an instant. */
export function kstHour(value: Date): number {
    return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', hourCycle: 'h23' }).format(value));
}

/** Latest completed KST five-minute bucket. Segmentation also returns future buckets as zero. */
export function parseRealtimeActiveUsers(body: unknown, now: Date): number | null {
    const parsed = segmentationSchema.safeParse(body);
    if (!parsed.success) return null;
    const interval = 5 * 60_000;
    const start = Math.floor(now.getTime() / interval) * interval - interval;
    const index = parsed.data.data.xValues.findIndex(label => Date.parse(label + '+09:00') === start);
    return parsed.data.data.series[0]?.[index] ?? null;
}

/** YYYYMMDD in the given IANA time zone. */
export function amplitudeDate(value: Date, timeZone = 'Asia/Seoul'): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(value);
    return parts.replaceAll('-', '');
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

async function getJson(
    credentials: AmplitudeCredentials,
    path: string,
    params: Record<string, string>,
    fetchImpl: FetchLike,
): Promise<unknown | null> {
    const url = new URL(path, credentials.baseUrl);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const auth = Buffer.from(`${credentials.apiKey}:${credentials.secretKey}`).toString('base64');
    try {
        const response = await fetchImpl(url.toString(), {
            headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
            cache: 'no-store',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        return await response.json();
    } catch {
        return null;
    }
}

const closedWeekCache = new Map<string, { expiresAt: number; visitors: number }>();
const cache = new Map<OverviewProduct, { key: string; expiresAt: number; value: Promise<AmplitudeVisitorMetrics> }>();

export async function loadAmplitudeVisitorMetrics(input: {
    now: Date;
    conversionSince: Date;
    product?: OverviewProduct;
    env?: Record<string, string | undefined>;
    fetchImpl?: FetchLike;
}): Promise<AmplitudeVisitorMetrics> {
    const credentials = amplitudeCredentials(input.env);
    if (!credentials) return EMPTY_VISITOR_METRICS;
    const product = input.product ?? 'analyzer';
    const end = amplitudeDate(input.now);
    const conversionStart = amplitudeDate(input.conversionSince);
    const projectKey = `${credentials.baseUrl}:${credentials.apiKey}`;
    const cacheKey = `${end}:${conversionStart}:${projectKey}`;
    const cached = cache.get(product);
    if (!input.fetchImpl && cached?.key === cacheKey && cached.expiresAt > Date.now()) return cached.value;

    const dayMs = 86_400_000;
    const daysAgo = (days: number) => amplitudeDate(new Date(input.now.getTime() - days * dayMs));
    const event = JSON.stringify({
        event_type: '_all',
        filters: [{ subprop_type: 'event', subprop_key: 'event_type_value', subprop_op: 'is',
            subprop_value: PRODUCT_VISITOR_EVENTS[product] }],
    });
    const planEvent = JSON.stringify({ event_type: CHERRY_EVENTS.PLAN_VIEWED });
    const query = (start: string, finish: string, interval = '1', e = event) => getJson(credentials,
        '/api/2/events/segmentation', { e, m: 'uniques', i: interval, start, end: finish }, input.fetchImpl ?? fetch);

    /**
     * A window that starts at KST midnight is one deduped range. One that starts within a day (Cherry: 12/8 21:00)
     * takes that first day hour by hour from its start hour, plus the following whole days deduped: an upper bound,
     * since a visitor counted in more than one of those parts counts more than once.
     */
    async function loadVisitorsSince(dailyBody?: unknown, e = event): Promise<number | null> {
        const startHour = kstHour(input.conversionSince);
        if (startHour === 0) {
            return parseSegmentationTotal(conversionStart === daysAgo(13) && dailyBody !== undefined ? dailyBody : await query(conversionStart, end, '1', e));
        }
        const firstDay = sumHourlyFrom(await query(conversionStart, conversionStart, '-3600000', e), startHour);
        const nextDay = amplitudeDate(new Date(input.conversionSince.getTime() + dayMs));
        if (firstDay === null || nextDay > end) return firstDay;
        const rest = parseSegmentationTotal(await query(nextDay, end, '1', e));
        return rest === null ? null : firstDay + rest;
    }

    async function load(): Promise<AmplitudeVisitorMetrics> {
        const realtimeDate = amplitudeDate(new Date(input.now.getTime() - 5 * 60_000));
        // Each product uses at most two concurrent requests on the shared project.
        const [realtime, daily] = await Promise.all([
            query(realtimeDate, end, '-300000'), query(daysAgo(13), end),
        ]);
        const visitorsSinceConversion = await loadVisitorsSince(daily);
        // Cherry's conversion is payers over plan-card viewers: only about half of looked-up IDs can be registered.
        const planViewersSinceConversion = product === 'cherry' ? await loadVisitorsSince(undefined, planEvent) : null;
        for (const [key, entry] of closedWeekCache) {
            if (entry.expiresAt <= Date.now()) closedWeekCache.delete(key);
        }
        // Amplitude projects can start weeks on Sunday. Request collapsed uniques
        // over the actual Monday–Sunday windows instead of shifting Sunday counts.
        const kstDay = new Date(input.now.getTime() + 9 * 3_600_000).getUTCDay();
        const daysSinceMonday = (kstDay + 6) % 7;
        const weekly: VisitorSeriesPoint[] = [];
        for (let pair = 0; pair < 8; pair += 2) {
            const points = await Promise.all([pair, pair + 1].map(async week => {
                const offset = daysSinceMonday + (7 - week) * 7;
                const start = daysAgo(offset);
                const key = `${projectKey}:${product}:${start}`;
                const closed = week < 7 && !input.fetchImpl;
                let visitors = closed ? closedWeekCache.get(key)?.visitors ?? null : null;
                if (visitors === null) {
                    visitors = parseSegmentationTotal(await query(start, daysAgo(Math.max(0, offset - 6))));
                    if (closed && visitors !== null) {
                        closedWeekCache.set(key, { visitors, expiresAt: Date.now() + 3_600_000 });
                    }
                }
                return visitors === null ? [] : [{ start: start.replace(/^(....)(..)(..)$/, '$1-$2-$3'), visitors }];
            }));
            weekly.push(...points.flat());
        }
        const value = {
            activeNow: parseRealtimeActiveUsers(realtime, input.now),
            daily: parseSegmentationSeries(daily),
            weekly: weekly.length ? weekly : null,
            visitorsSinceConversion,
            planViewersSinceConversion,
        };
        return Object.values(value).every(metric => metric === null) ? EMPTY_VISITOR_METRICS : value;
    }

    const value = load();
    if (!input.fetchImpl) cache.set(product, { key: cacheKey, expiresAt: Date.now() + CACHE_TTL_MS, value });
    const metrics = await value;
    if (!input.fetchImpl && cache.get(product)?.value === value
        && (metrics.activeNow === null || !metrics.daily || metrics.weekly?.length !== 8 || metrics.visitorsSinceConversion === null
            || (product === 'cherry' && metrics.planViewersSinceConversion === null))) {
        cache.delete(product);
    }
    return metrics;
}
