import { PLAN_IDS } from '../domain/analysis/plan-catalog';
import { isAnalysisFailureCategory } from '../services/analysis/failure-categories';
import { isAnalysisV2WorkerErrorCode } from '../services/analysis/v2-worker-error-codes';
import { INSTAGRAM_USERNAME_PATTERN } from '../services/instagram/username';

export type OperationalSeverity = 'debug' | 'info' | 'warn' | 'error';

export interface OperationalEvent {
    event: string;
    severity: OperationalSeverity;
    fields?: Record<string, unknown>;
    error?: unknown;
}

export const ALLOWED_FIELD_NAMES = [
    'schema_version',
    'environment',
    'service',
    'event',
    'severity',
    'request_id',
    'trace_id',
    'route',
    'method',
    'status',
    'duration_ms',
    'user_id',
    'preflight_id',
    'order_id',
    'analysis_request_id',
    'job_key',
    'target_instagram_id',
    'candidate_instagram_id',
    'excluded_instagram_id',
    'provider',
    'operation',
    'phase',
    'attempt',
    'result_count',
    'error_name',
    'error_code',
    'fence_source_code',
    'error_site',
    'schema_issue_code',
    'schema_issue_path',
    'database_code',
    'failure_reason',
    'failure_category',
    'disposition',
    'retryable',
    'estimated_cost_usd',
    'input_count',
    'output_count',
    'model',
    'thinking_level',
    'prompt_tokens',
    'completion_tokens',
    'thinking_tokens',
    'fallback',
    'queue_name',
    'progress',
    'plan_id',
    'amount_krw',
    'webhook_event_type',
    'credential_slot',
    'total_effective_headroom_usd',
    'reservation_usd',
    'actual_usd',
    'released_usd',
    'stale_snapshot_count',
    'settlement_lag_ms',
    'active_allocation_count',
    'overcommitted_slot_count',
    'runtime_enabled',
    'share_channel',
    'share_outcome',
    'traffic_class',
    'correlation',
] as const;

type SanitizedValue = string | number | boolean | null;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/i;
const JOB_KEY_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,159}$/;
const ROUTE_PATTERN = /^\/[A-Za-z0-9_./:\[\]-]{0,255}$/;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const OBSERVABLE_JOB_KEY_PATTERN = /^(?:coordinator:(?:bootstrap|candidate-screening|finalize|join:(?:primary-evidence|final-score))|track:(?:relationships:collect|target-evidence:collect|profiles:batch:[0-9]+|profile-ai:batch:[0-9]+|private-names:batch:[0-9]+|reverse-likes:collect|partner-safety:batch:0|narratives:batch:0))$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

export function observableAnalysisV2JobKey(value: unknown): string | null {
    return typeof value === 'string' && OBSERVABLE_JOB_KEY_PATTERN.test(value)
        ? value
        : null;
}

export const OPERATIONAL_EVENT_NAMES = [
    'operational.invalid_event',
    'http.route_completed',
    'http.route_failed',
    'next.request_error',
    'auth.callback_completed',
    'auth.profile_sync_failed',
    'preflight.requested',
    'preflight.profile_collected',
    'preflight.completed',
    'preflight.blocked',
    'preflight.failed',
    'preflight.exclusion_decided',
    'precheckout_blite.completed',
    'precheckout_blite.profile_collection_failed',
    'precheckout_blite.inference_failed',
    'precheckout_blite.finalizer_failed',
    'precheckout_blite.source_skipped',
    'precheckout_blite.fallback_latched',
    'precheckout_blite.demo_completed',
    'precheckout_blite.demo_failed',
    'earlybird.advance_failed',
    'earlybird.checkout_created',
    'earlybird.checkout_failed',
    'earlybird.checkout_redirected',
    'earlybird.paid_preflight_rebound',
    'earlybird.waitlist_created',
    'earlybird.waitlist_failed',
    'groble.webhook_received',
    'groble.webhook_finalized',
    'groble.webhook_rejected',
    'scraper.batch_completed',
    'scraper.batch_failed',
    'scraper.fallback_selected',
    'scraper.candidate_failed',
    'cloud_task.enqueue_completed',
    'cloud_task.enqueue_failed',
    'analysis_v2.worker_completed',
    'analysis_v2.worker_retry',
    'analysis_v2.worker_failed',
    'analysis_v2.worker_executor_failed',
    'analysis_v2.provider_usage_reconcile_deferred',
    'analysis_v2.progress_fail_open',
    'analysis_v2.fresh_admission_enqueued',
    'analysis_v2.request_queued',
    'analysis_v2.result_viewed',
    'gemini.stage_completed',
    'gemini.stage_rate_limited',
    'gemini.stage_failed',
    'betatest_apify_credit.refresh_completed',
    'betatest_apify_credit.refresh_failed',
    'betatest_apify_credit.allocation_accepted',
    'betatest_apify_credit.allocation_rejected',
    'betatest_apify_credit.settlement_completed',
    'betatest_apify_credit.pool_health_observed',
    'result_share_initiated',
    'result_share_copy_succeeded',
    'result_share_handoff_completed',
    'result_shared_confirmed',
    'shared_result_opened',
    'result_share_cancelled',
    'result_share_failed',
    'result_feedback.persisted',
    'result_feedback.persistence_failed',
] as const;

