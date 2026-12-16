'use client';

import { PLAN_IDS } from '@/lib/domain/analysis/plan-catalog';
import { RESULT_SHARE_CAMPAIGN, RESULT_SHARE_CHANNELS } from './result-share';
import { ARCHIVE_NOTICE_EVENTS, CHERRY_EVENTS, EVENTS, PRECHECKOUT_EVENTS, PRODUCT_PAGE_EVENTS, REVENUE_SHARE_EVENTS } from './analytics-product-visits';
export { ARCHIVE_NOTICE_EVENTS, CHERRY_EVENTS, EVENTS, PRECHECKOUT_EVENTS, REVENUE_SHARE_EVENTS };
import { isDevUiTelemetryDisabled } from '@/lib/constants/dev-ui';
import {
    availableAnalyticsStorage,
    normalizeAttributionSource,
    tryClaimAnalyticsEvent,
} from './analytics-funnel';

export type AnalyticsEvent = (typeof PRODUCT_PAGE_EVENTS)[keyof typeof PRODUCT_PAGE_EVENTS]
    | (typeof EVENTS)[keyof typeof EVENTS]
    | (typeof CHERRY_EVENTS)[keyof typeof CHERRY_EVENTS]
    | (typeof PRECHECKOUT_EVENTS)[keyof typeof PRECHECKOUT_EVENTS]
    | (typeof REVENUE_SHARE_EVENTS)[keyof typeof REVENUE_SHARE_EVENTS]
    | (typeof ARCHIVE_NOTICE_EVENTS)[keyof typeof ARCHIVE_NOTICE_EVENTS];
export type AnalyticsAuthProvider = 'google' | 'kakao';
export type AnalyticsShareChannel = 'clipboard' | 'instagram_dm' | 'kakao' | 'web_share';
export type PrecheckoutAnalyticsEvent =
    (typeof PRECHECKOUT_EVENTS)[keyof typeof PRECHECKOUT_EVENTS];

type UnifiedSdk = typeof import('@amplitude/unified');
type AnalyticsScalar = string | number | boolean;
type AnalyticsProperties = Record<string, AnalyticsScalar>;

type PropertyName =
    | 'amount_krw'
    | 'attribution_source'
    | 'campaign'
    | 'checked'
    | 'cherry_gift'
    | 'cherry_term'
    | 'concept'
    | 'consent'
    | 'consents_ready'
    | 'content'
    | 'decision'
    | 'demo_mode'
    | 'duration_ms'
    | 'after_graph_ms'
    | 'duration_range'
    | 'earlybird_gift'
    | 'empty_feed'
    | 'gender_answer'
    | 'estimate_version'
    | 'error_code'
    | 'followers_bucket'
    | 'fallback_reason'
    | 'following_bucket'
    | 'gender_confirmation_outcome'
    | 'is_shared'
    | 'lookup_result'
    | 'medium'
    | 'notice_dismiss_scope'
    | 'order_id'
    | 'parent_state'
    | 'payment_provider'
    | 'placement'
    | 'plan_id'
    | 'preflight_id'
    | 'provider'
    | 'reason'
    | 'renewal'
    | 'request_id'
    | 'required_plan_id'
    | 'result_count'
    | 'resume_outcome'
    | 'resumed'
    | 'share_channel'
    | 'share_outcome'
    | 'signed_in'
    | 'source'
    | 'stage'
    | 'status'
    | 'term'
    | 'trigger'
    | 'variant';

type PropertyValidator = (value: unknown) => AnalyticsScalar | undefined;

const API_KEY_PATTERN = /^[0-9a-f]{32}$/i;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_QUEUED_EVENTS = 50;
// Navigation to an external checkout/result page can unload the document before the
// Unified SDK's asynchronous timeline reaches its transport. Keep this best-effort wait
// short enough that it cannot add a material delay to the product flow.
const ANALYTICS_FLUSH_TIMEOUT_MS = 500;
const ANALYTICS_IDENTITY_WAIT_INTERVAL_MS = 25;
const SESSION_REPLAY_MAX_SAMPLE_RATE = 1;
const SESSION_REPLAY_SAFE_PATHS = new Set([
    '/',
    '/privacy',
    '/terms',
    '/login',
    '/analyze',
    '/betatest',
    '/earlybird',
    '/mypage',
    '/cherry',
]);
const SESSION_REPLAY_DYNAMIC_PATHS = [
    /^\/progress\/[^/]+$/,
    /^\/result\/[^/]+$/,
    /^\/share\/[^/]+$/,
] as const;
type ReplayUgcFilterRule = { selector: string; replacement: string };
// The installed replay SDK applies these local rules before persisting replay meta, click, and
// scroll URLs. Every production alias is covered without coupling this bundle to a hostname.
const SESSION_REPLAY_UGC_FILTER_RULES: readonly ReplayUgcFilterRule[] = [
    { selector: 'http://*/progress/*', replacement: '/progress/:requestId' },
    { selector: 'https://*/progress/*', replacement: '/progress/:requestId' },
    { selector: 'http://*/result/*', replacement: '/result/:requestId' },
    { selector: 'https://*/result/*', replacement: '/result/:requestId' },
    { selector: 'http://*/share/*', replacement: '/share/:token' },
    { selector: 'https://*/share/*', replacement: '/share/:token' },
    { selector: 'http://*/privacy*', replacement: '/privacy' },
    { selector: 'https://*/privacy*', replacement: '/privacy' },
    { selector: 'http://*/terms*', replacement: '/terms' },
    { selector: 'https://*/terms*', replacement: '/terms' },
    { selector: 'http://*/login*', replacement: '/login' },
    { selector: 'https://*/login*', replacement: '/login' },
    { selector: 'http://*/analyze*', replacement: '/analyze' },
    { selector: 'https://*/analyze*', replacement: '/analyze' },
    { selector: 'http://*/betatest*', replacement: '/betatest' },
    { selector: 'https://*/betatest*', replacement: '/betatest' },
    { selector: 'http://*/earlybird*', replacement: '/earlybird' },
    { selector: 'https://*/earlybird*', replacement: '/earlybird' },
    { selector: 'http://*/mypage*', replacement: '/mypage' },
    { selector: 'https://*/mypage*', replacement: '/mypage' },
    { selector: 'http://*/cherry*', replacement: '/cherry' },
    { selector: 'https://*/cherry*', replacement: '/cherry' },
    { selector: 'http://*/?*', replacement: '/' },
    { selector: 'https://*/?*', replacement: '/' },
    { selector: 'http://*/', replacement: '/' },
    { selector: 'https://*/', replacement: '/' },
];
// `light` is the least restrictive privacy level supported by the installed SDK. It leaves
// ordinary page text and media visible while retaining the SDK's built-in handling for
// sensitive input types. Application markers are reserved for the few dynamic identity areas.
const SESSION_REPLAY_PRIVACY_CONFIG = {
    defaultMaskLevel: 'light',
    maskSelector: ['[data-amp-mask]'],
    blockSelector: ['[data-amp-block]'],
} as const;
const SESSION_REPLAY_TRACK_TYPES = new Set(['replay', 'interaction']);

