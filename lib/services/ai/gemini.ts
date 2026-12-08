import { currentStandardResolverAdmission } from './standard-resolver-admission';
import { acquirePaidFeatureSlot, acquireResolverGenerationSlots, acquireCachedResolverSlots, AsyncSemaphore, getGeminiGenerationLimiter, getStageGenerationSemaphore, runWithMixedFeatureSlot } from './gemini-generation-limiter';
import { paidStandardFeatureSlots, type PaidStandardFeatureSlots, paidStandardFeaturePoolEnabled, paidStandardFeatureAdmissionDeadline } from '@/lib/services/analysis/paid-standard-capacity';
import {
    reopenVertexDispatchForFallback,
    trackVertexFallbackSend,
    VertexDispatchAuthorizationError,
    VertexDispatchWindow,
    vertexDispatchFetch,
} from './vertex-dispatch-window';
import { generateWithMonogpt, isMonogptBudgetLimitReason, MonogptForbiddenError, readMonogptKey } from './monogpt-transport';
import {
    ANALYSIS_OPENAI_FALLBACK_STAGES,
    generateWithOpenAiFallback,
    readAnalysisOpenAiKey,
} from './openai-fallback-transport';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
    ApiError,
    FinishReason,
    GoogleGenAI,
    MediaResolution,
    PartMediaResolutionLevel,
    ThinkingLevel,
    type GenerateContentConfig,
    type Part,
} from '@google/genai/node';
import { toJSONSchema, type ZodType } from 'zod';
import type { DevLiveCostReservation } from '@/lib/services/dev-ui/live-budget';
import { DevLiveVertexBudgetReservationPendingError } from '@/lib/services/dev-ui/live-budget-signals';
import { isDevUiDeploymentContext } from '@/lib/constants/dev-ui';
import {
    estimateGeminiRequestCost,
    isVertexAICostOptimized,
    resolveVertexAIModel,
} from './gemini-cost';
import {
    getAnalysisImagePolicy,
    imageUrlToNormalizedBase64,
} from './image-preprocessing';
import {
    GeminiResponseValidationError,
    parseGeminiJsonResponse,
    type GeminiResponseValidationDiagnostics,
} from './gemini-response';
import { prepareGoogleApplicationCredentials } from '@/lib/services/google/credentials';
import {
    AI_AMBIGUOUS_GENERATION_ERROR_PREFIX,
    AI_GENERATION_RESPONSE_REJECTED_ERROR_PREFIX,
    AI_RATE_LIMIT_ERROR_PREFIX,
    classifyGeminiGenerationError,
    GeminiGenerationRequestRejectedError,
    geminiRequestRejectionFinishReason,
    readGeminiContentRejection,
    readGeminiHttpStatus,
} from './gemini-generation-policy';
import {
    AI_STAGE_POLICY_VERSION,
    AI_STAGE_POLICY_V211_VERSION,
    AI_STAGE_POLICY_V212_VERSION,
    AI_GEMINI_LEASE_SECONDS,
    AI_GEMINI_SDK_TIMEOUT_MS,
    aiStagePolicySupports,
    assertSupportedAiStagePolicyVersion,
    getAiStagePolicy,
    isAiStageName,
    type AiMediaResolution,
    type AiStageName,
    type AiStagePolicyVersion,
    type AiThinkingLevel,
} from './stage-policy';
import {
    isReplayStatelessCapability,
    type ReplayStatelessCapability,
} from './replay-stateless-capability';
import {
    createVertexAiBudgetGuard,
    estimateVertexAiInputTokens,
    assertVertexAiBudgetStoreConfigured,
    assertVertexAiCostRouteModel,
    isVertexAiEscalationModel,
    type VertexAiBudgetGuard,
    type VertexAiBudgetReservation,
    type VertexAiCostRoute,
} from './vertex-ai-cost-policy';
import {
    createSupabaseVertexAiBudgetStore,
    type VertexAiBudgetRpcResponse,
} from './vertex-ai-budget-store';

const GOOGLE_CLOUD_LOCATION = process.env.GOOGLE_CLOUD_LOCATION || 'global';

let genAI: GoogleGenAI | null = null;
let extendedTelemetrySupported: boolean | null = null;

// Basic and legacy Dev grants can tie up most of their smaller budgets in one
// reservation. Serialize those calls through settlement.
const devLiveGenerationSlot = new AsyncSemaphore(1);

interface VertexAiBudgetProcessGuard {
    mode: 'memory' | 'supabase';
    guard: VertexAiBudgetGuard;
}

const budgetProcessScope = globalThis as typeof globalThis & {
    __AI_BARAM_VERTEX_AI_BUDGET_GUARD_V2__?: VertexAiBudgetProcessGuard;
};

function defaultVertexAiBudgetGuard(): VertexAiBudgetGuard {
    assertVertexAiBudgetStoreConfigured();
    const mode = process.env.VERTEX_AI_BUDGET_STORE?.trim().toLowerCase() === 'supabase'
        ? 'supabase'
        : 'memory';
    const existing = budgetProcessScope.__AI_BARAM_VERTEX_AI_BUDGET_GUARD_V2__;
    if (existing?.mode === mode) return existing.guard;
    const store = mode === 'supabase'
        ? createSupabaseVertexAiBudgetStore({
            rpc: async (functionName, args) => {
                // Keep the stateless replay import boundary free of Supabase's service-role
                // client; production budget RPC access is loaded only when this store dispatches.
                const { supabaseAdmin } = await import('@/lib/supabase/admin');
                return supabaseAdmin.rpc(
                    functionName,
                    args,
                ) as unknown as Promise<VertexAiBudgetRpcResponse>;
            },
        })
        : undefined;
    const guard = createVertexAiBudgetGuard({ store });
    budgetProcessScope.__AI_BARAM_VERTEX_AI_BUDGET_GUARD_V2__ = { mode, guard };
    return guard;
}

async function runWithGenerationSlot<T>(
    stage: AiStageName | null,
    policyVersion: AiStagePolicyVersion,
    featureSlots: PaidStandardFeatureSlots | undefined,
    attempt: number,
    task: () => Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    if (signal?.aborted) {
        throw signal.reason ?? new Error('ABORTED');
    }
    const guardedTask = async (): Promise<T> => {
        if (signal?.aborted) {
            throw signal.reason ?? new Error('ABORTED');
        }
        return task();
    };
    const generationLimiterState = getGeminiGenerationLimiter();
    if (!stage) {
        return generationLimiterState.shared.run(guardedTask, signal);
    }

    if (stage === 'genderResolution') {
        const release = await acquireResolverGenerationSlots(generationLimiterState, policyVersion, attempt);
        try { return await guardedTask(); } finally { release(); }
    }
    const stageSemaphore = getStageGenerationSemaphore(generationLimiterState, policyVersion, stage);
    const mixedFeature = !featureSlots && stage === 'featureAnalysis' && paidStandardFeaturePoolEnabled();
    if (
        aiStagePolicySupports(policyVersion, 'inputQualityV28')
        && (
            stage === 'genderTriage'
            || stage === 'featureAnalysis'
            || stage === 'privateAccountName'
        )
    ) {
        const releaseStage = stageSemaphore.tryAcquire(featureSlots);
        if (!releaseStage) throw new Error('ANALYSIS_V2_AI_CAPACITY_PENDING');
        const runShared = async () => {
            const releaseShared = generationLimiterState.shared.tryAcquire();
            if (!releaseShared) throw new Error('ANALYSIS_V2_AI_CAPACITY_PENDING');
            try { return await guardedTask(); } finally { releaseShared(); }
        };
        try {
            return mixedFeature ? await runWithMixedFeatureSlot(generationLimiterState, false, runShared) : await runShared();
        } finally {
            releaseStage();
        }
    }

    // Acquire the narrower stage slot first so queued stage work cannot occupy
    // otherwise-available shared capacity.
    const runShared = () => generationLimiterState.shared.run(guardedTask, signal);
    return stageSemaphore.run(
        () => mixedFeature ? runWithMixedFeatureSlot(generationLimiterState, true, runShared, signal) : runShared(),
        signal,
    );
}

/**
 * A fallback send that runs out of time ends ambiguous and blocks the retry or isolation the
 * refusal it replaces would have allowed. Refusals normally return within seconds, leaving
 * most of the budget; below this a fallback is unlikely to finish a generation.
 */
const PROVIDER_FALLBACK_MIN_REMAINING_MS = 30_000;

/**
 * A concrete 4xx answer other than 408 shows the provider did not generate: safe to try the
 * next one. 408, 5xx and transport failures can follow a billed generation.
 */
function isProviderFallbackError(error: unknown): boolean {
    const status = readGeminiHttpStatus(error);
    return status !== null && status >= 400 && status < 500
        && classifyGeminiGenerationError(error) !== 'ambiguous';
}

function logProviderFallback(
    stage: AiStageName | undefined, model: string, to: 'vertex' | 'openai' | 'exhausted', cause: unknown,
): void {
    const status = cause && typeof cause === 'object' && 'status' in cause ? cause.status : undefined;
    console.warn(JSON.stringify({
        event: 'gemini.provider_fallback',
        stage: stage ?? null,
        model,
        to,
        http_status: typeof status === 'number' ? status : null,
    }));
}

