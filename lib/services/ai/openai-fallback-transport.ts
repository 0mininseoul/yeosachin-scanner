import { vertexDispatchFetch } from './vertex-dispatch-window';
import type { AiMediaResolution, AiStageName, AiThinkingLevel } from './stage-policy';

/**
 * Last provider for the text-heavy analysis stages when MonoGPT and Vertex both fail with an
 * HTTP error. Same Responses API and model as Cherry (`lib/services/cherry/openai.ts`):
 * gpt-6-luna, $0.10 input and $0.50 output per 1M tokens. Feature analysis never comes here;
 * it waits for a later delivery instead.
 */
export const ANALYSIS_OPENAI_FALLBACK_MODEL = 'gpt-6-luna';
const ENDPOINT = 'https://api.openai.com/v1/responses';
const INPUT_USD_PER_TOKEN = 0.10 / 1_000_000;
const OUTPUT_USD_PER_TOKEN = 0.50 / 1_000_000;

export const ANALYSIS_OPENAI_FALLBACK_STAGES: ReadonlySet<AiStageName> = new Set([
    'genderTriage', 'genderResolution', 'privateAccountName', 'highRiskNarrative',
]);

/** The analysis key, or the Cherry key the owner chose for this fallback. */
export function readAnalysisOpenAiKey(env: Record<string, string | undefined> = process.env): string | null {
    return env.ANALYSIS_OPENAI_API_KEY?.trim() || env.CHERRY_OPENAI_API_KEY?.trim() || null;
}

const effortByThinking: Readonly<Record<AiThinkingLevel, string>> = {
    MINIMAL: 'low', LOW: 'low', MEDIUM: 'medium', HIGH: 'high',
};

interface OpenAiFallbackRequest {
    apiKey: string;
    prompt: string;
    images: readonly string[];
    schema?: Record<string, unknown>;
    thinkingLevel?: AiThinkingLevel | null;
    mediaResolution?: AiMediaResolution | null;
    maxOutputTokens?: number;
    signal?: AbortSignal;
    /** What is left of the attempt's single-send budget. */
    timeoutMs: number;
}

interface ResponsesBody {
    status?: string;
    incomplete_details?: { reason?: string } | null;
    output?: { type?: string; content?: { type?: string; text?: string }[] }[];
    usage?: {
        input_tokens?: number;
        output_tokens?: number;
        total_tokens?: number;
        output_tokens_details?: { reasoning_tokens?: number } | null;
    };
}

const count = (value: unknown): number | null => (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
);

/** Returns the Gemini response shape the analysis parser already reads. */
export async function generateWithOpenAiFallback(input: OpenAiFallbackRequest) {
    const timeout = AbortSignal.timeout(input.timeoutMs);
    const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
    const detail = input.mediaResolution === 'LOW' ? 'low' : input.mediaResolution === 'HIGH' ? 'high' : 'auto';
    const response = await vertexDispatchFetch(ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: ANALYSIS_OPENAI_FALLBACK_MODEL,
            input: [{ role: 'user', content: [
                { type: 'input_text', text: input.prompt },
                ...input.images.map(image => ({ type: 'input_image', image_url: `data:image/jpeg;base64,${image}`, detail })),
            ] }],
            // The Gemini schema is not written for strict mode; the stage schema validates the answer.
            text: { format: input.schema
                ? { type: 'json_schema', name: 'analysis', schema: input.schema, strict: false }
                : { type: 'json_object' } },
            ...(input.thinkingLevel ? { reasoning: { effort: effortByThinking[input.thinkingLevel] } } : {}),
            ...(input.maxOutputTokens === undefined ? {} : { max_output_tokens: input.maxOutputTokens }),
            store: false,
        }),
    });
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw Object.assign(new Error('OPENAI_FALLBACK_GENERATION_HTTP_ERROR'), { status: response.status });
    }
    const body = await response.json() as ResponsesBody;
    const parts = (body.output ?? []).filter(item => item.type === 'message').flatMap(item => item.content ?? []);
    const refused = parts.some(part => part.type === 'refusal');
    const text = parts.filter(part => part.type === 'output_text').map(part => part.text ?? '').join('');
    const finishReason = refused ? 'SAFETY'
        : body.status === 'completed' ? 'STOP'
        : body.incomplete_details?.reason === 'max_output_tokens' ? 'MAX_TOKENS'
        : body.incomplete_details?.reason === 'content_filter' ? 'SAFETY'
        : 'OTHER';
    const prompt = count(body.usage?.input_tokens);
    const output = count(body.usage?.output_tokens);
    const total = count(body.usage?.total_tokens);
    const reasoning = count(body.usage?.output_tokens_details?.reasoning_tokens ?? 0);
    // Responses counts reasoning inside output_tokens; Gemini reports thoughts separately.
    const usageMetadata = prompt !== null && output !== null && total !== null && reasoning !== null
        && reasoning <= output && total === prompt + output
        ? { promptTokenCount: prompt, candidatesTokenCount: output - reasoning, thoughtsTokenCount: reasoning, totalTokenCount: total }
        : undefined;
    const costUsd = usageMetadata
        ? Number((prompt! * INPUT_USD_PER_TOKEN + output! * OUTPUT_USD_PER_TOKEN).toFixed(12))
        : null;
    return {
        candidates: [{ finishReason, content: { parts: refused || !text ? [] : [{ text }] } }],
        usageMetadata,
        costUsd,
    };
}