const APPROVED_EVENTS = new Set<AnalyticsEvent>([
    ...Object.values(EVENTS),
    ...Object.values(PRODUCT_PAGE_EVENTS),
    ...Object.values(CHERRY_EVENTS),
    ...Object.values(PRECHECKOUT_EVENTS),
    ...Object.values(REVENUE_SHARE_EVENTS),
    ...Object.values(ARCHIVE_NOTICE_EVENTS),
]);

function enumValidator<const T extends string>(values: readonly T[]): PropertyValidator {
    const allowed = new Set<string>(values);
    return (value) => typeof value === 'string' && allowed.has(value) ? value : undefined;
}

function integerValidator(minimum: number, maximum: number): PropertyValidator {
    return (value) => typeof value === 'number'
        && Number.isFinite(value)
        && Number.isInteger(value)
        && value >= minimum
        && value <= maximum
        ? value
        : undefined;
}

function uuidValidator(value: unknown): string | undefined {
    return typeof value === 'string' && CANONICAL_UUID.test(value) ? value : undefined;
}

const errorCodeValidator = enumValidator([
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
] as const);

function registeredErrorCodeValidator(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const validated = errorCodeValidator(value);
    return typeof validated === 'string' ? validated : 'UNKNOWN';
}

const PROPERTY_VALIDATORS: Record<PropertyName, PropertyValidator> = {
    amount_krw: integerValidator(0, 10_000_000),
    // The channel recorded on a Cherry subscription at checkout, apart from the landing's per-visit `source`.
    attribution_source: normalizeAttributionSource,
    campaign: enumValidator(['launch_2026', RESULT_SHARE_CAMPAIGN]),
    checked: (value) => typeof value === 'boolean' ? value : undefined,
    // The 15-minute gift coupon at that moment (components/cherry/gift-coupon.ts).
    cherry_gift: enumValidator(['none', 'active', 'expired']),
    cherry_term: enumValidator(['1m', '6m']),
    // The Cherry page the visitor saw (bf/crush/ex), ad or not; `variant` stays the Meta ad arm alone.
    concept: enumValidator(['bf', 'crush', 'ex']),
    consent: enumValidator(['all', 'terms', 'privacy', 'restriction']),
    consents_ready: (value) => typeof value === 'boolean' ? value : undefined,
    content: enumValidator(['hero-a', ...RESULT_SHARE_CHANNELS]),
    decision: enumValidator(['exclude', 'skip']),
    demo_mode: enumValidator(['success', 'fallback', 'waiting', 'result']),
    duration_ms: integerValidator(0, 86_400_000),
    // The 판독기's gift coupon (10 minutes since 2026-12-16, 20 before) at that moment (components/earlybird-gift.tsx).
    earlybird_gift: enumValidator(['none', 'active', 'expired']),
    after_graph_ms: integerValidator(0, 86_400_000),
    duration_range: enumValidator(['4_6', '5_8', '8_12', '10_15', '60_90_seconds']),
    empty_feed: (value) => typeof value === 'boolean' ? value : undefined,
    // The visitor's answer to Cherry's "남친이 맞나요?" (components/cherry/start-flow.tsx).
    gender_answer: enumValidator(['confirmed', 'rejected']),
    error_code: registeredErrorCodeValidator,
    estimate_version: enumValidator(['v1', 'demo-v1']),
    followers_bucket: enumValidator(['unknown', '0_400', '401_800', '801_1200', '1201_1500', 'over_1500']),
    fallback_reason: enumValidator([
        'terminal_before_48',
        'unresolved_at_48',
        'unresolved_at_90',
        'demo_error',
        'blite_unavailable',
        'blite_terminal',
        'preflight_expired',
    ]),
    following_bucket: enumValidator(['unknown', '0_400', '401_800', '801_1200', '1201_1500', 'over_1500']),
    gender_confirmation_outcome: enumValidator(['confirmed', 'rejected']),
    is_shared: (value) => typeof value === 'boolean' ? value : undefined,
    lookup_result: enumValidator([
        'ok', 'private', 'not_found', 'too_large', 'too_small', 'verified', 'blocked', 'unavailable',
        'invalid', 'limited', 'closed', 'expired', 'timeout', 'network',
    ]),
    medium: enumValidator(['direct', 'organic', 'paid_social', 'referral']),
    notice_dismiss_scope: enumValidator(['snoozed', 'permanent']),
    order_id: uuidValidator,
    parent_state: enumValidator(['pending', 'processing', 'ready', 'expired', 'unknown']),
    payment_provider: enumValidator(['groble', 'toss']),
    placement: enumValidator(['after_pay', 'home']),
    plan_id: enumValidator(PLAN_IDS),
    preflight_id: uuidValidator,
    provider: enumValidator(['google', 'kakao']),
    reason: enumValidator(['pay', 'reservation']),
    renewal: (value) => typeof value === 'boolean' ? value : undefined,
    request_id: uuidValidator,
    required_plan_id: enumValidator(PLAN_IDS),
    result_count: integerValidator(0, 10_000),
    resume_outcome: enumValidator(['continued', 'price_changed', 'terms_changed']),
    resumed: (value) => typeof value === 'boolean' ? value : undefined,
    share_channel: enumValidator(['clipboard', 'instagram_dm', 'kakao', 'web_share']),
    share_outcome: enumValidator(['started', 'succeeded', 'cancelled', 'failed', 'confirmed', 'opened']),
    signed_in: (value) => typeof value === 'boolean' ? value : undefined,
    source: normalizeAttributionSource,
    stage: enumValidator([
        'analysis',
        'anonymous',
        'authenticated',
        'checkout',
        'duration_demo',
        'duration_preflight',
        'duration_workload',
        'preflight',
        'profile',
        'relationships',
        'result',
    ]),
    status: enumValidator([
        'analysis_in_progress',
        'cancelled',
        'completed',
        'overflow_refund_required',
        'paid',
        'payment_failed',
        'payment_pending',
        'refund_pending',
        'refunded',
    ]),
    term: enumValidator(['detector']),
    trigger: enumValidator(['landing', 'start']),
    variant: enumValidator(['bf', 'crush', 'ex']),
};