function getGenAIClient(): GoogleGenAI {
    if (genAI) {
        return genAI;
    }

    prepareGoogleApplicationCredentials();

    const project = process.env.GOOGLE_CLOUD_PROJECT;
    if (!project) {
        throw new Error('GOOGLE_CLOUD_PROJECT is required to use Gemini through Vertex AI');
    }

    let transportConfigured = false;
    const options = {
        get fetch() {
            transportConfigured = true;
            return vertexDispatchFetch;
        },
        vertexai: true,
        project,
        location: GOOGLE_CLOUD_LOCATION,
    };
    const client = new GoogleGenAI(options);
    if (!transportConfigured) throw new Error('VERTEX_DISPATCH_TRANSPORT_UNAVAILABLE');
    genAI = client;
    return client;
}

// 재시도 설정
const RETRY_CONFIG = {
    maxRetries: 3,
    baseDelay: 1000, // 1초
    maxDelay: 10000, // 최대 10초
};

const AI_ADMISSION_SIGNAL_CODES = new Set([
    'ANALYSIS_V2_AI_CAPACITY_PENDING',
    'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
    'ANALYSIS_V2_AI_QUARANTINE_ACTIVE',
    'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
    'ANALYSIS_V2_AI_RESOLVER_CAPACITY_SKIPPED',
]);

/**
 * A caller may prove that a staged request was rejected before the Gemini SDK
 * boundary after it has terminalized its own durable intent. Keep that signal
 * distinct from a provider failure so the transport does not emit a second,
 * ambiguous terminal event or retry the model call.
 */
export class GeminiPreDispatchAdmissionError extends Error {
    constructor() {
        super('ANALYSIS_V2_AI_PREDISPATCH_REJECTED');
        this.name = 'GeminiPreDispatchAdmissionError';
    }
}

// 토큰 사용량 타입
export interface TokenUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    thinkingTokens?: number;
}

// 분석 결과 + 토큰 사용량
export interface AnalysisResult<T> {
    data: T;
    tokenUsage: TokenUsage;
}

export type GeminiUsageMetadataStatus = 'complete' | 'missing' | 'malformed';
export type GeminiAttemptDisposition =
    | 'success'
    | 'rate_limited'
    | 'ambiguous'
    | 'rejected'
    | 'response_rejected';

export interface GeminiRequestTelemetry {
    tokenUsage: TokenUsage | null;
    usageComplete: boolean;
    usageMetadataStatus: GeminiUsageMetadataStatus;
    modelName: string;
    location: string;
    stage: AiStageName | null;
    thinkingLevel: AiThinkingLevel | null;
    mediaCount: number;
    mediaResolution: AiMediaResolution | null;
    promptVersion: string | null;
    schemaVersion: number | null;
    maxOutputTokens: number | null;
    latencyMs: number;
    estimatedCostUsd: number | null;
    /** Maximum guarded charge reserved before dispatch; present when the cost guard is enabled. */
    preDispatchCostUsd?: number | null;
    costRoute?: VertexAiCostRoute;
}

export interface GeminiAttemptTelemetry extends GeminiRequestTelemetry {
    attempt: number;
    retryCount: number;
    disposition: GeminiAttemptDisposition;
    finishReason: string | null;
    responseRejection?: GeminiResponseValidationDiagnostics;
}

export interface GeminiAttemptStartTelemetry {
    requestId: string;
    modelName: string;
    location: string;
    stage: AiStageName;
    thinkingLevel: AiThinkingLevel | null;
    mediaCount: number;
    mediaResolution: AiMediaResolution | null;
    promptVersion: string;
    schemaVersion: number;
    maxOutputTokens: number;
    attempt: number;
    retryCount: number;
    costRoute?: VertexAiCostRoute;
}

export interface AnalyzeWithGeminiOptions<T> {
    schema: ZodType<T>;
    analysisType?: string;
    requestId?: string;
    skipTokenLog?: boolean;
    /** Opaque offline replay capability. Stage telemetry stays in-memory and no DB log runs. */
    replayCapability?: ReplayStatelessCapability;
    stage?: AiStageName;
    aiStagePolicyVersion?: AiStagePolicyVersion;
    abortSignal?: AbortSignal;
    model?: string;
    thinkingLevel?: AiThinkingLevel;
    mediaResolution?: AiMediaResolution;
    /**
     * Per-image media resolution, aligned with `images`; null keeps the request resolution.
     * Only the pinned v2.11 featureAnalysis feed override uses it. MonoGPT sends it as each
     * image's detail and Vertex as each part's mediaResolution. A stage that may fall back to
     * OpenAI is refused, since that transport has no per-image setting.
     */
    imageMediaResolutions?: readonly (AiMediaResolution | null)[];
    maxOutputTokens?: number;
    /** Omitted by default (model default applies). Callers needing deterministic output (e.g. the name-only gender batch) pass 0. */
    temperature?: number;
    /** Staged callers may reuse a stage while binding a distinct prompt contract. */
    promptVersion?: string;
    schemaVersion?: number;
    /** v2.9 gender microbatches are the sole staged caller allowed above one-account media. */
    maxImages?: number;
    /** Start at the attempt number authorized by the durable audit. The absolute bound is four. */
    startingAttempt?: number;
    disableSdkRetries?: boolean;
    /** Optional caller budget; counts attempts from startingAttempt and never exceeds four. */
    maxAttempts?: number;
    /** Allows a stateless feature replay to retry a strict response rejection. */
    retryResponseRejections?: boolean;
    onTelemetry?: (telemetry: GeminiRequestTelemetry) => void | Promise<void>;
    /** Shared monetary guard. v2.12 supplies a process default; tests/replay may inject one. */
    budgetGuard?: VertexAiBudgetGuard;
    budgetRunId?: string;
    budgetOrderId?: string | null;
    budgetOperationKey?: string;
    /** The preflight claim and single SDK attempt identify this non-staged Dev operation. */
    devLiveBudgetOperationKey?: 'preflight:blite';
    budgetRoute?: VertexAiCostRoute;
    /** Reserve a durable, PII-free generation intent before the SDK request starts. */
    onBeforeAttempt?: (telemetry: GeminiAttemptStartTelemetry) => void | Promise<void>;
    /** The V2 caller must persist this PII-free event when it is used as the stage audit sink. */
    onAttemptTelemetry?: (
        telemetry: GeminiAttemptTelemetry,
        parsedResult?: T
    ) => void | Promise<void>;
    /** Private rejection details for a stage's audited deterministic repair. Never logged. */
    onRejectedResponseTelemetry?: (telemetry: GeminiAttemptTelemetry, error: Error) => void | Promise<void>;
}

const tokenLogOutcomes = channel('yeosachin.gemini-token-log');

interface TokenLogMetadata {
    stage?: AiStageName;
    latencyMs?: number;
    location?: string;
    estimatedCostUsd?: number | null;
}

/**
 * Exponential backoff delay 계산
 */
function getRetryDelay(attempt: number): number {
    const delay = RETRY_CONFIG.baseDelay * Math.pow(2, attempt);
    return Math.min(delay, RETRY_CONFIG.maxDelay);
}