export const OPERATIONAL_ERROR_CODES = [
    'AUTH_USERNAME_INVALID',
    'ANALYSIS_V2_PROGRESS_HEARTBEAT_FAIL_OPEN',
    'ANALYSIS_V2_PROGRESS_INITIALIZE_FAIL_OPEN',
    'ANALYSIS_V2_PROGRESS_REPORT_FAIL_OPEN',
    'INTERNAL_ERROR',
    'INVALID_REQUEST',
    'JOB_DISPATCH_NOT_READY',
    'NETWORK_ERROR',
    'NOT_FOUND',
    'OVER_PLUS_CAPACITY',
    'PREFLIGHT_PERSISTENCE_ERROR',
    'PROVIDER_ERROR',
    'RESULT_FEEDBACK_INSERT_FAILED',
    'RATE_LIMITED',
    'TARGET_NOT_FOUND',
    'TARGET_PRIVATE',
    'TARGET_UNSUPPORTED',
    'TIMEOUT',
    'UNAUTHORIZED',
    'UNKNOWN',
    'VALIDATION_ERROR',
] as const;

export const OPERATIONAL_ERROR_NAMES = [
    'AbortError',
    'AggregateError',
    'AnalysisAlreadyInProgressError',
    'AnalysisIdempotencyConflictError',
    'AnalysisImagePreparationError',
    'AnalysisLimitExceededError',
    'AnalysisMediaPolicyError',
    'AnalysisV2AiAttemptConflictError',
    'AnalysisV2AiAttemptFenceError',
    'AnalysisV2AiAttemptNotReadyError',
    'AnalysisV2AiAttemptNotRetryableError',
    'AnalysisV2AiDurableNarrativeRejectionError',
    'AnalysisV2AiResultConflictError',
    'AnalysisV2AiResultFenceError',
    'AnalysisV2AiResultNotReadyError',
    'AnalysisV2AiResultRateLimitExhaustedError',
    'AnalysisV2AiResultReplayBlockedError',
    'AnalysisV2AiScoringStageConflictError',
    'AnalysisV2AiScoringStageFenceError',
    'AnalysisV2CollectionContextFenceError',
    'AnalysisV2DagScopeMissingError',
    'AnalysisV2DagStateConflictError',
    'AnalysisV2DagStateFenceError',
    'AnalysisV2EntitlementConsumptionError',
    'AnalysisV2EvidenceConflictError',
    'AnalysisV2EvidenceFenceError',
    'AnalysisV2FreshAdmissionError',
    'AnalysisV2FreshAdmissionLeaseBusyError',
    'AnalysisV2JobDispatchNotReadyError',
    'AnalysisV2JobExecutionError',
    'AnalysisV2JobFenceError',
    'AnalysisV2JobLeaseBusyError',
    'AnalysisV2ProgressConflictError',
    'AnalysisV2ProgressFenceError',
    'AnalysisV2ProviderRunAlreadyReservedError',
    'AnalysisV2ProviderRunConflictError',
    'AnalysisV2ProviderRunFenceError',
    'AnalysisV2ProviderRunReconciliationNotReadyError',
    'AnalysisV2RelationshipIncompleteError',
    'AnalysisV2ResultConflictError',
    'AnalysisV2ResultFenceError',
    'AnalysisV2ResultNotReadyError',
    'AnalysisV2TransientMediaPreparationError',
    'VertexAiBudgetExceededError',
    'EarlybirdOrderLookupError',
    'EarlybirdPersistenceError',
    'EarlybirdWaitlistRequiredError',
    'Error',
    'EvalError',
    'FlashApiRequestError',
    'InvalidPreflightExclusionError',
    'NonErrorRejection',
    'PreflightConsumedError',
    'PreflightExpiredError',
    'PreflightIdempotencyConflictError',
    'PreflightImmutableError',
    'PreflightLeaseBusyError',
    'PreflightNotFoundError',
    'PreflightRateLimitedError',
    'PreflightTaskEnqueueError',
    'PreflightWorkerRetryError',
    'RangeError',
    'ReferenceError',
    'ResultPaginationError',
    'RetryableGeminiRateLimitError',
    'SecureImageFetchError',
    'SyntaxError',
    'TimeoutError',
    'TypeError',
    'URIError',
    'WebProfileRequestError',
    'ZodError',
] as const;

