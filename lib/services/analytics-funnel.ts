import { RESULT_SHARE_CAMPAIGN, RESULT_SHARE_CHANNELS } from './result-share';

export type RelationshipBucket =
    | 'unknown'
    | '0_400'
    | '401_800'
    | '801_1200'
    | '1201_1500'
    | 'over_1500';

export type AnalyticsErrorCode =
    | 'INTERNAL_ERROR'
    | 'HANDLE_FORMAT_INVALID'
    | 'NETWORK_ERROR'
    | 'NOT_FOUND'
    | 'TARGET_NOT_FOUND'
    | 'TARGET_PRIVATE'
    | 'PLAN_CAPACITY_EXCEEDED'
    | 'EXCLUSION_RULE_VIOLATION'
    | 'PROVIDER_ERROR'
    | 'PROVIDER_TEMPORARY_FAILURE'
    | 'RATE_LIMITED'
    | 'TIMEOUT'
    | 'UNAUTHORIZED'
    | 'UNKNOWN'
    | 'VALIDATION_ERROR';

export type PreflightAnalyticsOutcome = 'succeeded' | 'blocked' | 'failed';

const PREFLIGHT_BUSINESS_BLOCK_CODES = new Set([
    'TARGET_NOT_FOUND',
    'TARGET_PRIVATE',
    'TARGET_UNSUPPORTED',
    'OVER_PLUS_CAPACITY',
    'BETA_CAPACITY_UNAVAILABLE',
]);

export function classifyPreflightAnalyticsOutcome(
    status: 'ready' | 'blocked',
    code?: string,
): PreflightAnalyticsOutcome {
    if (status === 'ready') return 'succeeded';
    return code && PREFLIGHT_BUSINESS_BLOCK_CODES.has(code) ? 'blocked' : 'failed';
}

export function classifyPreflightRequestAnalyticsOutcome(
    status: number,
): Extract<PreflightAnalyticsOutcome, 'blocked' | 'failed'> {
    return status >= 400 && status < 500 ? 'blocked' : 'failed';
}

export interface AnalyticsStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

const MAX_DURATION_MS = 86_400_000;
const CANONICAL_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REGISTERED_ERROR_CODES = new Set<AnalyticsErrorCode>([
    'INTERNAL_ERROR',
    'HANDLE_FORMAT_INVALID',
    'NETWORK_ERROR',
    'NOT_FOUND',
    'TARGET_NOT_FOUND',
    'TARGET_PRIVATE',
    'PLAN_CAPACITY_EXCEEDED',
    'EXCLUSION_RULE_VIOLATION',
    'PROVIDER_ERROR',
    'PROVIDER_TEMPORARY_FAILURE',
    'RATE_LIMITED',
    'TIMEOUT',
    'UNAUTHORIZED',
    'UNKNOWN',
    'VALIDATION_ERROR',
]);

const DOMAIN_ERROR_CODES: Readonly<Record<string, AnalyticsErrorCode>> = {
    INVALID_REQUEST: 'HANDLE_FORMAT_INVALID',
    TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
    TARGET_PRIVATE: 'TARGET_PRIVATE',
    TARGET_UNSUPPORTED: 'HANDLE_FORMAT_INVALID',
    OVER_PLUS_CAPACITY: 'PLAN_CAPACITY_EXCEEDED',
    EXCLUSION_REQUIRED: 'EXCLUSION_RULE_VIOLATION',
    INVALID_EXCLUSION: 'EXCLUSION_RULE_VIOLATION',
    PLAN_UPGRADE_REQUIRED: 'VALIDATION_ERROR',
    RELATIONSHIP_INCOMPLETE: 'PROVIDER_TEMPORARY_FAILURE',
    PROFILE_EVIDENCE_INCOMPLETE: 'PROVIDER_TEMPORARY_FAILURE',
    QUEUE_UNAVAILABLE: 'PROVIDER_ERROR',
    PROVIDER_ERROR: 'PROVIDER_TEMPORARY_FAILURE',
    AI_RATE_LIMITED: 'RATE_LIMITED',
    AI_AMBIGUOUS_RESULT: 'PROVIDER_ERROR',
    ANALYSIS_FAILED: 'INTERNAL_ERROR',
};

const ATTRIBUTION_VALUES = {
    medium: new Set(['direct', 'organic', 'paid_social', 'referral']),
    campaign: new Set(['launch_2026', RESULT_SHARE_CAMPAIGN]),
    content: new Set(['hero-a', ...RESULT_SHARE_CHANNELS]),
    term: new Set(['detector']),
} as const;