const EVENT_SCHEMAS: Record<AnalyticsEvent, readonly PropertyName[]> = {
    [PRODUCT_PAGE_EVENTS.analyzer]: [],
    [PRODUCT_PAGE_EVENTS.cherry]: [],
    [CHERRY_EVENTS.VIEWED]: ['variant', 'concept', 'source'],
    [CHERRY_EVENTS.CTA_CLICKED]: ['variant', 'concept', 'source'],
    [CHERRY_EVENTS.RESERVATION_SUBMITTED]: ['variant'],
    [CHERRY_EVENTS.RESERVATION_COMPLETED]: ['variant'],
    [CHERRY_EVENTS.CHECK_SUBMITTED]: ['variant', 'concept', 'source'],
    [CHERRY_EVENTS.LOOKUP_STARTED]: ['concept', 'trigger'],
    [CHERRY_EVENTS.LOOKUP_COMPLETED]: ['concept', 'lookup_result'],
    [CHERRY_EVENTS.NOTIFY_CLICKED]: ['concept', 'signed_in'],
    [CHERRY_EVENTS.GIFT_SHOWN]: ['concept', 'signed_in'],
    [CHERRY_EVENTS.GIFT_CLAIMED]: ['concept', 'signed_in'],
    [CHERRY_EVENTS.GENDER_CONFIRM_SHOWN]: ['concept'],
    [CHERRY_EVENTS.GENDER_CONFIRM_ANSWERED]: ['concept', 'gender_answer'],
    [CHERRY_EVENTS.PLAN_VIEWED]: ['concept', 'signed_in', 'cherry_gift'],
    [CHERRY_EVENTS.CHECKOUT_STARTED]: ['concept', 'cherry_term', 'amount_krw', 'resumed', 'cherry_gift'],
    [CHERRY_EVENTS.CHECKOUT_REDIRECTED]: ['concept', 'cherry_term', 'amount_krw', 'payment_provider'],
    [CHERRY_EVENTS.PLAN_TERM_SELECTED]: ['concept', 'signed_in', 'cherry_term'],
    [CHERRY_EVENTS.PLAN_CONSENT_CHANGED]: ['concept', 'signed_in', 'consent', 'checked', 'consents_ready'],
    [CHERRY_EVENTS.PLAN_CONSENT_OPENED]: ['concept', 'signed_in', 'consent'],
    [CHERRY_EVENTS.PLAN_PAY_SEEN]: ['concept', 'signed_in'],
    [CHERRY_EVENTS.PLAN_RESERVATION_OPENED]: ['concept', 'signed_in'],
    [CHERRY_EVENTS.PAY_CLICKED]: ['concept', 'signed_in', 'cherry_term', 'amount_krw', 'consents_ready', 'cherry_gift'],
    [CHERRY_EVENTS.LOGIN_SHEET_OPENED]: ['concept', 'reason'],
    [CHERRY_EVENTS.PAY_RESUMED]: ['concept', 'cherry_term', 'resume_outcome'],
    [CHERRY_EVENTS.SUBSCRIPTION_COMPLETED_VIEWED]: ['variant', 'attribution_source', 'cherry_term', 'payment_provider', 'renewal'],
    [CHERRY_EVENTS.CHANNEL_ADD_CLICKED]: ['placement'],
    [EVENTS.LANDING_VIEWED]: ['source', 'medium', 'campaign', 'content', 'term'],
    [EVENTS.TARGET_SUBMITTED]: ['stage', 'source'],
    [EVENTS.AUTH_STARTED]: ['provider'],
    [EVENTS.AUTH_COMPLETED]: ['provider'],
    [EVENTS.LOGIN_PROMPTED]: ['plan_id', 'amount_krw', 'preflight_id', 'source'],
    [EVENTS.PREFLIGHT_STARTED]: [],
    [EVENTS.PREFLIGHT_SUCCEEDED]: [
        'duration_ms',
        'required_plan_id',
        'followers_bucket',
        'following_bucket',
        'preflight_id',
    ],
    [EVENTS.PREFLIGHT_BLOCKED]: ['duration_ms', 'error_code', 'stage', 'preflight_id'],
    [EVENTS.PREFLIGHT_FAILED]: ['duration_ms', 'error_code', 'stage', 'preflight_id'],
    [EVENTS.EXCLUSION_DECIDED]: ['preflight_id', 'decision'],
    [EVENTS.GIFT_SHOWN]: ['preflight_id'],
    [EVENTS.GIFT_CLAIMED]: ['preflight_id'],
    [EVENTS.PLAN_VIEWED]: ['plan_id', 'required_plan_id', 'amount_krw', 'preflight_id', 'source', 'earlybird_gift'],
    [EVENTS.PLAN_SELECTED]: ['plan_id', 'required_plan_id', 'amount_krw', 'preflight_id', 'source', 'earlybird_gift'],
    [EVENTS.CHECKOUT_STARTED]: ['plan_id', 'amount_krw', 'preflight_id', 'source', 'earlybird_gift'],
    [EVENTS.CHECKOUT_REDIRECTED]: ['plan_id', 'amount_krw', 'preflight_id', 'source'],
    [EVENTS.PAYMENT_CONFIRMED_VIEWED]: ['order_id', 'plan_id', 'amount_krw', 'status'],
    [EVENTS.EARLYBIRD_STATUS_VIEWED]: ['order_id', 'plan_id', 'amount_krw', 'status'],
    [EVENTS.ANALYSIS_STARTED]: ['request_id', 'plan_id', 'preflight_id'],
    [EVENTS.ANALYSIS_DURATION_ESTIMATE_SHOWN]: ['stage', 'estimate_version', 'duration_range'],
    [EVENTS.ANALYSIS_COMPLETED]: ['request_id', 'duration_ms'],
    [EVENTS.ANALYSIS_FAILED]: ['request_id', 'duration_ms', 'error_code'],
    [EVENTS.RESULT_VIEWED]: ['request_id', 'result_count', 'is_shared'],
    [EVENTS.RESULT_SHARED]: ['request_id', 'share_channel'],
    [EVENTS.RESULT_FEEDBACK_SUBMITTED]: ['request_id'],
    [PRECHECKOUT_EVENTS.BLITE_AVAILABLE]: ['preflight_id'],
    [PRECHECKOUT_EVENTS.BLITE_RESULT_VIEWED]: ['preflight_id', 'duration_ms', 'after_graph_ms'],
    [PRECHECKOUT_EVENTS.BLITE_PROFILE_RESULT_VIEWED]: ['preflight_id', 'duration_ms', 'after_graph_ms', 'empty_feed'],
    [PRECHECKOUT_EVENTS.BLITE_FALLBACK_SELECTED]: ['preflight_id', 'fallback_reason'],
    [PRECHECKOUT_EVENTS.BLITE_FALLBACK_CTA_CLICKED]: [
        'preflight_id',
        'parent_state',
        'fallback_reason',
    ],
    [PRECHECKOUT_EVENTS.BLITE_GENDER_CONFIRMATION_COMPLETED]: [
        'preflight_id',
        'gender_confirmation_outcome',
    ],
    [PRECHECKOUT_EVENTS.BLITE_PREVIEW_CTA_CLICKED]: ['preflight_id'],
    [PRECHECKOUT_EVENTS.DEMO_STARTED]: ['preflight_id', 'demo_mode'],
    [PRECHECKOUT_EVENTS.DEMO_COMPLETED]: ['preflight_id', 'demo_mode', 'duration_ms', 'after_graph_ms'],
    [PRECHECKOUT_EVENTS.DEMO_FAILED]: ['preflight_id', 'demo_mode', 'duration_ms'],
    [PRECHECKOUT_EVENTS.PLAN_GATE_REACHED]: ['preflight_id', 'demo_mode'],
    [REVENUE_SHARE_EVENTS.INITIATED]: ['request_id', 'share_channel', 'share_outcome'],
    [REVENUE_SHARE_EVENTS.COPY_SUCCEEDED]: ['request_id', 'share_channel', 'share_outcome'],
    [REVENUE_SHARE_EVENTS.HANDOFF_COMPLETED]: ['request_id', 'share_channel', 'share_outcome'],
    [REVENUE_SHARE_EVENTS.CONFIRMED]: ['request_id', 'share_channel', 'share_outcome'],
    [REVENUE_SHARE_EVENTS.OPENED]: ['request_id', 'share_channel', 'share_outcome'],
    [REVENUE_SHARE_EVENTS.CANCELLED]: ['request_id', 'share_channel', 'share_outcome'],
    [REVENUE_SHARE_EVENTS.FAILED]: ['request_id', 'share_channel', 'share_outcome'],
    // The notice carries no order or target identifier, so neither event does.
    [ARCHIVE_NOTICE_EVENTS.DELAY_SHOWN]: [],
    [ARCHIVE_NOTICE_EVENTS.DELAY_DISMISSED]: ['notice_dismiss_scope'],
};