export const OPERATIONAL_ENVIRONMENTS = [
    'development',
    'test',
    'preview',
    'production',
] as const;

export const OPERATIONAL_PROVIDERS = [
    'apify',
    'coderx',
    'flashapi',
    'gemini',
    'google',
    'groble',
    'kakao',
    'rapidapi',
    'selfhosted',
    'supabase',
] as const;

export const OPERATIONAL_MODELS = [
    'gemini-2.5-flash',
    'gemini-3-flash-preview',
    'gemini-3.1-flash-lite',
] as const;

export const OPERATIONAL_THINKING_LEVELS = [
    'minimal',
    'low',
    'medium',
    'high',
] as const;

export const OPERATIONAL_PLAN_IDS = PLAN_IDS;

export const OPERATIONAL_OPERATIONS = [
    'callback',
    'profile_sync',
    'preflight',
    'precheckout_blite',
    'profile',
    'profilesBatch',
    'profiles_batch',
    'followers',
    'following',
    'exclusion',
    'checkout',
    'webhook',
    'fresh_admission',
    'entitlement',
    'result',
    'enqueue',
    'worker',
    'genderTriage',
    'genderResolution',
    'featureAnalysis',
    'partnerSafety',
    'highRiskNarrative',
    'privateAccountName',
] as const;

export const OPERATIONAL_PHASES = [
    'pending',
    'collect',
    'profiles',
    'analyze',
    'interactions',
    'deep_analysis',
    'finalize',
    'completed',
    'failed',
    'gender',
    'features',
    'enqueue',
    'dispatch',
    'progress',
    'terminalize',
    'handler',
    'dag_load',
    'policy_load',
    'stage_execute',
    'stage_checkpoint',
] as const;

export const OPERATIONAL_DISPOSITIONS = [
    'capacity_handoff',
    'success',
    'failure',
    'retry',
    'fallback',
    'completed',
    'failed',
    'error',
    'requested',
    'ready',
    'blocked',
    'enqueued',
    'exists',
    'disabled',
    'already_terminal',
    'stale_delivery',
    'unavailable',
    'transient',
    'permanent',
    'fence',
    'rate_limited',
    'ambiguous',
    'rejected',
    'response_rejected',
    'accepted',
    'ignored',
    'unmatched',
    'mismatch',
    'duplicate_event',
    'duplicate_payment',
    'cancel_requested',
    'cancel_duplicate_event',
    'cancel_unmatched',
    'cancel_mismatch',
    'cancel_before_payment',
    'late_cancelled_payment',
    'ambiguous_buyer',
    'overflow_refund_required',
    'refunded',
    'refund_duplicate_event',
    'refund_unmatched',
    'refund_mismatch',
    'partial_refund_recorded',
    'terminal_before_48',
    'unresolved_at_48',
    'demo_error',
    'redirected',
] as const;

export const OPERATIONAL_WEBHOOK_EVENT_TYPES = [
    'payment.completed',
    'payment.cancel_requested',
    'payment.refunded',
    'other',
] as const;

export const OPERATIONAL_QUEUE_NAMES = [
    'analysis-pipeline',
    'analysis-v2',
    'analysis-v2-pipeline',
] as const;