/**
 * 지연 함수
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
            timer = undefined;
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
            signal?.removeEventListener('abort', onAbort);
            reject(signal?.reason ?? new Error('ABORTED'));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
    });
}

class RetryableGeminiRateLimitError extends Error {
    constructor() {
        super(`${AI_RATE_LIMIT_ERROR_PREFIX} Gemini rejected the request due to rate limiting.`);
        this.name = 'RetryableGeminiRateLimitError';
    }
}

function sanitizeGenerationError(error: unknown, providerDispatched: boolean, budgetLimited: boolean): Error {
    const disposition = classifyGeminiGenerationError(error);
    if (disposition === 'rate_limited') {
        return new RetryableGeminiRateLimitError();
    }
    if (disposition === 'ambiguous') {
        return new Error(
            `${AI_AMBIGUOUS_GENERATION_ERROR_PREFIX} Gemini generation status is unknown; the request was not retried.`
        );
    }
    if (providerDispatched) {
        // A MonoGPT 403 that names a budget or key limit is reported as the 402 it means, so no
        // stage settles it as a refusal of this request: it stays loud for an operator.
        return new GeminiGenerationRequestRejectedError(
            budgetLimited ? 402 : readGeminiHttpStatus(error),
            !budgetLimited && readGeminiContentRejection(error),
        );
    }
    return new Error('AI_GENERATION_REQUEST_ERROR: Gemini rejected the generation request.');
}

const VERTEX_403_REASON_CODES = new Set([
    'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
    'BILLING_DISABLED',
    'CONSUMER_INVALID',
    'IAM_PERMISSION_DENIED',
    'ORG_RESTRICTION_VIOLATION',
    'RESOURCE_USAGE_RESTRICTION_VIOLATED',
    'SECURITY_POLICY_VIOLATED',
    'SERVICE_DISABLED',
]);

function readVertexForbiddenReason(error: unknown): string | null {
    if (!(error instanceof ApiError) || error.status !== 403) return null;

    // The pinned Node SDK serializes the Google RPC error into ApiError.message.
    // Emit only a known code, never the message or ErrorInfo metadata.
    try {
        const body = JSON.parse(error.message) as {
            error?: { status?: unknown; details?: unknown };
        } | null;
        const details = body?.error?.details;
        if (body?.error?.status !== 'PERMISSION_DENIED' || !Array.isArray(details)) return null;

        for (const detail of details) {
            if (detail?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo'
                && detail.domain === 'googleapis.com'
                && typeof detail.reason === 'string'
                && VERTEX_403_REASON_CODES.has(detail.reason)) {
                return detail.reason;
            }
        }
    } catch {
        // Non-JSON provider errors have no structured reason.
    }
    return null;
}

function responseRejectionDiagnostics(
    error: Error
): GeminiResponseValidationDiagnostics {
    if (error instanceof GeminiResponseValidationError) {
        return error.diagnostics;
    }
    return {
        category: 'candidate_contract',
        issues: [],
        truncated: false,
    };
}

function emitResponseRejectionDiagnostic(
    telemetry: GeminiAttemptTelemetry
): void {
    if (
        !telemetry.stage
        || telemetry.disposition !== 'response_rejected'
        || !telemetry.responseRejection
    ) {
        return;
    }
    console.warn(
        'ANALYSIS_V2_AI_RESPONSE_REJECTION_DIAGNOSTIC',
        JSON.stringify({
            stage: telemetry.stage,
            schemaVersion: telemetry.schemaVersion,
            finishReason: telemetry.finishReason,
            category: telemetry.responseRejection.category,
            issues: telemetry.responseRejection.issues,
            truncated: telemetry.responseRejection.truncated,
        })
    );
}

const GEMINI_FINISH_REASONS: ReadonlySet<string> = new Set(Object.values(FinishReason));

const SUPPORTED_RESPONSE_SCHEMA_KEYS = new Set([
    '$id',
    '$defs',
    '$ref',
    '$anchor',
    'type',
    'format',
    'title',
    'description',
    'enum',
    'items',
    'prefixItems',
    'minItems',
    'maxItems',
    'minimum',
    'maximum',
    'anyOf',
    'oneOf',
    'properties',
    'additionalProperties',
    'required',
    'propertyOrdering',
]);

function sanitizeResponseJsonSchema(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sanitizeResponseJsonSchema);
    }
    if (!value || typeof value !== 'object') {
        return value;
    }

    const source = value as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};

    for (const [key, child] of Object.entries(source)) {
        if (key === 'const') {
            if (!('enum' in source)) sanitized.enum = [child];
            continue;
        }
        if (!SUPPORTED_RESPONSE_SCHEMA_KEYS.has(key)) continue;

        if ((key === 'properties' || key === '$defs') && child && typeof child === 'object') {
            sanitized[key] = Object.fromEntries(
                Object.entries(child as Record<string, unknown>)
                    .map(([name, schema]) => [name, sanitizeResponseJsonSchema(schema)])
            );
            continue;
        }

        sanitized[key] = sanitizeResponseJsonSchema(child);
    }

    return sanitized;
}

/** Convert a strict runtime Zod schema to the JSON Schema subset accepted by Vertex AI. */
export function zodToGeminiResponseJsonSchema<T>(schema: ZodType<T>): Record<string, unknown> {
    const generated = toJSONSchema(schema, {
        target: 'draft-2020-12',
        // The model response is the wire input that Zod parses and transforms.
        io: 'input',
        cycles: 'throw',
        reused: 'inline',
        unrepresentable: 'throw',
    });
    const sanitized = sanitizeResponseJsonSchema(generated);
    if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
        throw new Error('Gemini response schema must map to a JSON Schema object');
    }
    return sanitized as Record<string, unknown>;
}

const THINKING_LEVEL_CONFIG: Record<AiThinkingLevel, ThinkingLevel> = {
    MINIMAL: ThinkingLevel.MINIMAL,
    LOW: ThinkingLevel.LOW,
    MEDIUM: ThinkingLevel.MEDIUM,
    HIGH: ThinkingLevel.HIGH,
};

const MEDIA_RESOLUTION_CONFIG: Record<AiMediaResolution, MediaResolution> = {
    LOW: MediaResolution.MEDIA_RESOLUTION_LOW,
    MEDIUM: MediaResolution.MEDIA_RESOLUTION_MEDIUM,
    HIGH: MediaResolution.MEDIA_RESOLUTION_HIGH,
};

const PART_MEDIA_RESOLUTION_CONFIG: Record<AiMediaResolution, PartMediaResolutionLevel> = {
    LOW: PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW,
    MEDIUM: PartMediaResolutionLevel.MEDIA_RESOLUTION_MEDIUM,
    HIGH: PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH,
};

function validateExplicitModel(model: string | undefined): string | undefined {
    if (model === undefined) return undefined;
    const normalized = model.trim();
    if (!normalized || normalized.length > 256 || /\s/.test(normalized)) {
        throw new Error('Gemini model must be a non-empty model identifier');
    }
    return normalized;
}

function validateThinkingLevel(level: AiThinkingLevel | undefined): void {
    if (
        level !== undefined
        && !Object.prototype.hasOwnProperty.call(THINKING_LEVEL_CONFIG, level)
    ) {
        throw new Error('Gemini thinkingLevel must be MINIMAL, LOW, MEDIUM, or HIGH');
    }
}

function validateMediaResolution(resolution: AiMediaResolution | undefined): void {
    if (
        resolution !== undefined
        && !Object.prototype.hasOwnProperty.call(MEDIA_RESOLUTION_CONFIG, resolution)
    ) {
        throw new Error('Gemini mediaResolution must be LOW, MEDIUM, or HIGH');
    }
}

interface StrictUsageMetadata {
    tokenUsage: TokenUsage | null;
    status: GeminiUsageMetadataStatus;
}

function readNonNegativeInteger(value: unknown): number | null {
    return typeof value === 'number'
        && Number.isSafeInteger(value)
        && value >= 0
        ? value
        : null;
}

function extractStrictUsageMetadata(value: unknown): StrictUsageMetadata {
    if (value === undefined || value === null) {
        return { tokenUsage: null, status: 'missing' };
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        return { tokenUsage: null, status: 'malformed' };
    }

    const metadata = value as Record<string, unknown>;
    const promptTokens = readNonNegativeInteger(metadata.promptTokenCount);
    const completionTokens = readNonNegativeInteger(metadata.candidatesTokenCount);
    const totalTokens = readNonNegativeInteger(metadata.totalTokenCount);
    const reportedThinkingTokens = metadata.thoughtsTokenCount === undefined
        ? null
        : readNonNegativeInteger(metadata.thoughtsTokenCount);

    if (
        promptTokens === null
        || completionTokens === null
        || totalTokens === null
        || (metadata.thoughtsTokenCount !== undefined && reportedThinkingTokens === null)
    ) {
        return { tokenUsage: null, status: 'malformed' };
    }
    const inferredThinkingTokens = totalTokens - promptTokens - completionTokens;
    if (
        inferredThinkingTokens < 0
        || (
            reportedThinkingTokens !== null
            && reportedThinkingTokens !== inferredThinkingTokens
        )
    ) {
        return { tokenUsage: null, status: 'malformed' };
    }

    return {
        tokenUsage: {
            promptTokens,
            completionTokens,
            totalTokens,
            thinkingTokens: reportedThinkingTokens ?? inferredThinkingTokens,
        },
        status: 'complete',
    };
}

interface GeminiResponseCandidateShape {
    finishReason?: unknown;
    content?: { parts?: unknown };
}

interface GeminiResponseShape {
    candidates?: unknown;
}

function readSingleCandidateFinishReason(response: GeminiResponseShape): string | null {
    if (!Array.isArray(response.candidates) || response.candidates.length !== 1) return null;
    const value = response.candidates[0];
    if (!value || typeof value !== 'object') return null;
    const candidate = value as GeminiResponseCandidateShape;
    if (typeof candidate.finishReason !== 'string') return null;
    return GEMINI_FINISH_REASONS.has(candidate.finishReason) ? candidate.finishReason : 'OTHER';
}

function hasUsableCandidate(response: GeminiResponseShape): boolean {
    try {
        extractSuccessfulCandidateText(response);
        return true;
    } catch {
        return false;
    }
}

function extractSuccessfulCandidateText(response: GeminiResponseShape): string {
    if (!Array.isArray(response.candidates) || response.candidates.length !== 1) {
        throw new Error('Gemini response did not include exactly one candidate');
    }

    const value = response.candidates[0];
    if (!value || typeof value !== 'object') {
        throw new Error('Gemini response did not include exactly one usable candidate');
    }
    const candidate = value as GeminiResponseCandidateShape;
    if (candidate.finishReason !== 'STOP') {
        throw new Error('Gemini response did not finish successfully');
    }

    const parts = candidate.content?.parts;
    if (!Array.isArray(parts)) {
        throw new Error('Gemini response did not include text');
    }
    const text = parts
        .filter(part => part && typeof part === 'object')
        .filter(part => (part as { thought?: unknown }).thought !== true)
        .map(part => (part as { text?: unknown }).text)
        .filter((part): part is string => typeof part === 'string')
        .join('')
        .trim();

    if (!text) {
        throw new Error('Gemini response did not include text');
    }
    return text;
}

async function emitAttemptTelemetry<T>(
    telemetry: GeminiAttemptTelemetry,
    hook: AnalyzeWithGeminiOptions<T>['onAttemptTelemetry'],
    parsedResult?: T,
    source: 'sdk' | 'pre-dispatch' = 'sdk',
): Promise<void> {
    console.log(source === 'sdk' ? 'Gemini SDK attempt telemetry:' : 'Gemini pre-dispatch rejection:', telemetry);
    if (!hook) return;

    try {
        if (telemetry.disposition === 'success') {
            await hook(telemetry, parsedResult);
        } else {
            await hook(telemetry);
        }
    } catch (error) {
        // A fenced result means the attempt telemetry committed, but the stale worker was
        // intentionally prevented from mutating request/cache state. Preserve that outcome so
        // callers do not misclassify it as an ambiguous persistence failure.
        if (error instanceof Error && error.name === 'AnalysisV2AiResultFenceError') {
            throw error;
        }
        throw durableAuditFailure('result', telemetry.stage, error);
    }
}