interface QueuedEvent {
    eventName: AnalyticsEvent;
    identityRevision: number;
    insertId?: string;
    properties: AnalyticsProperties;
}

let identityReady = false;
let initializationPromise: Promise<boolean> | null = null;
let initializedSdk: UnifiedSdk | null = null;
let sdkLoadPromise: Promise<UnifiedSdk> | null = null;
let desiredUserId: string | undefined;
let hasResolvedIdentity = false;
let identityDeliveryBlocked = false;
let identityReconciled = false;
let identityRevision = 0;
let hasInspectedSdkIdentity = false;
let pendingIdentityReset = false;
let replayShutdown = false;
let replayShutdownRequested = false;
let navigationGuardConsumers = 0;
let removeNavigationGuards: (() => void) | null = null;
const queuedEvents: QueuedEvent[] = [];
const claimedPrecheckoutEvents = new Set<string>();

interface ReplaySamplingConfig {
    captureEnabled: boolean;
    sampleRate: number;
}

interface ReplayLocation {
    hash: string;
    pathname: string;
    search: string;
}

interface ReplayNavigator {
    doNotTrack?: string | null;
    globalPrivacyControl?: boolean;
}

function configuredApiKey(): string | null {
    if (typeof window === 'undefined' || isDevUiTelemetryDisabled()) return null;

    const apiKey = process.env.NEXT_PUBLIC_AMPLITUDE_API_KEY?.trim() ?? '';
    if (!API_KEY_PATTERN.test(apiKey) || /^([0-9a-f])\1{31}$/i.test(apiKey)) return null;
    return apiKey;
}