const ATTRIBUTION_SOURCE_ALIASES = new Map<string, string>([
    ['chatgpt.com', 'chatgpt'],
    ['thread', 'threads'],
    ['threads.net', 'threads'],
    ['twitter', 'x'],
    ['twitter.com', 'x'],
    ['x.com', 'x'],
    ['everytime.kr', 'everytime'],
]);

const SHARED_ATTRIBUTION_KEY = 'amplitude:attribution:shared_result';

export function markSharedAttribution(storage: AnalyticsStorage | null | undefined): boolean {
    if (!storage) return false;
    try {
        storage.setItem(SHARED_ATTRIBUTION_KEY, '1');
        return true;
    } catch {
        return false;
    }
}

export function currentAttributionSource(
    storage: AnalyticsStorage | null | undefined,
): 'shared' | undefined {
    if (!storage) return undefined;
    try {
        return storage.getItem(SHARED_ATTRIBUTION_KEY) === '1' ? 'shared' : undefined;
    } catch {
        return undefined;
    }
}

export function relationshipBucket(value: number | null | undefined): RelationshipBucket {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'unknown';
    if (value <= 400) return '0_400';
    if (value <= 800) return '401_800';
    if (value <= 1_200) return '801_1200';
    if (value <= 1_500) return '1201_1500';
    return 'over_1500';
}

export function normalizeAttributionSource(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized.length > 64) return undefined;
    return ATTRIBUTION_SOURCE_ALIASES.get(normalized) ?? normalized;
}

export function readAttribution(search: string): {
    source?: string;
    medium?: string;
    campaign?: string;
    content?: string;
    term?: string;
} {
    const params = new URLSearchParams(search);
    const hasAttribution = [
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'utm_content',
        'utm_term',
    ].some(key => params.has(key));
    if (!hasAttribution) return { source: 'direct', medium: 'direct' };

    const result: ReturnType<typeof readAttribution> = {};
    const source = normalizeAttributionSource(params.get('utm_source'));
    if (source) result.source = source;

    for (const [property, queryKey] of [
        ['medium', 'utm_medium'],
        ['campaign', 'utm_campaign'],
        ['content', 'utm_content'],
        ['term', 'utm_term'],
    ] as const) {
        const value = params.get(queryKey)?.trim().toLowerCase();
        if (value && ATTRIBUTION_VALUES[property].has(value as never)) {
            result[property] = value;
        }
    }
    if (source === 'chatgpt' && !params.has('utm_medium')) result.medium = 'referral';
    return result;
}

export function readAnalyticsAttribution(
    search: string,
    storage?: AnalyticsStorage | null,
): ReturnType<typeof readAttribution> {
    const attribution = readAttribution(search);
    const source = currentAttributionSource(storage);
    return source ? { ...attribution, source, medium: 'referral' } : attribution;
}

export function safeAnalyticsErrorCode(value: unknown): AnalyticsErrorCode {
    if (value instanceof TypeError) return 'NETWORK_ERROR';

    let candidate: unknown = value;
    if (value && typeof value === 'object' && !Array.isArray(value) && 'code' in value) {
        candidate = value.code;
    }
    if (typeof candidate !== 'string') return 'UNKNOWN';
    if (REGISTERED_ERROR_CODES.has(candidate as AnalyticsErrorCode)) {
        return candidate as AnalyticsErrorCode;
    }
    return DOMAIN_ERROR_CODES[candidate] ?? 'UNKNOWN';
}

export function safeAnalyticsHttpErrorCode(
    status: number,
    payload: unknown,
): AnalyticsErrorCode {
    const payloadCode = safeAnalyticsErrorCode(payload);
    if (payloadCode !== 'UNKNOWN') return payloadCode;
    if (status === 401 || status === 403) return 'UNAUTHORIZED';
    if (status === 404) return 'NOT_FOUND';
    if (status === 408 || status === 504) return 'TIMEOUT';
    if (status === 429) return 'RATE_LIMITED';
    if (status >= 500) return 'INTERNAL_ERROR';
    if (status >= 400) return 'VALIDATION_ERROR';
    return 'UNKNOWN';
}

