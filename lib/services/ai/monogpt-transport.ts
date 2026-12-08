import { z } from 'zod';
import { vertexDispatchFetch } from './vertex-dispatch-window';
import { AI_GEMINI_SDK_TIMEOUT_MS, type AiMediaResolution, type AiThinkingLevel } from './stage-policy';

const OPENROUTER_COMPLETIONS = 'https://openrouter.ai/api/v1/chat/completions';
const MONOGPT_MODELS = new Set(['gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-3.7-flash']);

const finishReasons: Readonly<Record<string, string>> = {
    stop: 'STOP',
    length: 'MAX_TOKENS',
    content_filter: 'SAFETY',
};

const usageSchema = z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
    completion_tokens_details: z.object({ reasoning_tokens: z.number().int().nonnegative().optional() }).nullish(),
});
const choiceSchema = z.object({
    finish_reason: z.string(),
    message: z.object({ content: z.string().nullish() }),
});
const responseSchema = z.object({
    model: z.string(),
    provider: z.enum(['Google', 'Google Vertex']),
    choices: z.array(choiceSchema).length(1),
});
const receiptSchema = z.object({ cost: z.number().min(0).max(999.999999999999) });

const MAX_FORBIDDEN_BODY_BYTES = 16_384;
const FORBIDDEN_BODY_TIMEOUT_MS = 150;
const forbiddenReasonByBudgetSource = {
    openrouter_guardrail_budget: 'OPENROUTER_GUARDRAIL_BUDGET',
    openrouter_workspace_budget: 'OPENROUTER_WORKSPACE_BUDGET',
    openrouter_key_limit: 'OPENROUTER_KEY_LIMIT',
} as const;
const forbiddenReasonByErrorType = {
    content_policy_violation: 'OPENROUTER_CONTENT_POLICY_VIOLATION',
    permission_denied: 'OPENROUTER_PERMISSION_DENIED',
    refusal: 'OPENROUTER_REFUSAL',
} as const;
type MonogptForbiddenReason =
    | (typeof forbiddenReasonByBudgetSource)[keyof typeof forbiddenReasonByBudgetSource]
    | (typeof forbiddenReasonByErrorType)[keyof typeof forbiddenReasonByErrorType]
    | 'OPENROUTER_GUARDRAIL_BLOCKED';

const forbiddenEnvelopeSchema = z.object({
    error: z.object({ code: z.literal(403), metadata: z.unknown().optional() }),
    openrouter_metadata: z.unknown().optional(),
});
const forbiddenMetadataSchema = z.object({
    limit_source: z.enum(['openrouter_guardrail_budget', 'openrouter_workspace_budget', 'openrouter_key_limit']).optional().catch(undefined),
    error_type: z.enum(['content_policy_violation', 'permission_denied', 'refusal']).optional().catch(undefined),
});
const routerMetadataSchema = z.object({ pipeline: z.array(z.unknown()) });
const blockedGuardrailSchema = z.object({
    type: z.literal('guardrail'),
    data: z.object({ action: z.literal('blocked') }),
});

function classifyForbiddenResponse(value: unknown): MonogptForbiddenReason | null {
    const envelope = forbiddenEnvelopeSchema.safeParse(value);
    if (!envelope.success) return null;

    const metadata = forbiddenMetadataSchema.safeParse(envelope.data.error.metadata).data;
    if (metadata?.limit_source) return forbiddenReasonByBudgetSource[metadata.limit_source];

    const router = routerMetadataSchema.safeParse(envelope.data.openrouter_metadata).data;
    if (router?.pipeline.some(stage => blockedGuardrailSchema.safeParse(stage).success)) {
        return 'OPENROUTER_GUARDRAIL_BLOCKED';
    }
    return metadata?.error_type ? forbiddenReasonByErrorType[metadata.error_type] : null;
}