function replayRemoteConfigCacheKey(apiKey: string): string {
    // This is the key used by the installed @amplitude/analytics-core RemoteConfigClient.
    // Keeping the derivation here avoids depending on an SDK-internal export at runtime.
    return `AMP_remote_config_${apiKey.slice(0, 10)}`;
}

/**
 * The installed RemoteConfigClient falls back to a recent localStorage value after its
 * network timeout. Replay requires a live, trusted approval, so discard that cache before
 * SDK initialization. Storage can be unavailable in private/restricted browser contexts.
 */
function clearSessionReplayRemoteConfigCache(apiKey: string): void {
    if (typeof window === 'undefined') return;
    try {
        window.localStorage?.removeItem(replayRemoteConfigCacheKey(apiKey));
    } catch {
        // Storage availability must not affect analytics or product behavior.
    }
}

function currentReplayLocation(): ReplayLocation | null {
    if (typeof window === 'undefined') return null;
    const location = window.location;
    if (!location) return null;
    return {
        hash: location.hash,
        pathname: location.pathname,
        search: location.search,
    };
}

function isReplaySafeLocation(location: ReplayLocation | null = currentReplayLocation()): boolean {
    return Boolean(
        location
        && (
            SESSION_REPLAY_SAFE_PATHS.has(location.pathname)
            || SESSION_REPLAY_DYNAMIC_PATHS.some((pattern) => pattern.test(location.pathname))
        ),
    );
}

function hasReplayPrivacyOptOut(): boolean {
    if (typeof window === 'undefined') return true;
    const navigator = window.navigator as ReplayNavigator | undefined;
    const doNotTrack = navigator?.doNotTrack?.toLowerCase();
    return doNotTrack === '1' || doNotTrack === 'yes' || navigator?.globalPrivacyControl === true;
}

function isReplayProductionEnvironment(): boolean {
    // Next replaces NODE_ENV at build time, so this remains client-safe without requiring a
    // separately provisioned NEXT_PUBLIC_VERCEL_ENV variable in Vercel.
    return process.env.NODE_ENV === 'production';
}

function configuredReplaySampling(): ReplaySamplingConfig {
    const disabled = { captureEnabled: false, sampleRate: 0 } as const;
    if (
        typeof window === 'undefined'
        || !isReplayProductionEnvironment()
        || process.env.NEXT_PUBLIC_AMPLITUDE_SESSION_REPLAY_ENABLED !== 'true'
        || replayShutdownRequested
        || hasReplayPrivacyOptOut()
        || !isReplaySafeLocation()
    ) {
        return disabled;
    }

    const rawSampleRate = process.env.NEXT_PUBLIC_AMPLITUDE_SESSION_REPLAY_SAMPLE_RATE ?? '';
    if (!/^(?:0\.(?:0[1-9]|1|10)|1)$/.test(rawSampleRate)) return disabled;
    const sampleRate = Number(rawSampleRate);
    if (!Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate > SESSION_REPLAY_MAX_SAMPLE_RATE) {
        return disabled;
    }

    return { captureEnabled: true, sampleRate };
}

function replayRemoteConfig(sampling: ReplaySamplingConfig) {
    return {
        configs: {
            sessionReplay: {
                sr_sampling_config: {
                    sample_rate: sampling.sampleRate,
                    capture_enabled: sampling.captureEnabled,
                },
                ...(sampling.captureEnabled ? {
                    sr_privacy_config: { ...SESSION_REPLAY_PRIVACY_CONFIG },
                    sr_interaction_config: { enabled: true, batch: true },
                } : {}),
            },
        },
    } as const;
}