const DURABLE_AUDIT_REASON_CODES = new Set([
    'ANALYSIS_V2_AI_RESULT_VALIDATION_ERROR',
    'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED',
    'ANALYSIS_V2_AI_ATTEMPT_VALIDATION_ERROR',
    'ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR',
    'ANALYSIS_V2_AI_ATTEMPT_CONFLICT',
    'ANALYSIS_V2_AI_ATTEMPT_FENCE_MISMATCH',
    'ANALYSIS_V2_AI_ATTEMPT_JOB_FENCE_MISMATCH',
    'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE',
    'ANALYSIS_V2_AI_ATTEMPT_NOT_READY',
    'ANALYSIS_V2_AI_RESULT_PERSISTENCE_ERROR',
    'ANALYSIS_V2_GEMINI_LEASE_PERSISTENCE_ERROR',
    'ANALYSIS_V2_GEMINI_LEASE_FENCE_MISMATCH',
    'ANALYSIS_PROVIDER_ADMISSION_PERSISTENCE_ERROR',
    'ANALYSIS_PROVIDER_ADMISSION_FENCE_MISMATCH',
    'ANALYSIS_PROVIDER_ADMISSION_IDENTITY_CONFLICT',
    'ANALYSIS_PROVIDER_ADMISSION_CLAIM_CONFLICT',
    'ANALYSIS_PROVIDER_ADMISSION_RESOLUTION_PENDING',
]);

function durableAuditFailure(
    boundary: 'intent' | 'result', stage: AiStageName | null, error: unknown,
): Error {
    const message = error instanceof Error ? error.message : '';
    const prefix = message.split(':', 1)[0];
    const reason = DURABLE_AUDIT_REASON_CODES.has(prefix) ? prefix : 'unknown';
    const databaseCode = reason === 'ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR'
        || reason === 'ANALYSIS_V2_AI_RESULT_PERSISTENCE_ERROR'
        ? message.match(/\(((?:PGRST[0-9]{3}|[0-9][0-9A-Z]{4}))\)\.$/)?.[1] ?? null
        : null;
    console.warn(JSON.stringify({ event: 'gemini_durable_audit_failed', boundary, stage, reason, databaseCode }));
    return new Error(`AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR: Gemini attempt ${boundary} was not durably stored.`);
}

async function emitRequestTelemetry<T>(
    telemetry: GeminiRequestTelemetry,
    hook: AnalyzeWithGeminiOptions<T>['onTelemetry'],
): Promise<void> {
    if (!hook) return;
    try {
        await hook(telemetry);
    } catch {
        // Telemetry is best effort for legacy callers; the durable V2 attempt hook remains the
        // authoritative persistence boundary.
        console.warn('Gemini telemetry hook failed');
    }
}

const REQUEST_UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * 토큰 사용량을 DB에 저장
 */
export async function logTokenUsage(
    tokenUsage: TokenUsage,
    analysisType: string,
    requestId?: string,
    cachedHit: boolean = false,
    modelName: string = resolveVertexAIModel(),
    metadata: TokenLogMetadata = {}
): Promise<void> {
    const location = metadata.location ?? GOOGLE_CLOUD_LOCATION;
    const estimatedCostUsd = metadata.estimatedCostUsd
        ?? estimateGeminiRequestCost(tokenUsage, modelName, location)?.totalCostUsd
        ?? null;
    const baseRow = {
        request_id: requestId || null,
        prompt_tokens: tokenUsage.promptTokens,
        completion_tokens: tokenUsage.completionTokens,
        total_tokens: tokenUsage.totalTokens,
        analysis_type: analysisType,
        model_name: modelName,
        cached_hit: cachedHit,
    };

    let insertReturnedError = false;
    const stage = metadata.stage ?? 'legacy';
    try {
        const { supabaseAdmin } = await import('@/lib/supabase/admin');
        if (extendedTelemetrySupported !== false) {
            const { error } = await supabaseAdmin.from('gemini_token_usage').insert({
                ...baseRow,
                thinking_tokens: tokenUsage.thinkingTokens ?? 0,
                latency_ms: metadata.latencyMs ?? null,
                estimated_cost_usd: estimatedCostUsd,
                model_location: location,
            });

            if (!error) {
                extendedTelemetrySupported = true;
                if (tokenLogOutcomes.hasSubscribers) tokenLogOutcomes.publish({ stage, outcome: 'insert_acknowledged' });
                return;
            }

            const errorText = JSON.stringify(error).toLowerCase();
            const isMissingExtendedColumn = [
                'thinking_tokens',
                'latency_ms',
                'estimated_cost_usd',
                'model_location',
            ].some(column => errorText.includes(column))
                && (errorText.includes('schema cache')
                    || errorText.includes('column')
                    || errorText.includes('does not exist'));

            if (!isMissingExtendedColumn) {
                insertReturnedError = true;
                throw error;
            }

            extendedTelemetrySupported = false;
            console.warn('Extended Gemini telemetry columns are unavailable; using base token logging');
        }

        const { error } = await supabaseAdmin.from('gemini_token_usage').insert(baseRow);
        if (error) {
            insertReturnedError = true;
            throw error;
        }
        if (tokenLogOutcomes.hasSubscribers) tokenLogOutcomes.publish({ stage, outcome: 'insert_acknowledged' });
    } catch {
        // The legacy table has no operation/attempt key. A missing acknowledgement
        // cannot safely be retried without risking a duplicate usage row.
        const outcome = insertReturnedError ? 'insert_error_response' : 'insert_threw';
        if (tokenLogOutcomes.hasSubscribers) tokenLogOutcomes.publish({ stage, outcome });
        console.warn('Gemini token usage insert was not confirmed', { stage, outcome });
    }
}

/**
 * Gemini AI를 사용하여 프롬프트 분석 수행 (재시도 로직 + 토큰 추적 포함)
 * @param prompt - 분석 프롬프트
 * @param images - base64 인코딩된 이미지 배열 (선택)
 * @param options - 추가 옵션 (분석 타입, requestId 등)
 * @returns 파싱된 JSON 응답 + 토큰 사용량
 */