const REGISTERED_EVENT_NAMES = new Set<string>(OPERATIONAL_EVENT_NAMES);
const REGISTERED_ERROR_CODES = new Set<string>(OPERATIONAL_ERROR_CODES);
const REGISTERED_ERROR_NAMES = new Set<string>(OPERATIONAL_ERROR_NAMES);
const REGISTERED_ENVIRONMENTS = new Set<string>(OPERATIONAL_ENVIRONMENTS);
const REGISTERED_PROVIDERS = new Set<string>(OPERATIONAL_PROVIDERS);
const REGISTERED_MODELS = new Set<string>(OPERATIONAL_MODELS);
const REGISTERED_THINKING_LEVELS = new Set<string>(OPERATIONAL_THINKING_LEVELS);
const REGISTERED_PLAN_IDS = new Set<string>(OPERATIONAL_PLAN_IDS);
const REGISTERED_OPERATIONS = new Set<string>(OPERATIONAL_OPERATIONS);
const REGISTERED_PHASES = new Set<string>(OPERATIONAL_PHASES);
const REGISTERED_DISPOSITIONS = new Set<string>(OPERATIONAL_DISPOSITIONS);
const REGISTERED_QUEUE_NAMES = new Set<string>(OPERATIONAL_QUEUE_NAMES);
const REGISTERED_WEBHOOK_EVENT_TYPES = new Set<string>(OPERATIONAL_WEBHOOK_EVENT_TYPES);
const REGISTERED_FAILURE_REASONS = new Set<string>([
    'anonymous_daily_cap',
    'free_daily_cap',
    'anonymous_actor_targets',
    'anonymous_repeat_cap',
    'signed_in_owner',
    'provider_terminal_no_profile',
    'ANALYSIS_V2_AI_PREDISPATCH_REJECTED',
    'AI_GENERATION_DEADLINE_EXCEEDED',
    'VERTEX_DISPATCH_TRANSPORT_UNAVAILABLE',
    'VERTEX_AI_THINKING_LEVEL_UNSUPPORTED',
    'DEV_LIVE_VERTEX_ATTEMPT_IDENTITY_INVALID',
    'DEV_STANDARD_EVAL_FEATURE_MISSING',
    'DEV_STANDARD_EVAL_MEDIA_MISSING',
    'DEV_STANDARD_EVAL_FEATURE_IDENTITY_CHANGED',
    // ANALYSIS_V2_PROVIDER_RECONCILIATION_FAILURE_REASONS (v2-provider-lifecycle.ts).
    'provider_auth_failed',
    'provider_run_missing',
    'provider_rate_limited',
    'provider_read_failed',
    'remote_status_mismatch',
    'remote_usage_missing',
    'remote_usage_invalid',
    'ledger_write_failed',
    'revenue_settlement_unavailable',
    'revenue_settlement_failed',
    'stored_run_invalid',
]);
// Zod 4 issue kinds. The kind names the broken rule and never carries a value.
const REGISTERED_SCHEMA_ISSUE_CODES = new Set<string>([
    'invalid_type', 'too_big', 'too_small', 'invalid_format', 'not_multiple_of',
    'unrecognized_keys', 'invalid_union', 'invalid_key', 'invalid_element',
    'invalid_value', 'custom',
]);
// Root, or up to 12 segments: `*` for an index, `?` for a masked key, else a letter-only key.
const SCHEMA_ISSUE_PATH_PATTERN = /^(?:\$|(?:\*|\?|[A-Za-z]{1,40})(?:\.(?:\*|\?|[A-Za-z]{1,40})){0,11})$/;
const REGISTERED_BETA_APIFY_SLOTS = new Set<string>([
    'primary', 'tertiary', 'quaternary', 'quinary', 'senary', 'septenary',
]);

const METHODS = new Set([
    'CONNECT',
    'DELETE',
    'GET',
    'HEAD',
    'OPTIONS',
    'PATCH',
    'POST',
    'PUT',
    'TRACE',
]);

function safeString(
    value: unknown,
    pattern: RegExp = LABEL_PATTERN,
): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > 256 || !pattern.test(trimmed)) {
        return undefined;
    }
    return trimmed;
}

function safeEnvironment(): string {
    const candidate = process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'development';
    return REGISTERED_ENVIRONMENTS.has(candidate) ? candidate : 'development';
}

function safeSeverity(value: unknown): OperationalSeverity {
    return value === 'debug' || value === 'info' || value === 'warn' || value === 'error'
        ? value
        : 'info';
}