function replayConfigResponse(sampling: ReplaySamplingConfig): Response {
    return new Response(JSON.stringify(replayRemoteConfig(sampling)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
}

function isTrustedReplayConfigUrl(value: string, apiKey: string): boolean {
    return value === `https://sr-client-cfg.amplitude.com/config/${apiKey}?config_group=browser`;
}

function hasRemoteReplayCaptureApproval(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return false;
    const payload = value as {
        configs?: { sessionReplay?: { sr_sampling_config?: unknown } };
    };
    const sampling = payload.configs?.sessionReplay?.sr_sampling_config;
    return typeof sampling === 'object'
        && sampling !== null
        && (sampling as { capture_enabled?: unknown }).capture_enabled === true;
}

function loadUnifiedSdk(): Promise<UnifiedSdk> {
    if (!sdkLoadPromise) {
        sdkLoadPromise = import('@amplitude/unified').catch((error) => {
            sdkLoadPromise = null;
            throw error;
        });
    }
    return sdkLoadPromise;
}

function validateProperties(
    eventName: AnalyticsEvent,
    properties?: Record<string, unknown>,
): AnalyticsProperties {
    const validated: AnalyticsProperties = {};

    for (const propertyName of EVENT_SCHEMAS[eventName]) {
        const value = PROPERTY_VALIDATORS[propertyName](properties?.[propertyName]);
        if (value !== undefined) validated[propertyName] = value;
    }

    return validated;
}

function flushQueue(): void {
    if (!initializedSdk || !identityReady || identityDeliveryBlocked) return;

    while (queuedEvents.length > 0) {
        const event = queuedEvents.shift();
        if (!event) return;
        try {
            if (event.insertId) initializedSdk.track(event.eventName, event.properties, { insert_id: event.insertId });
            else initializedSdk.track(event.eventName, event.properties);
        } catch {
            // Analytics delivery is best-effort and must not affect product behavior.
        }
    }
}

function waitForAnalyticsIdentity(deadline: number): Promise<boolean> {
    if (identityReady) return Promise.resolve(true);
    if (identityDeliveryBlocked || (!initializedSdk && !initializationPromise)) {
        return Promise.resolve(false);
    }

    return new Promise(resolve => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const poll = () => {
            if (identityReady) {
                if (timeout !== undefined) clearTimeout(timeout);
                resolve(true);
                return;
            }
            if (
                identityDeliveryBlocked
                || (!initializedSdk && !initializationPromise)
                || Date.now() >= deadline
            ) {
                if (timeout !== undefined) clearTimeout(timeout);
                resolve(false);
                return;
            }
            timeout = setTimeout(poll, Math.min(
                ANALYTICS_IDENTITY_WAIT_INTERVAL_MS,
                Math.max(1, deadline - Date.now()),
            ));
        };
        poll();
    });
}

function enqueue(eventName: AnalyticsEvent, properties: AnalyticsProperties, insertId?: string): void {
    if (queuedEvents.length === MAX_QUEUED_EVENTS) queuedEvents.shift();
    queuedEvents.push({ eventName, identityRevision, properties, insertId });
}

function pruneQueuedEventsForCurrentIdentity(): void {
    let nextIndex = 0;
    for (const event of queuedEvents) {
        if (event.identityRevision !== identityRevision) continue;
        queuedEvents[nextIndex] = event;
        nextIndex += 1;
    }
    queuedEvents.length = nextIndex;
}

function setSdkUserId(sdk: UnifiedSdk, userId: string | undefined): void {
    try {
        sdk.setUserId(userId);
    } catch {
        // Identity updates are best-effort and must not affect analytics startup.
    }
}

function resetSdkIdentity(sdk: UnifiedSdk): boolean {
    try {
        sdk.reset();
        return true;
    } catch {
        setSdkUserId(sdk, undefined);
        return false;
    }
}

interface SdkIdentitySnapshot {
    readable: boolean;
    userId: string | undefined;
}

function readSdkIdentity(sdk: UnifiedSdk): SdkIdentitySnapshot {
    try {
        const storedUserId: unknown = sdk.getUserId();
        if (storedUserId === undefined) return { readable: true, userId: undefined };
        if (typeof storedUserId === 'string') return { readable: true, userId: storedUserId };
        return { readable: false, userId: undefined };
    } catch {
        return { readable: false, userId: undefined };
    }
}

function bootIdentityRequiresReset(snapshot: SdkIdentitySnapshot): boolean {
    if (!snapshot.readable) return true;

    // An SDK-created anonymous device is the bridge for events recorded before OAuth.
    // Setting the Supabase UUID on that same device lets Amplitude merge those events
    // into the authenticated user. Reset only when a different authenticated user is
    // present, or when logging out of one.
    if (desiredUserId === undefined) return snapshot.userId !== undefined;
    return snapshot.userId !== undefined && snapshot.userId !== desiredUserId;
}

function reconcileInitializedIdentity(sdk: UnifiedSdk): boolean {
    if (!hasInspectedSdkIdentity) {
        const snapshot = readSdkIdentity(sdk);
        const bootResetRequired = bootIdentityRequiresReset(snapshot);
        pendingIdentityReset = pendingIdentityReset || bootResetRequired;
        hasInspectedSdkIdentity = true;

        // When the SDK has no stored user, this is the OAuth merge boundary: apply the
        // UUID without reset so events already attributed to the anonymous device remain
        // mergeable. Matching stored identities need no setter call.
        if (!pendingIdentityReset
            && desiredUserId !== undefined
            && snapshot.userId !== desiredUserId
        ) {
            setSdkUserId(sdk, desiredUserId);
        }
    }

    if (pendingIdentityReset) {
        pruneQueuedEventsForCurrentIdentity();
        if (!resetSdkIdentity(sdk)) {
            identityDeliveryBlocked = true;
            return false;
        }

        pendingIdentityReset = false;
        identityDeliveryBlocked = false;
        if (desiredUserId !== undefined) setSdkUserId(sdk, desiredUserId);
        identityReconciled = true;
        return true;
    }

    identityDeliveryBlocked = false;
    if (!identityReconciled) {
        identityReconciled = true;
        return true;
    }
    if (desiredUserId !== undefined) setSdkUserId(sdk, desiredUserId);
    return true;
}

type IdentityUpdateResult = 'changed' | 'invalid' | 'unchanged';

function updateResolvedIdentity(userId: string | null): IdentityUpdateResult {
    if (userId !== null && !isCanonicalAnalyticsUserId(userId)) return 'invalid';

    const nextUserId = userId ?? undefined;
    if (hasResolvedIdentity && desiredUserId === nextUserId) return 'unchanged';

    const previousUserId = desiredUserId;
    const hadResolvedIdentity = hasResolvedIdentity;
    desiredUserId = nextUserId;
    hasResolvedIdentity = true;
    identityReady = false;
    if (
        hadResolvedIdentity
        && previousUserId !== undefined
        && previousUserId !== nextUserId
    ) {
        identityRevision += 1;
        pendingIdentityReset = true;
    }
    return 'changed';
}

function createSafeSessionReplayRemoteConfig(apiKey: string) {
    return async function safeSessionReplayRemoteConfig(request: {
    headers: Record<string, string>;
    method: 'GET';
    signal?: AbortSignal;
    url: string;
    }): Promise<Response> {
        const expectedSampling = configuredReplaySampling();
        if (
            !expectedSampling.captureEnabled
            || request.method !== 'GET'
            || !isTrustedReplayConfigUrl(request.url, apiKey)
        ) {
            return replayConfigResponse({ captureEnabled: false, sampleRate: 0 });
        }

        try {
            // Only the SDK's exact Amplitude config request is allowed. Authentication,
            // referrer, cookies, redirects, and every header except the known Accept value
            // are deliberately removed at this boundary.
            const response = await fetch(request.url, {
                method: 'GET',
                headers: { Accept: '*/*' },
                signal: request.signal,
                credentials: 'omit',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
            });
            if (
                !response.ok
                || response.redirected
                || response.type === 'opaqueredirect'
                || !hasRemoteReplayCaptureApproval(await response.json())
            ) {
                return replayConfigResponse({ captureEnabled: false, sampleRate: 0 });
            }
            // Revalidate route, DNT, GPC, environment, and sticky shutdown after the config fetch.
            return configuredReplaySampling().captureEnabled
                ? replayConfigResponse(expectedSampling)
                : replayConfigResponse({ captureEnabled: false, sampleRate: 0 });
        } catch {
            return replayConfigResponse({ captureEnabled: false, sampleRate: 0 });
        }
    };
}

function isTrustedReplayTrackUrl(value: string): boolean {
    try {
        const url = new URL(value);
        const keys = [...url.searchParams.keys()];
        return url.protocol === 'https:'
            && url.hostname === 'api-sr.amplitude.com'
            && url.port === ''
            && url.username === ''
            && url.password === ''
            && url.hash === ''
            && url.pathname === '/sessions/v2/track'
            && keys.length === 3
            && url.searchParams.getAll('device_id').length === 1
            && url.searchParams.getAll('session_id').length === 1
            && url.searchParams.getAll('type').length === 1
            && (url.searchParams.get('device_id')?.length ?? 0) > 0
            && /^\d{10,16}$/.test(url.searchParams.get('session_id') ?? '')
            && SESSION_REPLAY_TRACK_TYPES.has(url.searchParams.get('type') ?? '');
    } catch {
        return false;
    }
}

function createSafeSessionReplaySender(apiKey: string) {
    return async function safeSessionReplaySender(request: {
        body: string | Uint8Array;
        headers: Record<string, string>;
        keepalive: boolean;
        method: 'POST';
        url: string;
    }): Promise<Response> {
        if (
            !configuredReplaySampling().captureEnabled
            || request.method !== 'POST'
            || !isTrustedReplayTrackUrl(request.url)
            || request.headers.Authorization !== `Bearer ${apiKey}`
        ) {
            return new Response(null, { status: 204 });
        }

        const headers: Record<string, string> = {
            Accept: '*/*',
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        };
        for (const headerName of [
            'X-Client-Version',
            'X-Client-Library',
            'X-Client-Sample-Rate',
            'X-Sampling-Hash-Alg',
        ]) {
            const value = request.headers[headerName];
            if (typeof value === 'string' && /^[a-zA-Z0-9./_-]{1,100}$/.test(value)) {
                headers[headerName] = value;
            }
        }
        if (
            request.headers['Content-Encoding'] === 'gzip'
            && request.body instanceof Uint8Array
        ) {
            headers['Content-Encoding'] = 'gzip';
        }

        try {
            const body: BodyInit = typeof request.body === 'string'
                ? request.body
                : Uint8Array.from(request.body).buffer;
            return await fetch(request.url, {
                method: 'POST',
                headers,
                body,
                keepalive: request.keepalive,
                credentials: 'omit',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
            });
        } catch {
            return new Response(null, { status: 503 });
        }
    };
}

export function initAmplitude(resolvedUserId: string | null): Promise<boolean> {
    const apiKey = configuredApiKey();
    if (!apiKey) return Promise.resolve(false);
    const identityUpdate = updateResolvedIdentity(resolvedUserId);
    if (identityUpdate === 'invalid') return Promise.resolve(false);
    if (initializedSdk) {
        if (
            identityUpdate === 'unchanged'
            && identityReconciled
            && !identityDeliveryBlocked
            && !pendingIdentityReset
        ) {
            return Promise.resolve(true);
        }
        return Promise.resolve(reconcileInitializedIdentity(initializedSdk));
    }
    if (initializationPromise) return initializationPromise;

    initializationPromise = (async () => {
        try {
            const sdk = await loadUnifiedSdk();
            const replaySampling = configuredReplaySampling();
            clearSessionReplayRemoteConfigCache(apiKey);
            await sdk.initAll(apiKey, {
                analytics: {
                    autocapture: {
                        sessions: false,
                        attribution: false,
                        pageViews: false,
                        formInteractions: false,
                        fileDownloads: false,
                        elementInteractions: false,
                        frustrationInteractions: false,
                        pageUrlEnrichment: false,
                        networkTracking: false,
                        webVitals: false,
                        performanceTracking: false,
                    },
                    fetchRemoteConfig: false,
                    remoteConfig: { fetchRemoteConfig: false },
                },
                sessionReplay: {
                    sampleRate: replaySampling.sampleRate,
                    privacyConfig: {
                        ...SESSION_REPLAY_PRIVACY_CONFIG,
                        maskSelector: [...SESSION_REPLAY_PRIVACY_CONFIG.maskSelector],
                        blockSelector: [...SESSION_REPLAY_PRIVACY_CONFIG.blockSelector],
                    },
                    interactionConfig: {
                        enabled: true,
                        batch: true,
                        ugcFilterRules: [...SESSION_REPLAY_UGC_FILTER_RULES],
                    },
                    performanceConfig: { enabled: false },
                    captureDocumentTitle: false,
                    enableUrlChangePolling: false,
                    shouldInlineStylesheet: false,
                    captureAdoptedStyleSheets: false,
                    crossOriginIframes: { enabled: false },
                    storeType: 'memory',
                    handleFetchConfig: createSafeSessionReplayRemoteConfig(apiKey),
                    handleSendEvents: createSafeSessionReplaySender(apiKey),
                },
                engagement: { skip: true },
            });
            initializedSdk = sdk;
            if (
                replayShutdownRequested
                || !configuredReplaySampling().captureEnabled
                || !isReplaySafeLocation()
                || hasReplayPrivacyOptOut()
            ) {
                shutdownSessionReplay();
            }
            const reconciled = reconcileInitializedIdentity(sdk);
            if (reconciled) flushQueue();
            return reconciled;
        } catch {
            return false;
        } finally {
            initializationPromise = null;
        }
    })();

    return initializationPromise;
}

/** Returns whether the event was queued for delivery, so a once-only caller can leave a dropped one open for a retry. */
export function trackEvent(
    eventName: AnalyticsEvent,
    properties?: Record<string, unknown>,
    insertId?: string,
): boolean {
    if (identityDeliveryBlocked || !APPROVED_EVENTS.has(eventName) || !configuredApiKey()) return false;

    try {
        enqueue(eventName, validateProperties(eventName, properties), insertId);
        if (initializedSdk) {
            flushQueue();
        }
        return true;
    } catch {
        // Validation and analytics must never interrupt the product flow.
        return false;
    }
}

/**
 * Emits one precheckout event per validated preflight in this browser session. The session
 * marker survives React StrictMode effects and component remounts; the in-memory marker covers
 * restricted browsers where sessionStorage is unavailable. Event properties remain subject to
 * the same closed schema as every other Amplitude event.
 */
export function trackPrecheckoutEvent(
    eventName: PrecheckoutAnalyticsEvent,
    preflightId: string,
    properties?: Record<string, unknown>,
): boolean {
    if (!APPROVED_EVENTS.has(eventName) || !CANONICAL_UUID.test(preflightId)) return false;

    const claimKey = `amplitude:${eventName}:${preflightId}`;
    if (claimedPrecheckoutEvents.has(claimKey)) return false;

    const storage = availableAnalyticsStorage();
    if (storage && !tryClaimAnalyticsEvent(storage, claimKey)) return false;
    claimedPrecheckoutEvents.add(claimKey);

    trackEvent(eventName, {
        ...properties,
        preflight_id: preflightId,
    });
    return true;
}

/**
 * Best-effort drain of the initialized SDK before a document-unloading navigation.
 *
 * This deliberately preserves the identity fence: events are never flushed while the
 * SDK is unavailable, identity has not been resolved, or delivery has been blocked.
 * The timeout prevents analytics from holding up checkout/result navigation.
 */
export async function flushAnalytics(): Promise<void> {
    if (!configuredApiKey() || identityDeliveryBlocked) return;

    const deadline = Date.now() + ANALYTICS_FLUSH_TIMEOUT_MS;
    if (!identityReady && !await waitForAnalyticsIdentity(deadline)) return;
    if (!initializedSdk || !identityReady || identityDeliveryBlocked) return;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        flushQueue();
        const flushResult = initializedSdk.flush();
        const sdkFlushPromise = flushResult?.promise
            ? Promise.resolve(flushResult.promise).catch(() => undefined)
            : Promise.resolve();
        const remaining = Math.max(1, deadline - Date.now());
        await Promise.race([
            sdkFlushPromise,
            new Promise<void>(resolve => {
                timeout = setTimeout(resolve, remaining);
            }),
        ]);
    } catch {
        // Analytics delivery is best-effort and must never block the product flow.
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
    }
}