export async function analyzeWithGemini<T>(
    prompt: string,
    images: string[] | undefined,
    options: AnalyzeWithGeminiOptions<T>
): Promise<T> {
    const {
        analysisType = 'unknown',
        requestId,
        skipTokenLog = false,
        replayCapability,
        stage,
        aiStagePolicyVersion,
        abortSignal,
        model,
        thinkingLevel,
        mediaResolution,
        imageMediaResolutions,
        maxOutputTokens,
        temperature,
        promptVersion,
        schemaVersion,
        maxImages,
        startingAttempt = 1,
        disableSdkRetries = false,
        maxAttempts,
        retryResponseRejections = false,
        onTelemetry,
        budgetGuard: suppliedBudgetGuard,
        budgetRunId,
        budgetOrderId,
        budgetOperationKey,
        devLiveBudgetOperationKey,
        budgetRoute,
        onBeforeAttempt,
        onAttemptTelemetry,
        onRejectedResponseTelemetry,
        schema,
    } = options;
    if (stage !== undefined && !isAiStageName(stage)) {
        throw new Error('Gemini stage is not recognized');
    }
    if (
        maxOutputTokens !== undefined
        && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 65_536)
    ) {
        throw new Error('Gemini maxOutputTokens must be an integer from 1 to 65536');
    }
    if (
        temperature !== undefined
        && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)
    ) {
        throw new Error('Gemini temperature must be a number from 0 to 2');
    }
    if (
        promptVersion !== undefined
        && (!/^[A-Za-z0-9._:-]{1,64}$/.test(promptVersion))
    ) {
        throw new Error('Gemini promptVersion must be a bounded version identifier');
    }
    if (
        schemaVersion !== undefined
        && (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > 9_999)
    ) {
        throw new Error('Gemini schemaVersion must be an integer from 1 to 9999');
    }
    if (!Number.isSafeInteger(startingAttempt) || startingAttempt < 1 || startingAttempt > 4) {
        throw new Error('Gemini startingAttempt must be an integer from 1 to 4');
    }
    if (
        maxAttempts !== undefined
        && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 4)
    ) {
        throw new Error('Gemini maxAttempts must be an integer from 1 to 4');
    }
    if (retryResponseRejections && stage !== 'featureAnalysis') {
        throw new Error('Gemini response-rejection retries are restricted to featureAnalysis');
    }
    if (!stage && startingAttempt !== 1) {
        throw new Error('Gemini attempt resumption is available only for durable stage calls');
    }
    const explicitModel = validateExplicitModel(model);
    validateThinkingLevel(thinkingLevel);
    validateMediaResolution(mediaResolution);
    const statelessReplay = isReplayStatelessCapability(replayCapability);
    if (replayCapability !== undefined && !statelessReplay) {
        throw new Error('Gemini replay capability is invalid');
    }
    if (stage && skipTokenLog && !statelessReplay) {
        throw new Error('Gemini stage calls cannot skip durable token logging');
    }
    if (statelessReplay && !stage) {
        throw new Error('Stateless replay requires a staged call');
    }
    if (
        stage
        && (
            !requestId
            || !REQUEST_UUID_PATTERN.test(requestId)
            || typeof onBeforeAttempt !== 'function'
            || typeof onAttemptTelemetry !== 'function'
        )
    ) {
        throw new Error(
            'Gemini stage calls require a valid request UUID and durable attempt callbacks'
        );
    }

    const costOptimized = isVertexAICostOptimized();
    const resolvedPolicyVersion = stage
        ? assertSupportedAiStagePolicyVersion(aiStagePolicyVersion ?? AI_STAGE_POLICY_VERSION)
        : AI_STAGE_POLICY_VERSION;
    const stagePolicy = stage ? getAiStagePolicy(resolvedPolicyVersion, stage) : null;
    // Per-image resolution is a pinned production setting of the v2.11 feature call only, and it
    // only lowers images: MonoGPT can send a per-image LOW (or HIGH) but not a per-image MEDIUM.
    // Feature analysis never falls back to OpenAI; refuse the override if it ever could.
    if (imageMediaResolutions !== undefined && (
        stage !== 'featureAnalysis'
        || resolvedPolicyVersion !== AI_STAGE_POLICY_V211_VERSION
        || statelessReplay
        || ANALYSIS_OPENAI_FALLBACK_STAGES.has(stage)
        || imageMediaResolutions.length !== (images?.length ?? 0)
        || imageMediaResolutions.some(resolution => resolution !== null && resolution !== 'LOW')
    )) {
        throw new Error('Gemini imageMediaResolutions is restricted to the pinned v2.11 featureAnalysis call');
    }
    if (maxImages !== undefined && (
        !Number.isSafeInteger(maxImages)
        || maxImages < 0
        || maxImages > 10
        || stage !== 'genderTriage'
        || !aiStagePolicySupports(resolvedPolicyVersion, 'genderTriageMicrobatchV29')
    )) {
        throw new Error('Gemini maxImages override is restricted to bounded v2.9 gender batches');
    }
    const modelName = explicitModel
        ?? stagePolicy?.model
        ?? resolveVertexAIModel(process.env.VERTEX_AI_MODEL, costOptimized);
    const resolvedThinkingLevel = thinkingLevel
        ?? stagePolicy?.thinkingLevel
        ?? (costOptimized && modelName.startsWith('gemini-3')
            ? 'MINIMAL'
            : null);
    // Reject instead of changing thinking after the caller has bound a result identity.
    // The 3.7 family supports LOW/MEDIUM/HIGH; Flash-Lite can retain MINIMAL.
    if (resolvedThinkingLevel === 'MINIMAL' && isVertexAiEscalationModel(modelName)) {
        throw new Error('VERTEX_AI_THINKING_LEVEL_UNSUPPORTED');
    }
    const resolvedMediaResolution = mediaResolution
        ?? stagePolicy?.mediaResolution
        ?? (costOptimized ? 'LOW' : null);
    const resolvedMaxOutputTokens = maxOutputTokens
        ?? stagePolicy?.maxOutputTokens
        ?? (costOptimized ? 1_024 : undefined);
    const devLiveBudget = process.env.DEV_LIVE_WORKLOAD !== undefined
        || process.env.K_SERVICE?.startsWith('dev-live-')
        || isDevUiDeploymentContext()
        ? await import('@/lib/services/dev-ui/live-budget')
        : null;
    const devLiveApproval = devLiveBudget?.requireDevLiveProviderApproval();
    const monogpt = !devLiveBudget && !statelessReplay
        && (stage !== undefined || analysisType === 'precheckout_blite')
        && process.env.ANALYSIS_GEMINI_PROVIDER === 'monogpt';
    const monogptKey = monogpt ? readMonogptKey(modelName) : null;
    // Run the current owner-start Standard grant under the normal stage and shared
    // limits. Its database ledger reserves the maximum atomically across workers.
    const useDevStandardConcurrency = process.env.DEV_LIVE_WORKLOAD === 'paid'
        && process.env.DEV_LIVE_ANALYSIS_MODE === 'owner_start'
        && devLiveApproval?.planId === 'standard'
        && devLiveApproval.expiresAt === null;
    const resolvedMaxAttempts = maxAttempts
        ?? stagePolicy?.maxAttempts;
    // The durable intent ledger only allows another attempt after a confirmed 429.
    // Return a recorded response rejection to the caller's repair or fallback path.
    const resolvedRetryResponseRejections = statelessReplay
        && (retryResponseRejections || stagePolicy?.retryResponseRejections === true);
    const configuredBudgetGuard = ['1', 'true', 'yes', 'on'].includes(
        process.env.VERTEX_AI_BUDGET_GUARD_ENABLED?.trim().toLowerCase() ?? '',
    );
    // Owner-start runs reserve against their separate durable grant.
    // The shared daily ledger would combine distinct Dev runs.
    const resolvedBudgetGuard = devLiveApproval && process.env.DEV_LIVE_ANALYSIS_MODE === 'owner_start'
        ? null
        : suppliedBudgetGuard ?? (configuredBudgetGuard
            || Boolean(stage && aiStagePolicySupports(resolvedPolicyVersion, 'vertexAiCostGuardV1'))
            ? defaultVertexAiBudgetGuard()
            : null);
    if (devLiveBudget && devLiveBudgetOperationKey !== undefined && (
        devLiveBudgetOperationKey !== 'preflight:blite' || analysisType !== 'precheckout_blite'
        || !requestId || !REQUEST_UUID_PATTERN.test(requestId) || maxAttempts !== 1 || stage
    )) throw new Error('DEV_LIVE_VERTEX_ATTEMPT_IDENTITY_INVALID');
    const durableDevOperationKey = stage && !statelessReplay ? budgetOperationKey : devLiveBudgetOperationKey;
    const resolvedCostRoute = budgetRoute
        ?? (isVertexAiEscalationModel(modelName) ? 'high_value' : 'default');
    if (resolvedPolicyVersion === AI_STAGE_POLICY_V212_VERSION) {
        if (isVertexAiEscalationModel(modelName) && budgetRoute === undefined) {
            throw new Error('VERTEX_AI_ESCALATION_REASON_REQUIRED');
        }
        assertVertexAiCostRouteModel({ route: resolvedCostRoute, modelName });
    }
    const includeCostTelemetry = resolvedBudgetGuard !== null || budgetRoute !== undefined;
    // Legacy/non-stage callers may not provide a request ID. Keep each invocation in its own
    // budget scope so a process-global fallback key cannot deduplicate unrelated requests.
    const resolvedBudgetRunId = budgetRunId
        ?? requestId
        ?? `legacy:${analysisType}:${randomUUID()}`;
    const resolvedBudgetOperationKey = budgetOperationKey
        ?? `${stage ?? analysisType}:${requestId ?? resolvedBudgetRunId}`;
    const resolvedPromptVersion = promptVersion ?? stagePolicy?.promptVersion;
    const resolvedSchemaVersion = schemaVersion ?? stagePolicy?.schemaVersion;
    const imagePolicy = getAnalysisImagePolicy(costOptimized);
    const policyMaxImages = stagePolicy
        ? stagePolicy.profileImageLimit + stagePolicy.feedImageLimit
        : imagePolicy.maxImages;
    const selectedImages = images?.slice(0, maxImages ?? policyMaxImages) ?? [];
    const selectedImageMediaResolutions = imageMediaResolutions?.slice(0, selectedImages.length);
    // Production B-lite uses Vertex JSON mode; the local parser keeps the full contract.
    // Dev owner-start grants bind their reservation to the complete provider schema.
    const responseJsonSchema = !devLiveBudget && !stage && analysisType === 'precheckout_blite'
        ? undefined
        : zodToGeminiResponseJsonSchema(schema);
    const analysisStartedAt = performance.now();

    console.log('Gemini analysis started:', {
        stage: stage ?? null,
        mediaCount: selectedImages.length,
    });

    let lastError: Error | null = null;
    const finalAttemptNumber = Math.min(
        RETRY_CONFIG.maxRetries + 1,
        startingAttempt + (resolvedMaxAttempts ?? RETRY_CONFIG.maxRetries + 1) - 1,
    );

    for (
        let attemptNumber = startingAttempt;
        attemptNumber <= finalAttemptNumber;
        attemptNumber++
    ) {
        let featureSlots: PaidStandardFeatureSlots | undefined;
        let releasePaidFeature: (() => void) | undefined;
        let cachedResolver: Awaited<ReturnType<typeof acquireCachedResolverSlots>> | undefined;
        let budgetReservation: VertexAiBudgetReservation | null = null;
        let providerDispatchStarted = false;
        let responseReceivedBeforeAbort = false;
        let receivedCostUsd: number | null = null;
        let monogptCostUsd: number | null = null;
        let fallbackCostUsd: number | null = null;
        // Which provider answered this attempt: MonoGPT first, then Vertex, then OpenAI.
        let servedBy = (monogptKey ? 'monogpt' : 'vertex') as 'monogpt' | 'vertex' | 'openai';
        let committedFence: Error | undefined;
        let budgetSettled = false;
        let devUnusedSettlementFailed = false;
        let devRateLimitSettlementError: Error | null = null;
        try {
            if (abortSignal?.aborted) {
                throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
            }
            if (attemptNumber > startingAttempt) {
                const delay = getRetryDelay(attemptNumber - 2);
                console.log(
                    `Retry attempt ${attemptNumber - 1}/${RETRY_CONFIG.maxRetries} after ${delay}ms`
                );
                await sleep(delay, abortSignal);
                if (abortSignal?.aborted) {
                    throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
                }
            }

            if (stage === 'featureAnalysis' && paidStandardFeaturePoolEnabled()) {
                featureSlots = await paidStandardFeatureSlots(resolvedPolicyVersion, requestId);
                if (featureSlots) releasePaidFeature = await acquirePaidFeatureSlot(
                    getGeminiGenerationLimiter(), featureSlots, paidStandardFeatureAdmissionDeadline(), abortSignal,
                );
            }
            const admission = stage === 'genderResolution' && resolvedPolicyVersion === 'ai-stage-policy-v2.11'
                && !statelessReplay && attemptNumber === 1 ? currentStandardResolverAdmission() : undefined;
            const cached = admission?.cached;
            if (cached && admission.signal === abortSignal && cached.requestId === requestId && cached.operationKey === budgetOperationKey) {
                cachedResolver = await acquireCachedResolverSlots(getGeminiGenerationLimiter(), resolvedPolicyVersion,
                    cached.handlerDeadlineAtMs, admission.signal, cached.waitMs);
            }
            if (resolvedBudgetGuard) {
                budgetReservation = await resolvedBudgetGuard.reserve({
                    reservationKey: `${resolvedBudgetRunId}:${resolvedBudgetOperationKey}:${attemptNumber}`,
                    runId: resolvedBudgetRunId,
                    orderId: budgetOrderId,
                    operationKey: resolvedBudgetOperationKey,
                    attempt: attemptNumber,
                    modelName,
                    location: GOOGLE_CLOUD_LOCATION,
                    inputTokens: estimateVertexAiInputTokens(prompt, selectedImages.length),
                    maxOutputTokens: resolvedMaxOutputTokens
                        ?? stagePolicy?.maxOutputTokens
                        ?? 1_024,
                    route: resolvedCostRoute,
                });
            }

            let attemptStartedAt = performance.now();

            let response;
            try {
                // Keep client initialization and request assembly inside the settlement boundary:
                // a failed credential/project lookup must release its pre-dispatch reservation
                // because the provider was never reached.
                const client = monogptKey ? null : getGenAIClient();
                const parts: Part[] = [{ text: prompt }];

                // 이미지가 있으면 추가
                if (selectedImages.length > 0) {
                    selectedImages.forEach((image, index) => {
                        const partResolution = selectedImageMediaResolutions?.[index];
                        parts.push({
                            inlineData: {
                                mimeType: 'image/jpeg',
                                data: image,
                            },
                            // Only an overridden image carries its own level; the rest use the config.
                            ...(partResolution
                                ? { mediaResolution: { level: PART_MEDIA_RESOLUTION_CONFIG[partResolution] } }
                                : {}),
                        });
                    });
                }

                const config: GenerateContentConfig = {
                    responseMimeType: 'application/json',
                    ...(responseJsonSchema ? { responseJsonSchema } : {}),
                    httpOptions: {
                        timeout: AI_GEMINI_SDK_TIMEOUT_MS,
                        ...(devLiveBudget || disableSdkRetries ? { retryOptions: { attempts: 1 } } : {}),
                    },
                    ...(devLiveBudget ? { candidateCount: 1 } : {}),
                    ...(abortSignal ? { abortSignal } : {}),
                    ...(resolvedMaxOutputTokens !== undefined
                        ? { maxOutputTokens: resolvedMaxOutputTokens }
                        : {}),
                    ...(temperature !== undefined ? { temperature } : {}),
                    ...(resolvedMediaResolution
                        ? { mediaResolution: MEDIA_RESOLUTION_CONFIG[resolvedMediaResolution] }
                        : {}),
                    ...(resolvedThinkingLevel
                        ? {
                            thinkingConfig: {
                                thinkingLevel: THINKING_LEVEL_CONFIG[resolvedThinkingLevel],
                            },
                        }
                        : {}),
                };
                const generationRequest = {
                    model: modelName,
                    contents: [{ role: 'user', parts }],
                    config,
                };
                const generate = async () => {
                    if (client) return client.models.generateContent(generationRequest);
                    // Every provider of this attempt shares the first send's timeout.
                    const chainDeadline = performance.now() + AI_GEMINI_SDK_TIMEOUT_MS;
                    let primaryError: unknown;
                    try {
                        const result = await generateWithMonogpt({
                            apiKey: monogptKey!, model: modelName, prompt, images: selectedImages,
                            schema: responseJsonSchema, thinkingLevel: resolvedThinkingLevel,
                            mediaResolution: resolvedMediaResolution, maxOutputTokens: resolvedMaxOutputTokens,
                            ...(selectedImageMediaResolutions
                                ? { imageMediaResolutions: selectedImageMediaResolutions }
                                : {}),
                            temperature, signal: abortSignal,
                        });
                        monogptCostUsd = result.costUsd;
                        return result;
                    } catch (error) {
                        if (!isProviderFallbackError(error)) throw error;
                        primaryError = error;
                    }
                    // A failed chain ends with its most conservative outcome: a send that may have
                    // generated outranks every refusal, so the ledger never allows a retry after it.
                    let chainError = primaryError;
                    let lastError = primaryError;
                    const sendFallback = async <R extends GeminiResponseShape>(
                        to: 'vertex' | 'openai', send: (timeoutMs: number) => Promise<R>,
                    ): Promise<R | null> => {
                        const timeoutMs = Math.floor(chainDeadline - performance.now());
                        if (!isProviderFallbackError(lastError) || timeoutMs < PROVIDER_FALLBACK_MIN_REMAINING_MS
                            || abortSignal?.aborted || !reopenVertexDispatchForFallback()) return null;
                        logProviderFallback(stage, modelName, to, lastError);
                        const sent = { reachedNetwork: false };
                        try {
                            return await trackVertexFallbackSend(sent, () => send(timeoutMs));
                        } catch (error) {
                            if (sent.reachedNetwork && classifyGeminiGenerationError(error) === 'ambiguous') {
                                chainError = error;
                            }
                            lastError = error;
                            return null;
                        }
                    };
                    // After a MonoGPT 403, a fallback answer without a usable candidate ends as that 403.
                    const refusedByMonogpt = primaryError instanceof MonogptForbiddenError;
                    const vertexResponse = await sendFallback('vertex', timeoutMs => getGenAIClient().models.generateContent({
                        ...generationRequest,
                        config: { ...config, httpOptions: { ...config.httpOptions, timeout: timeoutMs, retryOptions: { attempts: 1 } } },
                    }));
                    if (vertexResponse) {
                        if (refusedByMonogpt && !hasUsableCandidate(vertexResponse)) throw primaryError;
                        servedBy = 'vertex';
                        return vertexResponse;
                    }
                    const openAiKey = stage && ANALYSIS_OPENAI_FALLBACK_STAGES.has(stage) ? readAnalysisOpenAiKey() : null;
                    const openAiResponse = openAiKey ? await sendFallback('openai', timeoutMs => generateWithOpenAiFallback({
                        apiKey: openAiKey, prompt, images: selectedImages, schema: responseJsonSchema,
                        thinkingLevel: resolvedThinkingLevel, mediaResolution: resolvedMediaResolution,
                        maxOutputTokens: resolvedMaxOutputTokens, signal: abortSignal, timeoutMs,
                    })) : null;
                    if (openAiResponse) {
                        if (refusedByMonogpt && !hasUsableCandidate(openAiResponse)) throw primaryError;
                        servedBy = 'openai';
                        fallbackCostUsd = openAiResponse.costUsd;
                        return openAiResponse;
                    }
                    logProviderFallback(stage, modelName, 'exhausted', lastError);
                    // A MonoGPT 403 isolates the feature without a retry, so it stays the outcome
                    // even when a fallback may have generated.
                    throw refusedByMonogpt ? primaryError : chainError;
                };
                const dispatch = async () => {
                    if (cachedResolver && performance.now() >= cachedResolver.latestStart) {
                        throw new Error('ANALYSIS_V2_AI_DEADLINE_TOO_SHORT');
                    }
                    if (abortSignal?.aborted) {
                        throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
                    }
                    attemptStartedAt = performance.now();
                    let intent: GeminiAttemptStartTelemetry | undefined;
                    let devReservation: DevLiveCostReservation | null = null;
                    const assertNotAborted = () => {
                        if (abortSignal?.aborted) throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
                    };
                    const prepareAttempt = async () => {
                        assertNotAborted();
                        // Check the Dev cap before stage audit acquires a lease or writes the attempt.
                        if (devLiveBudget && devLiveApproval) {
                            devReservation = await devLiveBudget.reserveDevLiveVertexAttempt(
                                devLiveApproval, generationRequest, GOOGLE_CLOUD_LOCATION,
                                durableDevOperationKey && requestId
                                    ? { requestId, operationKey: durableDevOperationKey, attempt: attemptNumber }
                                    : undefined,
                            );
                        }
                        assertNotAborted();
                        if (stage && requestId && stagePolicy && onBeforeAttempt) {
                            const telemetry: GeminiAttemptStartTelemetry = {
                                requestId,
                                modelName,
                                location: GOOGLE_CLOUD_LOCATION,
                                stage,
                                thinkingLevel: resolvedThinkingLevel,
                                mediaCount: selectedImages.length,
                                mediaResolution: resolvedMediaResolution,
                                promptVersion: resolvedPromptVersion!,
                                schemaVersion: resolvedSchemaVersion!,
                                maxOutputTokens: resolvedMaxOutputTokens
                                    ?? stagePolicy.maxOutputTokens,
                                attempt: attemptNumber,
                                retryCount: attemptNumber - 1,
                                costRoute: resolvedCostRoute,
                            };
                            try {
                                await onBeforeAttempt(telemetry);
                            } catch (error) {
                                if (
                                    error instanceof GeminiPreDispatchAdmissionError
                                    || error instanceof VertexDispatchAuthorizationError
                                    || error instanceof Error
                                        && AI_ADMISSION_SIGNAL_CODES.has(error.message)
                                ) {
                                    throw error;
                                }
                                throw durableAuditFailure('intent', stage, error);
                            }
                            intent = telemetry;
                        }
                    };
                    const window = new VertexDispatchWindow(AI_GEMINI_LEASE_SECONDS * 1_000, prepareAttempt);
                    try {
                        // For DAG work, SDK authentication completes before the DB gate
                        // and reservation. An unavailable gate leaves no attempt to replay.
                        if (!window.needsAuthorization) {
                            await prepareAttempt();
                            if (intent) window.assertCanStart();
                        }
                        assertNotAborted();
                        providerDispatchStarted = true;
                        const generated = intent || window.needsAuthorization
                            ? await window.run(generate)
                            : await generate();
                        responseReceivedBeforeAbort = !abortSignal?.aborted;
                        if (responseReceivedBeforeAbort && devLiveBudget && devReservation) {
                            const { tokenUsage, status } = extractStrictUsageMetadata(generated.usageMetadata);
                            if (status === 'complete' && tokenUsage) {
                                const cost = estimateGeminiRequestCost(tokenUsage, modelName, GOOGLE_CLOUD_LOCATION);
                                if (cost) await devLiveBudget.settleDevLiveVertexAttempt(devReservation, cost.totalCostUsd);
                            }
                        }
                        return generated;
                    } catch (error) {
                        // Entering the SDK may only have started authentication.
                        if (window.rejectedBeforeSend || (window.needsAuthorization && !window.hasSent)) {
                            providerDispatchStarted = false;
                        }
                        const unusedReservation = providerDispatchStarted ? null : devReservation;
                        if (devLiveBudget && unusedReservation) {
                            try {
                                await devLiveBudget.releaseUnusedDevLiveVertexAttempt(unusedReservation)
                                    .catch(() => devLiveBudget.releaseUnusedDevLiveVertexAttempt(unusedReservation));
                            } catch {
                                devUnusedSettlementFailed = true;
                                console.error('Dev Vertex unused reservation settlement could not be confirmed.');
                                throw new Error(devLiveBudget.DEV_LIVE_BUDGET_UNAVAILABLE);
                            }
                        }
                        if (window.authorizationError) throw window.authorizationError;
                        if (window.needsAuthorization && !window.hasEnteredFetch) {
                            // An SDK authentication failure or cancellation before the DB checks
                            // leaves no Vertex attempt to audit and may be redelivered safely.
                            throw new VertexDispatchAuthorizationError('unavailable');
                        }
                        if (window.rejectedBeforeSend) {
                            if (intent) {
                                await emitAttemptTelemetry({
                                    ...intent,
                                    tokenUsage: null,
                                    usageComplete: false,
                                    usageMetadataStatus: 'missing',
                                    latencyMs: Math.max(0, Math.round(performance.now() - attemptStartedAt)),
                                    estimatedCostUsd: null,
                                    disposition: 'rejected',
                                    finishReason: null,
                                }, onAttemptTelemetry, undefined, 'pre-dispatch');
                            }
                            throw new GeminiPreDispatchAdmissionError();
                        }
                        // Settle only the single Dev call that Vertex explicitly rejected.
                        if (providerDispatchStarted && devLiveBudget && devReservation && error instanceof ApiError && error.status === 429) {
                            try {
                                await devLiveBudget.settleDevLiveVertexAttempt(devReservation, 0);
                            } catch {
                                // Record the provider outcome, then end this call without retrying.
                                devRateLimitSettlementError = new Error(devLiveBudget.DEV_LIVE_BUDGET_UNAVAILABLE);
                            }
                        }
                        throw error;
                    }
                };
                response = cachedResolver ? await dispatch() : await runWithGenerationSlot(
                    stage ?? null,
                    resolvedPolicyVersion,
                    featureSlots,
                    attemptNumber,
                    devLiveBudget && !useDevStandardConcurrency
                        ? () => devLiveGenerationSlot.run(dispatch, abortSignal)
                        : dispatch,
                    abortSignal,
                );
                cachedResolver?.release();
                cachedResolver = undefined;
                releasePaidFeature?.();
                releasePaidFeature = undefined;
            } catch (generationError) {
                // The SDK no longer uses the local slots while its financial receipt is reconciled.
                cachedResolver?.release();
                cachedResolver = undefined;
                if (budgetReservation && !budgetSettled) {
                    if (providerDispatchStarted) {
                        await resolvedBudgetGuard?.settle(budgetReservation, {
                            actualCostUsd: null,
                        });
                    } else {
                        await resolvedBudgetGuard?.cancel(budgetReservation);
                    }
                    budgetSettled = true;
                }
                if (abortSignal?.aborted && !devUnusedSettlementFailed) {
                    throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
                }
                if (
                    generationError instanceof Error
                    && (
                        generationError instanceof GeminiPreDispatchAdmissionError
                        || generationError instanceof VertexDispatchAuthorizationError
                        ||
                        generationError.message.startsWith(
                            'AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR:'
                        )
                        || AI_ADMISSION_SIGNAL_CODES.has(generationError.message)
                        || generationError.message === devLiveBudget?.DEV_LIVE_BUDGET_UNAVAILABLE
                        || (!providerDispatchStarted && generationError instanceof DevLiveVertexBudgetReservationPendingError)
                        || generationError.message === devLiveBudget?.DEV_LIVE_BUDGET_EXCEEDED
                    )
                ) {
                    throw generationError;
                }
                const disposition = classifyGeminiGenerationError(generationError);
                const monogptForbiddenReason = generationError instanceof MonogptForbiddenError
                    ? await generationError.providerReason : null;
                const safeError = sanitizeGenerationError(
                    generationError, providerDispatchStarted, isMonogptBudgetLimitReason(monogptForbiddenReason),
                );
                await emitAttemptTelemetry({
                    tokenUsage: null,
                    usageComplete: false,
                    usageMetadataStatus: 'missing',
                    modelName,
                    location: GOOGLE_CLOUD_LOCATION,
                    stage: stage ?? null,
                    thinkingLevel: resolvedThinkingLevel,
                    mediaCount: selectedImages.length,
                    mediaResolution: resolvedMediaResolution,
                    promptVersion: resolvedPromptVersion ?? null,
                    schemaVersion: resolvedSchemaVersion ?? null,
                    maxOutputTokens: resolvedMaxOutputTokens ?? null,
                    latencyMs: Math.max(0, Math.round(performance.now() - attemptStartedAt)),
                    estimatedCostUsd: null,
                    attempt: attemptNumber,
                    retryCount: attemptNumber - 1,
                    disposition,
                    // This transport termination is distinct from pre-dispatch rejection
                    // and from a finish reason carried by a generated candidate.
                    finishReason: safeError instanceof GeminiGenerationRequestRejectedError
                        ? geminiRequestRejectionFinishReason(safeError) : null,
                    ...(includeCostTelemetry
                        ? {
                            preDispatchCostUsd: budgetReservation?.estimatedCostUsd ?? null,
                            costRoute: resolvedCostRoute,
                        }
                        : {}),
                }, onAttemptTelemetry);
                if (safeError instanceof GeminiGenerationRequestRejectedError) {
                    console.warn(JSON.stringify({
                        event: 'gemini.generation_request_rejected',
                        stage: stage ?? null,
                        model: modelName,
                        attempt: attemptNumber,
                        http_status: safeError.httpStatus,
                        ...(safeError.contentRejected ? { content_rejected: true } : {}),
                        ...(generationError instanceof MonogptForbiddenError
                            ? { provider_reason: monogptForbiddenReason }
                            : safeError.httpStatus === 403
                                ? { provider_reason: readVertexForbiddenReason(generationError) }
                                : {}),
                    }));
                }
                throw devRateLimitSettlementError ?? safeError;
            }

            // Receipt of this SDK response fences its usage to the current attempt.
            // A response first observed after cutoff retains the unknown charge.
            if (!responseReceivedBeforeAbort) {
                throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
            }
            const usage = extractStrictUsageMetadata(response.usageMetadata);
            const costEstimate = servedBy === 'vertex' && usage.tokenUsage
                ? estimateGeminiRequestCost(
                    usage.tokenUsage,
                    modelName,
                    GOOGLE_CLOUD_LOCATION
                )
                : null;
            receivedCostUsd = servedBy === 'monogpt' ? monogptCostUsd
                : servedBy === 'openai' ? fallbackCostUsd
                : costEstimate?.totalCostUsd ?? null;
            if (budgetReservation && !budgetSettled) {
                await resolvedBudgetGuard?.settle(budgetReservation, {
                    actualCostUsd: receivedCostUsd,
                });
                budgetSettled = true;
            }
            if (abortSignal?.aborted) {
                throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
            }
            const finishReason = readSingleCandidateFinishReason(response);
            let parsed: T | undefined;
            let completionError: Error | null = null;
            try {
                const text = extractSuccessfulCandidateText(response);
                parsed = parseGeminiJsonResponse(text, schema);
            } catch (error) {
                completionError = error instanceof Error ? error : new Error('Gemini response rejected');
            }

            const attemptTelemetry: GeminiAttemptTelemetry = {
                tokenUsage: usage.tokenUsage,
                usageComplete: usage.status === 'complete',
                usageMetadataStatus: usage.status,
                modelName,
                location: GOOGLE_CLOUD_LOCATION,
                stage: stage ?? null,
                thinkingLevel: resolvedThinkingLevel,
                mediaCount: selectedImages.length,
                mediaResolution: resolvedMediaResolution,
                promptVersion: resolvedPromptVersion ?? null,
                schemaVersion: resolvedSchemaVersion ?? null,
                maxOutputTokens: resolvedMaxOutputTokens ?? null,
                latencyMs: Math.max(0, Math.round(performance.now() - attemptStartedAt)),
                estimatedCostUsd: usage.status === 'complete' ? receivedCostUsd : null,
                attempt: attemptNumber,
                retryCount: attemptNumber - 1,
                disposition: completionError ? 'response_rejected' : 'success',
                finishReason,
                ...(includeCostTelemetry
                    ? {
                        preDispatchCostUsd: budgetReservation?.estimatedCostUsd ?? null,
                        costRoute: resolvedCostRoute,
                    }
                    : {}),
                ...(completionError
                    ? { responseRejection: responseRejectionDiagnostics(completionError) }
                    : {}),
            };

            // V2 persists the validated result and attempt outcome before any best-effort legacy log.
            if (abortSignal?.aborted) {
                throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
            }
            const rejectedResponse = completionError;
            const terminalHook = rejectedResponse && onRejectedResponseTelemetry
                ? (telemetry: GeminiAttemptTelemetry) => onRejectedResponseTelemetry(telemetry, rejectedResponse)
                : onAttemptTelemetry;
            try {
                await emitAttemptTelemetry(attemptTelemetry, terminalHook, completionError ? undefined : parsed);
            } catch (error) {
                // The durable store reports committed telemetry explicitly when a
                // stale worker cannot publish the result. Other audit errors have
                // no such proof and must leave the secondary log untouched.
                if (!stage || !(error instanceof Error) || error.name !== 'AnalysisV2AiResultFenceError'
                    || !('telemetryCommitted' in error) || error.telemetryCommitted !== true) throw error;
                committedFence = error;
            }
            if (!stage && abortSignal?.aborted) throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
            if (stage && tokenLogOutcomes.hasSubscribers) {
                if (committedFence) tokenLogOutcomes.publish({ stage, outcome: 'audit_committed_fenced' });
                else if (abortSignal?.aborted) tokenLogOutcomes.publish({ stage, outcome: 'audit_committed_then_aborted' });
            }

            // The SDK returned before cutoff and the V2 terminal audit committed.
            // Cancellation may stop publication, but it cannot undo this measured usage.
            if (!skipTokenLog && !statelessReplay && usage.tokenUsage) {
                await logTokenUsage(usage.tokenUsage, analysisType, requestId, false, modelName, {
                    stage,
                    latencyMs: attemptTelemetry.latencyMs,
                    location: attemptTelemetry.location,
                    estimatedCostUsd: attemptTelemetry.estimatedCostUsd,
                });
            }
            if (committedFence) throw committedFence;
            if (stage && abortSignal?.aborted) throw new Error('AI_GENERATION_DEADLINE_EXCEEDED');
            emitResponseRejectionDiagnostic(attemptTelemetry);

            if (completionError) {
                throw new Error(
                    `${AI_GENERATION_RESPONSE_REJECTED_ERROR_PREFIX} generated response failed strict validation.`,
                    { cause: completionError },
                );
            }

            const telemetry: GeminiRequestTelemetry = {
                tokenUsage: attemptTelemetry.tokenUsage,
                usageComplete: attemptTelemetry.usageComplete,
                usageMetadataStatus: attemptTelemetry.usageMetadataStatus,
                modelName: attemptTelemetry.modelName,
                location: attemptTelemetry.location,
                stage: attemptTelemetry.stage,
                thinkingLevel: attemptTelemetry.thinkingLevel,
                mediaCount: attemptTelemetry.mediaCount,
                mediaResolution: attemptTelemetry.mediaResolution,
                promptVersion: attemptTelemetry.promptVersion,
                schemaVersion: attemptTelemetry.schemaVersion,
                maxOutputTokens: attemptTelemetry.maxOutputTokens,
                latencyMs: Math.max(0, Math.round(performance.now() - analysisStartedAt)),
                estimatedCostUsd: attemptTelemetry.estimatedCostUsd,
                ...(includeCostTelemetry
                    ? {
                        preDispatchCostUsd: attemptTelemetry.preDispatchCostUsd,
                        costRoute: attemptTelemetry.costRoute,
                    }
                    : {}),
            };
            console.log('Gemini request telemetry:', telemetry);
            await emitRequestTelemetry(telemetry, onTelemetry);
            console.log('--- AnalyzeWithGemini End (Success) ---');

            return parsed as T;
        } catch (error) {
            // Retry an unconfirmed settlement with the same receipt, even without
            // a cutoff. An unknown charge keeps its conservative reservation.
            if (budgetReservation && !budgetSettled) {
                if (providerDispatchStarted) {
                    await resolvedBudgetGuard?.settle(budgetReservation, {
                        actualCostUsd: receivedCostUsd,
                    });
                } else {
                    await resolvedBudgetGuard?.cancel(budgetReservation);
                }
                budgetSettled = true;
            }
            if (committedFence && error === committedFence) throw committedFence;
            if (abortSignal?.aborted && !devUnusedSettlementFailed) {
                lastError = new Error('AI_GENERATION_DEADLINE_EXCEEDED');
                console.error(`Gemini API Error (attempt ${attemptNumber}):`, lastError.message);
                console.error('--- AnalyzeWithGemini End (Failed) ---');
                throw lastError;
            }
            lastError = error instanceof Error ? error : new Error(String(error));
            console.error(`Gemini API Error (attempt ${attemptNumber}):`, lastError.message);

            // 재시도 불가능한 에러거나 마지막 시도면 throw
            const retryableResponseRejection = resolvedRetryResponseRejections
                && error instanceof Error
                && error.message.startsWith(AI_GENERATION_RESPONSE_REJECTED_ERROR_PREFIX);
            if (
                (!(error instanceof RetryableGeminiRateLimitError) && !retryableResponseRejection)
                || attemptNumber >= finalAttemptNumber
            ) {
                console.error('--- AnalyzeWithGemini End (Failed) ---');
                throw lastError;
            }
        } finally {
            cachedResolver?.release();
            releasePaidFeature?.();
        }
    }

    // 이론적으로 도달 불가능하지만 TypeScript를 위해
    throw lastError || new Error('Unknown error');
}

