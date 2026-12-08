export type GeminiGenerationErrorDisposition =
    | 'rate_limited'
    | 'ambiguous'
    | 'rejected';

export const AI_AMBIGUOUS_GENERATION_ERROR_PREFIX =
    'AI_AMBIGUOUS_GENERATION_ERROR:';
export const AI_GENERATION_RESPONSE_REJECTED_ERROR_PREFIX =
    'AI_GENERATION_RESPONSE_REJECTED_ERROR:';
export const AI_RATE_LIMIT_ERROR_PREFIX = 'AI_RATE_LIMIT_ERROR:';
export const GEMINI_HTTP_FORBIDDEN_FINISH_REASON = 'REQUEST_HTTP_403';
/**
 * A 400 or 422 whose provider body names a content or safety reason. Like a 403, nothing was
 * generated, so stages that already settle a 403 per batch settle this the same way. Any other
 * 4xx (auth, missing model, a malformed request) keeps no finish reason and stays loud.
 */
export const GEMINI_HTTP_CONTENT_REJECTED_FINISH_REASON = 'REQUEST_HTTP_4XX_CONTENT';

/**
 * HTTP 402: the provider key or account is out of credit or over its spending limit
 * (MonoGPT/OpenRouter key limit). No retry can succeed until an operator raises the
 * limit, so it carries its own code and the worker stops the order and alerts at once.
 */
export const AI_PROVIDER_BILLING_LIMIT_ERROR_CODE = 'AI_PROVIDER_BILLING_LIMIT_ERROR';

export class GeminiGenerationRequestRejectedError extends Error {
    constructor(
        readonly httpStatus: number | null,
        readonly contentRejected = false,
    ) {
        super(httpStatus === 402
            ? `${AI_PROVIDER_BILLING_LIMIT_ERROR_CODE}: the AI provider refused the request for a credit or key limit.`
            : 'AI_GENERATION_REQUEST_ERROR: Gemini rejected the generation request.');
        this.name = 'GeminiGenerationRequestRejectedError';
    }
}

/** The finish reason a usage-less request rejection is audited under, or null when it has none. */
export function geminiRequestRejectionFinishReason(
    error: GeminiGenerationRequestRejectedError,
): string | null {
    if (error.httpStatus === 403) return GEMINI_HTTP_FORBIDDEN_FINISH_REASON;
    return error.contentRejected ? GEMINI_HTTP_CONTENT_REJECTED_FINISH_REASON : null;
}

/** True when the transport marked a non-403 4xx as a content or safety rejection. */
export function readGeminiContentRejection(error: unknown, depth = 0): boolean {
    if (!error || typeof error !== 'object' || depth > 2) return false;
    const candidate = error as { contentRejected?: unknown; cause?: unknown };
    return candidate.contentRejected === true || readGeminiContentRejection(candidate.cause, depth + 1);
}

export function isAmbiguousGeminiGenerationError(error: unknown): boolean {
    return error instanceof Error
        && error.message.startsWith(AI_AMBIGUOUS_GENERATION_ERROR_PREFIX);
}

export function isRecoverableGeminiResponseError(error: unknown): boolean {
    return error instanceof Error
        && error.message.startsWith(AI_GENERATION_RESPONSE_REJECTED_ERROR_PREFIX);
}

export function isGeminiRateLimitError(error: unknown): boolean {
    return error instanceof Error
        && error.message.startsWith(AI_RATE_LIMIT_ERROR_PREFIX);
}

const AMBIGUOUS_TRANSPORT_PATTERNS = [
    /\b(?:econnreset|etimedout|eai_again|enotfound)\b/i,
    /\b(?:network|socket)\b/i,
    /\bfetch failed\b/i,
    /\bconnection reset\b/i,
    /\bsocket hang up\b/i,
    /\b(?:timed out|timeout)\b/i,
    /\bdeadline exceeded\b/i,
    /\babort(?:ed|error)?\b/i,
    /\bhttp\s*5\d\d\b/i,
    /\b5\d\d\b/i,
];

function numericStatus(value: unknown): number | null {
    if (typeof value === 'number' && Number.isInteger(value)) {
        return value;
    }
    if (typeof value === 'string' && /^\d{3}$/.test(value.trim())) {
        return Number(value);
    }
    return null;
}

export function readGeminiHttpStatus(error: unknown, depth = 0): number | null {
    if (!error || typeof error !== 'object' || depth > 2) {
        return null;
    }

    const candidate = error as {
        status?: unknown;
        statusCode?: unknown;
        response?: { status?: unknown };
        cause?: unknown;
    };
    return numericStatus(candidate.status)
        ?? numericStatus(candidate.statusCode)
        ?? numericStatus(candidate.response?.status)
        ?? readGeminiHttpStatus(candidate.cause, depth + 1);
}

function readMessages(error: unknown, depth = 0): string[] {
    if (depth > 2) return [];
    if (typeof error === 'string') return [error];
    if (!error || typeof error !== 'object') return [];

    const candidate = error as { message?: unknown; cause?: unknown };
    return [
        ...(typeof candidate.message === 'string' ? [candidate.message] : []),
        ...readMessages(candidate.cause, depth + 1),
    ];
}

/**
 * Only an explicit 429 is safe to retry. Transport failures and server errors can
 * arrive after generation started, so retrying them could produce a second charge.
 */
export function classifyGeminiGenerationError(
    error: unknown
): GeminiGenerationErrorDisposition {
    const status = readGeminiHttpStatus(error);
    if (status === 429) return 'rate_limited';
    if (status === 408 || (status !== null && status >= 500)) return 'ambiguous';

    const messages = readMessages(error);
    if (messages.some(message => AMBIGUOUS_TRANSPORT_PATTERNS.some(pattern => pattern.test(message)))) {
        return 'ambiguous';
    }
    // A concrete non-timeout 4xx response establishes that generation was rejected.
    if (status !== null && status >= 400 && status < 500) return 'rejected';

    // Unknown SDK failures cannot establish whether the service started processing.
    return 'ambiguous';
}