export function markAnalyticsIdentityPending(): void {
    identityReady = false;
}

export function markAnalyticsIdentityReady(): void {
    if (identityDeliveryBlocked) return;
    identityReady = true;
    flushQueue();
}

function shutdownSessionReplay(): void {
    replayShutdownRequested = true;
    if (!initializedSdk || replayShutdown) return;
    try {
        initializedSdk.sessionReplay().shutdown();
        replayShutdown = true;
    } catch {
        // Replay must never affect product behavior, including route transitions and HMR.
    }
}

/**
 * This is called on every App Router transition. Eligible routes are canonicalized by the SDK's
 * local UGC rules, including dynamic IDs, query strings, and hashes. Any other route is stopped.
 */
export function enforceAmplitudeReplayRoutePrivacy(): void {
    if (
        !isReplaySafeLocation()
        || hasReplayPrivacyOptOut()
    ) {
        shutdownSessionReplay();
    }
}

function isSafeNavigationTarget(value: string | URL | null | undefined): boolean {
    if (typeof window === 'undefined' || value === null || value === undefined) return true;
    try {
        const current = new URL(window.location.href);
        const target = new URL(String(value), current);
        return target.origin === current.origin && isReplaySafeLocation({
            hash: target.hash,
            pathname: target.pathname,
            search: target.search,
        });
    } catch {
        return false;
    }
}