function safeUuid(value: unknown): string | undefined {
    const candidate = safeString(value, UUID_PATTERN);
    return candidate?.toLowerCase();
}

function safeInstagramId(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim().toLowerCase();
    return INSTAGRAM_USERNAME_PATTERN.test(normalized) ? normalized : undefined;
}

function safeFiniteNumber(
    value: unknown,
    minimum: number,
    maximum: number,
    integer = false,
): number | undefined {
    if (
        typeof value !== 'number'
        || !Number.isFinite(value)
        || value < minimum
        || value > maximum
        || (integer && !Number.isInteger(value))
    ) {
        return undefined;
    }
    return value;
}

function safeErrorCode(value: unknown): string | undefined {
    const candidate = safeString(value, ERROR_CODE_PATTERN);
    if (!candidate) return undefined;
    const exactRegistryCandidate: unknown = candidate;
    if (isAnalysisV2WorkerErrorCode(exactRegistryCandidate)) return exactRegistryCandidate;
    return REGISTERED_ERROR_CODES.has(candidate) ? candidate : undefined;
}

function safeLowercaseRegistryValue(
    value: unknown,
    registry: ReadonlySet<string>,
): string | undefined {
    const candidate = safeString(value)?.toLowerCase();
    return candidate && registry.has(candidate) ? candidate : undefined;
}

function safeExactRegistryValue(
    value: unknown,
    registry: ReadonlySet<string>,
): string | undefined {
    const candidate = safeString(value);
    return candidate && registry.has(candidate) ? candidate : undefined;
}

function safeErrorName(value: unknown): string | undefined {
    return safeExactRegistryValue(value, REGISTERED_ERROR_NAMES);
}

function sanitizeField(name: string, value: unknown): SanitizedValue | undefined {
    if (value === null) return null;

    switch (name) {
        case 'request_id':
            return safeUuid(value);
        case 'trace_id':
            return safeString(value, TRACE_ID_PATTERN)?.toLowerCase();
        case 'route':
            return safeString(value, ROUTE_PATTERN);
        case 'method': {
            if (typeof value !== 'string') return undefined;
            const method = value.trim().toUpperCase();
            return METHODS.has(method) ? method : undefined;
        }
        case 'status':
            return safeFiniteNumber(value, 100, 599, true);
        case 'duration_ms':
            return safeFiniteNumber(value, 0, 86_400_000);
        case 'user_id':
        case 'preflight_id':
        case 'order_id':
        case 'analysis_request_id':
            return safeUuid(value);
        case 'job_key':
            return safeString(value, JOB_KEY_PATTERN);
        case 'target_instagram_id':
        case 'candidate_instagram_id':
        case 'excluded_instagram_id':
            return safeInstagramId(value);
        case 'provider':
            return safeLowercaseRegistryValue(value, REGISTERED_PROVIDERS);
        case 'model':
            return safeLowercaseRegistryValue(value, REGISTERED_MODELS);
        case 'thinking_level':
            return safeLowercaseRegistryValue(value, REGISTERED_THINKING_LEVELS);
        case 'operation':
            return safeExactRegistryValue(value, REGISTERED_OPERATIONS);
        case 'phase':
            return safeExactRegistryValue(value, REGISTERED_PHASES);
        case 'disposition':
            return safeExactRegistryValue(value, REGISTERED_DISPOSITIONS);
        case 'queue_name':
            return safeExactRegistryValue(value, REGISTERED_QUEUE_NAMES);
        case 'attempt':
            return safeFiniteNumber(value, 0, 10_000, true);
        case 'result_count':
        case 'input_count':
        case 'output_count':
        case 'prompt_tokens':
        case 'completion_tokens':
        case 'thinking_tokens':
            return safeFiniteNumber(value, 0, 1_000_000_000, true);
        case 'error_name':
            return safeErrorName(value);
        case 'error_code':
        case 'fence_source_code':
            return safeErrorCode(value);
        case 'error_site':
            return safeString(value, /^(?:lib\/services\/(?:analysis|ai)\/[a-z0-9-]+\.ts|\.next\/server\/chunks\/[0-9]+\.js):[0-9]{1,8}:[0-9]{1,8}$/);
        case 'schema_issue_code':
            return safeExactRegistryValue(value, REGISTERED_SCHEMA_ISSUE_CODES);
        case 'schema_issue_path':
            return safeString(value, SCHEMA_ISSUE_PATH_PATTERN);
        case 'database_code':
            return safeString(value, /^(?:PGRST[0-9]{3}|[0-9][0-9A-Z]{4}|(?:F0|HV|P0|XX)[0-9A-Z]{3})$/);
        case 'failure_reason':
            return safeExactRegistryValue(value, REGISTERED_FAILURE_REASONS);
        case 'failure_category':
            return isAnalysisFailureCategory(value) ? value : undefined;
        case 'retryable':
        case 'fallback':
            return typeof value === 'boolean' ? value : undefined;
        case 'estimated_cost_usd':
            return safeFiniteNumber(value, 0, 1_000_000);
        case 'progress':
            return safeFiniteNumber(value, 0, 100);
        case 'plan_id':
            return safeLowercaseRegistryValue(value, REGISTERED_PLAN_IDS);
        case 'amount_krw':
            return safeFiniteNumber(value, 0, 1_000_000_000, true);
        case 'webhook_event_type':
            return safeExactRegistryValue(value, REGISTERED_WEBHOOK_EVENT_TYPES);
        case 'credential_slot':
            return safeExactRegistryValue(value, REGISTERED_BETA_APIFY_SLOTS);
        case 'total_effective_headroom_usd':
        case 'reservation_usd':
        case 'actual_usd':
        case 'released_usd':
            return safeFiniteNumber(value, 0, 100_000_000);
        case 'stale_snapshot_count':
            return safeFiniteNumber(value, 0, 6, true);
        case 'active_allocation_count':
            return safeFiniteNumber(value, 0, 1_000_000, true);
        case 'overcommitted_slot_count':
            return safeFiniteNumber(value, 0, 6, true);
        case 'runtime_enabled':
            return typeof value === 'boolean' ? value : undefined;
        case 'share_channel':
            return safeExactRegistryValue(value, new Set(['clipboard', 'web_share', 'kakao']));
        case 'share_outcome':
            return safeExactRegistryValue(value, new Set(['started', 'succeeded', 'cancelled', 'failed', 'confirmed', 'opened']));
        case 'traffic_class':
            return safeExactRegistryValue(value, new Set(['external', 'operator', 'e2e_test', 'internal_tester', 'unknown']));
        case 'correlation':
            return safeString(value, LABEL_PATTERN);
        case 'settlement_lag_ms':
            return safeFiniteNumber(value, 0, 31_536_000_000);
        default:
            return undefined;
    }
}

