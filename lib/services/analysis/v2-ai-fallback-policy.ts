import {
    GeminiGenerationRequestRejectedError,
    isGeminiRateLimitError,
    isRecoverableGeminiResponseError,
} from '@/lib/services/ai/gemini-generation-policy';
import type { AiStageName } from '@/lib/services/ai/stage-policy';

export class AnalysisV2AiResultRateLimitExhaustedError extends Error {
    constructor() {
        super('ANALYSIS_V2_AI_RESULT_RATE_LIMIT_EXHAUSTED');
        this.name = 'AnalysisV2AiResultRateLimitExhaustedError';
    }
}

export class AnalysisV2AiTerminalUnavailableError extends Error {
    constructor() {
        super('ANALYSIS_V2_AI_TERMINAL_UNAVAILABLE');
        this.name = 'AnalysisV2AiTerminalUnavailableError';
    }
}

export class AnalysisV2AiFeatureUnavailableError extends AnalysisV2AiTerminalUnavailableError {
    constructor() {
        super();
        this.name = 'AnalysisV2AiFeatureUnavailableError';
    }
}

export class AnalysisV2AiFeatureOverviewUnavailableError extends AnalysisV2AiFeatureUnavailableError {
    constructor() {
        super();
        this.name = 'AnalysisV2AiFeatureOverviewUnavailableError';
    }
}

export function isAnalysisV2AiDeterministicFallbackError(error: unknown): boolean {
    return isRecoverableGeminiResponseError(error)
        || isGeminiRateLimitError(error)
        || error instanceof AnalysisV2AiResultRateLimitExhaustedError
        || error instanceof AnalysisV2AiTerminalUnavailableError;
}

/**
 * Stages whose usage-less request rejection settles per batch or candidate instead of failing
 * the order. A highRiskNarrative rejection settles with the deterministic template copy.
 */
export function allowsAnalysisV2RejectedRequestFallback(stage: AiStageName): boolean {
    return stage === 'privateAccountName' || stage === 'partnerSafety' || stage === 'genderTriage'
        || stage === 'highRiskNarrative';
}

const storedResultRejections = new WeakSet<object>();

/**
 * Marks a ZodError raised by a stored result (a checkpoint the stage reads back) that fails the
 * stage's current schema. The error stays a ZodError, so an unhandled one is classified as before;
 * stages that can regenerate or hold one candidate check the mark first.
 */
export function markAnalysisV2StoredResultInvalid<E extends object>(error: E): E {
    storedResultRejections.add(error);
    return error;
}

export function isAnalysisV2StoredResultInvalid(error: unknown): boolean {
    return typeof error === 'object' && error !== null && storedResultRejections.has(error);
}

/**
 * A usage-less 403, or a 400/422 whose body names a content or safety reason. Other 4xx
 * rejections (auth, missing model, malformed request) are not settled here and stay loud.
 */
export function isAnalysisV2SettledRequestRejection(error: unknown): boolean {
    return error instanceof GeminiGenerationRequestRejectedError
        && (error.httpStatus === 403 || error.contentRejected);
}

export function isAnalysisV2RejectedRequestFallback(error: unknown, stage: AiStageName): boolean {
    return isAnalysisV2SettledRequestRejection(error)
        && allowsAnalysisV2RejectedRequestFallback(stage);
}