export function installAmplitudeReplayNavigationGuards(): () => void {
    if (typeof window === 'undefined') return () => undefined;
    navigationGuardConsumers += 1;

    if (!removeNavigationGuards) {
        const history = window.history;
        const originalPushState = history.pushState;
        const originalReplaceState = history.replaceState;
        const stopForCurrentLocation = () => enforceAmplitudeReplayRoutePrivacy();

        const guardedPushState: History['pushState'] = function (
            this: History,
            ...args: Parameters<History['pushState']>
        ) {
            if (!isSafeNavigationTarget(args[2])) shutdownSessionReplay();
            return originalPushState.apply(this, args);
        };
        const guardedReplaceState: History['replaceState'] = function (
            this: History,
            ...args: Parameters<History['replaceState']>
        ) {
            if (!isSafeNavigationTarget(args[2])) shutdownSessionReplay();
            return originalReplaceState.apply(this, args);
        };

        history.pushState = guardedPushState;
        history.replaceState = guardedReplaceState;
        window.addEventListener('hashchange', stopForCurrentLocation);
        window.addEventListener('popstate', stopForCurrentLocation);

        removeNavigationGuards = () => {
            if (history.pushState === guardedPushState) history.pushState = originalPushState;
            if (history.replaceState === guardedReplaceState) history.replaceState = originalReplaceState;
            window.removeEventListener('hashchange', stopForCurrentLocation);
            window.removeEventListener('popstate', stopForCurrentLocation);
        };
    }

    let active = true;
    return () => {
        if (!active) return;
        active = false;
        navigationGuardConsumers = Math.max(0, navigationGuardConsumers - 1);
        if (navigationGuardConsumers === 0) {
            removeNavigationGuards?.();
            removeNavigationGuards = null;
        }
    };
}

/** HMR/unmount cleanup; it is idempotent and leaves the explicit product event stream intact. */
export function teardownAmplitudeSessionReplay(): void {
    shutdownSessionReplay();
}

export function isCanonicalAnalyticsUserId(userId: string): boolean {
    return CANONICAL_UUID.test(userId);
}