function errorFields(error: unknown): Record<string, string> {
    if (!error || typeof error !== 'object' || Array.isArray(error)) return {};

    const record = error as Record<string, unknown>;
    const errorName = safeErrorName(record.name);
    const propertyCode = safeErrorCode(record.code);
    const messagePrefix = typeof record.message === 'string'
        ? record.message.match(/^([A-Z][A-Z0-9_]{0,63})(?=:|\b)/)?.[1]
        : undefined;
    const errorCode = propertyCode ?? safeErrorCode(messagePrefix);

    return {
        ...(errorName ? { error_name: errorName } : {}),
        ...(errorCode ? { error_code: errorCode } : {}),
    };
}

export function sanitizeOperationalEvent(input: OperationalEvent): {
    message: string;
    fields: Record<string, SanitizedValue>;
} {
    const event = typeof input.event === 'string' && REGISTERED_EVENT_NAMES.has(input.event)
        ? input.event
        : 'operational.invalid_event';
    const severity = safeSeverity(input.severity);
    const fields: Record<string, SanitizedValue> = {
        schema_version: 1,
        environment: safeEnvironment(),
        service: 'yeosachin-web',
        event,
        severity,
    };

    if (input.fields && typeof input.fields === 'object' && !Array.isArray(input.fields)) {
        for (const name of ALLOWED_FIELD_NAMES) {
            if (
                name === 'schema_version'
                || name === 'environment'
                || name === 'service'
                || name === 'event'
                || name === 'severity'
            ) {
                continue;
            }
            if (!Object.prototype.hasOwnProperty.call(input.fields, name)) continue;
            const sanitized = sanitizeField(name, input.fields[name]);
            if (sanitized !== undefined) fields[name] = sanitized;
        }
    }

    Object.assign(fields, errorFields(input.error));
    return { message: event, fields };
}