/** Reads a small JSON error body within a short deadline; anything else yields null. */
async function readBoundedErrorJson(response: Response): Promise<unknown> {
    const body = response.body;
    if (!body) return null;
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
        || Number(response.headers.get('content-length')) > MAX_FORBIDDEN_BODY_BYTES) {
        void body.cancel().catch(() => {});
        return null;
    }

    const reader = body.getReader();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read(): Promise<unknown> {
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.byteLength;
            if (bytes > MAX_FORBIDDEN_BODY_BYTES) return null;
            chunks.push(next.value);
        }
        return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
    }

    try {
        return await Promise.race([
            read(),
            new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), FORBIDDEN_BODY_TIMEOUT_MS); }),
        ]);
    } catch {
        return null;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

async function readForbiddenResponse(response: Response): Promise<MonogptForbiddenReason | null> {
    return classifyForbiddenResponse(await readBoundedErrorJson(response));
}

/** Only these statuses can carry a content rejection; 401, 402, 404 and the rest stay loud. */
const CONTENT_REJECTION_STATUSES = new Set([400, 422]);
const contentErrorEnvelopeSchema = z.object({
    error: z.object({ code: z.union([z.literal(400), z.literal(422)]), metadata: z.unknown().optional() }),
});
const contentErrorMetadataSchema = z.object({
    error_type: z.enum(['content_policy_violation', 'refusal']).optional().catch(undefined),
    raw: z.unknown().optional(),
});
// A Google block reason, as Vertex reports it on a blocked prompt or candidate.
const GOOGLE_CONTENT_BLOCK_REASON = new RegExp(
    String.raw`\b(?:block_?reason|finish_?reason)\b[\\"'\s:=]*(?:BLOCK_REASON_)?`
        + String.raw`(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|JAILBREAK|MODEL_ARMOR)\b`,
    'i',
);

/**
 * True only when a 400 or 422 body names a content or safety reason: OpenRouter's own error type,
 * or a Google block reason in the upstream error. A malformed request names neither.
 */
export function isMonogptContentRejectionBody(value: unknown): boolean {
    const envelope = contentErrorEnvelopeSchema.safeParse(value);
    if (!envelope.success) return false;
    const metadata = contentErrorMetadataSchema.safeParse(envelope.data.error.metadata).data;
    if (!metadata) return false;
    if (metadata.error_type) return true;
    const raw = typeof metadata.raw === 'string' ? metadata.raw
        : metadata.raw === undefined ? '' : JSON.stringify(metadata.raw);
    return GOOGLE_CONTENT_BLOCK_REASON.test(raw);
}

const budgetLimitReasons: ReadonlySet<MonogptForbiddenReason> = new Set(Object.values(forbiddenReasonByBudgetSource));

/**
 * A 403 whose body names a budget or key limit: the same operator problem as a 402 (no retry
 * or other candidate can succeed until the limit is raised), never a refusal of this request.
 */
export function isMonogptBudgetLimitReason(reason: MonogptForbiddenReason | null): boolean {
    return reason !== null && budgetLimitReasons.has(reason);
}

export class MonogptForbiddenError extends Error {
    readonly status = 403;

    constructor(readonly providerReason: Promise<MonogptForbiddenReason | null>) {
        super('MONOGPT_GENERATION_HTTP_ERROR');
    }
}


interface MonogptRequest {
    apiKey: string;
    model: string;
    prompt: string;
    images: readonly string[];
    schema?: Record<string, unknown>;
    thinkingLevel?: AiThinkingLevel | null;
    mediaResolution?: AiMediaResolution | null;
    /** Per-image override aligned with `images`; null keeps `mediaResolution`. */
    imageMediaResolutions?: readonly (AiMediaResolution | null)[];
    maxOutputTokens?: number;
    temperature?: number;
    signal?: AbortSignal;
}

/**
 * OpenRouter's image `detail` has no medium level: 'medium' is ignored and 'auto' bills Gemini at
 * HIGH (~1,090 prompt tokens per image). MEDIUM is reached only through the request-level
 * `media_resolution`, which OpenRouter passes to Vertex (~540 per image). An image's own 'low' or
 * 'high' detail still overrides it; 'auto' follows it.
 */
const OPENROUTER_MEDIUM_MEDIA_RESOLUTION = 'MEDIA_RESOLUTION_MEDIUM';

function detailFor(resolution: AiMediaResolution | null | undefined): 'low' | 'high' | 'auto' {
    return resolution === 'LOW' ? 'low' : resolution === 'HIGH' ? 'high' : 'auto';
}

export function readMonogptKey(model: string): string {
    if (!MONOGPT_MODELS.has(model)) throw new Error('MONOGPT_MODEL_UNSUPPORTED');
    const key = process.env.ANALYSIS_MONOGPT_OPENROUTER_KEY?.trim();
    if (!key?.startsWith('sk-or-v1-')) throw new Error('MONOGPT_OPENROUTER_KEY_UNAVAILABLE');
    return key;
}

export async function generateWithMonogpt(input: MonogptRequest) {
    if (input.imageMediaResolutions && input.imageMediaResolutions.length !== input.images.length) {
        throw new Error('MONOGPT_IMAGE_MEDIA_RESOLUTIONS_MISMATCH');
    }
    // A per-image MEDIUM can only follow a request-level MEDIUM ('auto'); under another level it
    // would silently be sent at that level instead.
    if (input.mediaResolution !== 'MEDIUM' && input.imageMediaResolutions?.includes('MEDIUM')) {
        throw new Error('MONOGPT_IMAGE_MEDIUM_REQUIRES_MEDIUM_REQUEST');
    }
    const mediumRequest = input.mediaResolution === 'MEDIUM' && input.images.length > 0;
    const model = `google/${input.model}`;
    const timeout = AbortSignal.timeout(AI_GEMINI_SDK_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
    const detail = detailFor(input.mediaResolution);
    const response = await vertexDispatchFetch(OPENROUTER_COMPLETIONS, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
            Authorization: `Bearer ${input.apiKey}`,
            'Content-Type': 'application/json',
            'X-OpenRouter-Metadata': 'enabled',
        },
        body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: [
                { type: 'text', text: input.prompt },
                ...input.images.map((image, index) => ({
                    type: 'image_url', image_url: {
                        url: `data:image/jpeg;base64,${image}`,
                        detail: input.imageMediaResolutions?.[index] ? detailFor(input.imageMediaResolutions[index]) : detail,
                    },
                })),
            ] }],
            ...(mediumRequest ? { media_resolution: OPENROUTER_MEDIUM_MEDIA_RESOLUTION } : {}),
            provider: { only: ['google-vertex/global'], allow_fallbacks: false, require_parameters: true, data_collection: 'deny', zdr: true },
            usage: { include: true },
            response_format: input.schema
                ? { type: 'json_schema', json_schema: { name: 'analysis', strict: true, schema: input.schema } }
                : { type: 'json_object' },
            ...(input.thinkingLevel ? { reasoning: { effort: input.thinkingLevel.toLowerCase(), exclude: true } } : {}),
            ...(input.maxOutputTokens === undefined ? {} : { max_tokens: input.maxOutputTokens }),
            ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        }),
    });
    if (response.status === 403) throw new MonogptForbiddenError(readForbiddenResponse(response));
    if (!response.ok) {
        const contentRejected = CONTENT_REJECTION_STATUSES.has(response.status)
            && isMonogptContentRejectionBody(await readBoundedErrorJson(response));
        throw Object.assign(new Error('MONOGPT_GENERATION_HTTP_ERROR'), {
            status: response.status,
            ...(contentRejected ? { contentRejected: true } : {}),
        });
    }
    const value: unknown = await response.json();
    const envelope = responseSchema.safeParse(value);
    const usage = value && typeof value === 'object' && 'usage' in value ? value.usage : undefined;
    const receipt = receiptSchema.safeParse(usage);
    const counts = usageSchema.safeParse(usage);
    const reasoning = counts.data?.completion_tokens_details?.reasoning_tokens ?? 0;
    // OpenRouter includes reasoning in completion_tokens. Vertex keeps it separate.
    const usageMetadata = counts.success && reasoning <= counts.data.completion_tokens
        ? {
            promptTokenCount: counts.data.prompt_tokens,
            candidatesTokenCount: counts.data.completion_tokens - reasoning,
            totalTokenCount: counts.data.total_tokens,
            thoughtsTokenCount: reasoning,
        } : undefined;
    const servedRequestedModel = envelope.success && (
        envelope.data.model === model || (
            envelope.data.model.startsWith(model) && /^-20\d{6}$/.test(envelope.data.model.slice(model.length))
        )
    );
    const candidates = servedRequestedModel ? envelope.data.choices.map(choice => ({
        finishReason: finishReasons[choice.finish_reason] ?? 'OTHER',
        content: { parts: typeof choice.message.content === 'string' ? [{ text: choice.message.content }] : [] },
    })) : [];
    const costUsd = receipt.success ? Number(receipt.data.cost.toFixed(12)) : null;
    return { candidates, usageMetadata, costUsd };
}
