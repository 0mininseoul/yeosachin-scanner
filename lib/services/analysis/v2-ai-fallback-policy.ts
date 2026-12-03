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

export function allowsAnalysisV2RejectedRequestFallback(stage: AiStageName): boolean {
    return stage === 'privateAccountName' || stage === 'partnerSafety' || stage === 'genderTriage';
}

export function isAnalysisV2RejectedRequestFallback(error: unknown, stage: AiStageName): boolean {
    return error instanceof GeminiGenerationRequestRejectedError && error.httpStatus === 403
        && allowsAnalysisV2RejectedRequestFallback(stage);
}