export function boundedDurationMs(startedAt: number, finishedAt: number): number {
    if (!Number.isFinite(startedAt)) return 0;
    if (!Number.isFinite(finishedAt)) return MAX_DURATION_MS;
    return Math.min(MAX_DURATION_MS, Math.max(0, Math.floor(finishedAt - startedAt)));
}

export function trustedDurationMs(
    startedAt: number | null | undefined,
    finishedAt: number,
): number | undefined {
    if (
        typeof startedAt !== 'number'
        || !Number.isFinite(startedAt)
        || startedAt <= 0
        || !Number.isFinite(finishedAt)
        || finishedAt < startedAt
    ) return undefined;
    return boundedDurationMs(startedAt, finishedAt);
}

export function availableAnalyticsStorage(): AnalyticsStorage | null {
    if (typeof window === 'undefined') return null;
    try {
        return window.sessionStorage;
    } catch {
        return null;
    }
}

export function tryClaimAnalyticsEvent(
    storage: AnalyticsStorage | null | undefined,
    key: string,
): boolean {
    if (!storage) return true;
    try {
        if (storage.getItem(key) === '1') return false;
        storage.setItem(key, '1');
        return true;
    } catch {
        return true;
    }
}

export function landingViewEventKey(): string {
    return 'amplitude:landing_viewed';
}

export function analysisStartedAtKey(requestId: string): string {
    return `amplitude:analysis_started_at:${requestId}`;
}

export function preflightStartedAtKey(preflightId: string): string {
    return `amplitude:preflight_started_at:${preflightId}`;
}

function readPersistedStartedAt(
    storage: AnalyticsStorage | null | undefined,
    key: string,
): number | null {
    if (!storage) return null;
    try {
        const startedAt = Number(storage.getItem(key));
        return Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null;
    } catch {
        return null;
    }
}

export function persistPreflightStartedAt(
    storage: AnalyticsStorage | null | undefined,
    preflightId: string,
    startedAt: number,
): boolean {
    if (
        !storage
        || !CANONICAL_REQUEST_ID.test(preflightId)
        || !Number.isFinite(startedAt)
        || startedAt <= 0
    ) return false;
    try {
        storage.setItem(preflightStartedAtKey(preflightId), String(Math.floor(startedAt)));
        return true;
    } catch {
        return false;
    }
}

export function readPreflightStartedAt(
    storage: AnalyticsStorage | null | undefined,
    preflightId: string,
): number | null {
    if (!CANONICAL_REQUEST_ID.test(preflightId)) return null;
    return readPersistedStartedAt(storage, preflightStartedAtKey(preflightId));
}

export function analysisStartedEventKey(requestId: string): string {
    return `amplitude:analysis_started:${requestId}`;
}

export function claimAnalysisStart(
    storage: AnalyticsStorage | null | undefined,
    requestId: string,
    startedAt: number,
): boolean {
    if (!CANONICAL_REQUEST_ID.test(requestId)) return false;
    if (!tryClaimAnalyticsEvent(storage, analysisStartedEventKey(requestId))) return false;
    if (storage) {
        try {
            const safeStartedAt = Number.isFinite(startedAt)
                ? Math.max(0, Math.floor(startedAt))
                : Date.now();
            storage.setItem(analysisStartedAtKey(requestId), String(safeStartedAt));
        } catch {
            // Timing is best-effort and must not affect the product flow.
        }
    }
    return true;
}

export function claimObservedAnalysisStart(
    storage: AnalyticsStorage | null | undefined,
    expectedRequestId: string,
    observation: {
        requestId: string;
        status: 'pending' | 'processing' | 'completed' | 'failed';
    },
    startedAt: number,
): boolean {
    if (
        observation.requestId !== expectedRequestId
        || (observation.status !== 'pending' && observation.status !== 'processing')
    ) return false;
    return claimAnalysisStart(storage, expectedRequestId, startedAt);
}

export function readAnalysisStartedAt(
    storage: AnalyticsStorage | null | undefined,
    requestId: string,
): number | null {
    if (!CANONICAL_REQUEST_ID.test(requestId)) return null;
    return readPersistedStartedAt(storage, analysisStartedAtKey(requestId));
}

export function analysisCompletedEventKey(requestId: string): string {
    return `amplitude:analysis_completed:${requestId}`;
}

export function preflightOutcomeEventKey(
    outcome: PreflightAnalyticsOutcome,
    preflightId: string,
): string {
    return `amplitude:preflight_${outcome}:${preflightId}`;
}