/**
 * 이미지 URL을 base64로 변환
 * Instagram CDN URL은 지역 기반이라 Vercel 서버에서 직접 접근이 불가할 수 있음
 * 실패 시 외부 프록시 서비스(weserv.nl)를 통해 재시도
 */
export async function imageUrlToBase64(url: string): Promise<string> {
    return imageUrlToNormalizedBase64(url);
}

/**
 * 일별 토큰 사용량 조회
 */
export async function getDailyTokenUsage(days: number = 7): Promise<{
    date: string;
    analysisType: string;
    modelName: string;
    apiCalls: number;
    cacheHits: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedCostUsd: number | null;
    latencySamples: number;
    averageLatencyMs: number | null;
}[]> {
    const { supabaseAdmin } = await import('@/lib/supabase/admin');
    const { data, error } = await supabaseAdmin
        .from('gemini_token_usage')
        .select('*')
        .gte('created_at', new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString())
        .order('created_at', { ascending: false });

    if (error) {
        console.error('Failed to get token usage:', error);
        return [];
    }

    // 일별 집계
    const dailyStats = new Map<string, {
        date: string;
        analysisType: string;
        modelName: string;
        apiCalls: number;
        cacheHits: number;
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        estimatedCostUsd: number | null;
        latencySamples: number;
        totalLatencyMs: number;
    }>();

    for (const row of data || []) {
        const date = new Date(row.created_at).toISOString().split('T')[0];
        const modelName = row.model_name || 'unknown';
        const key = `${date}-${row.analysis_type}-${modelName}`;

        const existing = dailyStats.get(key) || {
            date,
            analysisType: row.analysis_type,
            modelName,
            apiCalls: 0,
            cacheHits: 0,
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            latencySamples: 0,
            totalLatencyMs: 0,
        };

        const tokenUsage: TokenUsage = {
            promptTokens: row.prompt_tokens ?? 0,
            completionTokens: row.completion_tokens ?? 0,
            totalTokens: row.total_tokens ?? 0,
            thinkingTokens: row.thinking_tokens ?? undefined,
        };
        const calculatedCost = estimateGeminiRequestCost(
            tokenUsage,
            modelName,
            row.model_location || GOOGLE_CLOUD_LOCATION
        );
        const storedCost = Number(row.estimated_cost_usd);
        const estimatedCostUsd = row.estimated_cost_usd !== null
            && row.estimated_cost_usd !== undefined
            && Number.isFinite(storedCost)
            ? storedCost
            : calculatedCost?.totalCostUsd ?? null;
        const latencyMs = Number(row.latency_ms);

        existing.apiCalls += row.cached_hit ? 0 : 1;
        existing.cacheHits += row.cached_hit ? 1 : 0;
        existing.promptTokens += tokenUsage.promptTokens;
        existing.completionTokens += tokenUsage.completionTokens;
        existing.totalTokens += tokenUsage.totalTokens;
        existing.estimatedCostUsd = existing.estimatedCostUsd === null || estimatedCostUsd === null
            ? null
            : Number((existing.estimatedCostUsd + estimatedCostUsd).toFixed(12));
        if (row.latency_ms !== null && row.latency_ms !== undefined && Number.isFinite(latencyMs)) {
            existing.latencySamples += 1;
            existing.totalLatencyMs += latencyMs;
        }

        dailyStats.set(key, existing);
    }

    return Array.from(dailyStats.values()).map(({ totalLatencyMs, ...stats }) => ({
        ...stats,
        averageLatencyMs: stats.latencySamples > 0
            ? Math.round(totalLatencyMs / stats.latencySamples)
            : null,
    }));
}
