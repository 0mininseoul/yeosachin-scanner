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

interface MonogptRequest {
    apiKey: string;
    model: string;
    prompt: string;
    images: readonly string[];
    schema?: Record<string, unknown>;
    thinkingLevel?: AiThinkingLevel | null;
    mediaResolution?: AiMediaResolution | null;
    maxOutputTokens?: number;
    temperature?: number;
    signal?: AbortSignal;
}

export function readMonogptKey(model: string): string {
    if (!MONOGPT_MODELS.has(model)) throw new Error('MONOGPT_MODEL_UNSUPPORTED');
    const key = process.env.ANALYSIS_MONOGPT_OPENROUTER_KEY?.trim();
    if (!key?.startsWith('sk-or-v1-')) throw new Error('MONOGPT_OPENROUTER_KEY_UNAVAILABLE');
    return key;
}

export async function generateWithMonogpt(input: MonogptRequest) {
    const model = `google/${input.model}`;
    const timeout = AbortSignal.timeout(AI_GEMINI_SDK_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
    const detail = input.mediaResolution === 'LOW' ? 'low' : input.mediaResolution === 'HIGH' ? 'high' : 'auto';
    const response = await vertexDispatchFetch(OPENROUTER_COMPLETIONS, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: [
                { type: 'text', text: input.prompt },
                ...input.images.map(image => ({
                    type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}`, detail },
                })),
            ] }],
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
    if (!response.ok) throw Object.assign(new Error('MONOGPT_GENERATION_HTTP_ERROR'), { status: response.status });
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
