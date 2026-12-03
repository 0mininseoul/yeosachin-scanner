/**
 * Every Cherry AI call goes through OpenAI's Responses API (design §9: no Vertex for Cherry).
 * Model: https://developers.openai.com/api/docs/models/gpt-6-luna ($0.10 / $0.50 per 1M tokens, text and
 * image input, structured outputs; `reasoning.effort` accepts `none`). gpt-5-nano shuts down on 2026-12-11
 * and OpenAI names gpt-6-luna as its replacement (https://developers.openai.com/api/docs/deprecations).
 */
export const CHERRY_OPENAI_MODEL = 'gpt-6-luna';
const ENDPOINT = 'https://api.openai.com/v1/responses';

export type CherryOpenAiErrorCode = 'missing_key' | 'http' | 'incomplete' | 'refusal' | 'invalid' | 'network' | 'timeout';

/** The request's own time limit ends as `timeout`; anything else on the wire as `network`. */
const wireError = (error: unknown) => new CherryOpenAiError(error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network');

/** Carries only a code and an HTTP status: never the key, the prompt or the provider's answer. */
export class CherryOpenAiError extends Error {
    constructor(readonly code: CherryOpenAiErrorCode, readonly status?: number) {
        super(`CHERRY_OPENAI_${code.toUpperCase()}${status ? `_${status}` : ''}`);
        this.name = 'CherryOpenAiError';
    }
}

export interface CherryOpenAiDeps {
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
}

export interface CherryOpenAiRequest<T> {
    /** JSON schema name; letters, digits, underscores. */
    name: string;
    /** Strict-mode JSON schema: every property required, additionalProperties false. */
    schema: Record<string, unknown>;
    instructions: string;
    text: string;
    /** Base64 JPEG bodies, sent at low detail. */
    images?: readonly string[];
    maxOutputTokens: number;
    timeoutMs: number;
    parse(value: unknown): T;
}

function apiKey(env: Record<string, string | undefined>): string | null {
    return env.CHERRY_OPENAI_API_KEY?.trim() || null;
}

export function hasCherryOpenAiKey(env: Record<string, string | undefined> = process.env): boolean {
    return apiKey(env) !== null;
}

interface ResponsesBody {
    status?: string;
    output?: { type?: string; content?: { type?: string; text?: string }[] }[];
}

export async function cherryOpenAiJson<T>(request: CherryOpenAiRequest<T>, deps: CherryOpenAiDeps = {}): Promise<T> {
    const key = apiKey(deps.env ?? process.env);
    if (!key) throw new CherryOpenAiError('missing_key');
    let response: Response;
    try {
        response = await (deps.fetch ?? fetch)(ENDPOINT, {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: CHERRY_OPENAI_MODEL,
                instructions: request.instructions,
                input: [{ role: 'user', content: [
                    { type: 'input_text', text: request.text },
                    ...(request.images ?? []).map(image => ({ type: 'input_image', image_url: `data:image/jpeg;base64,${image}`, detail: 'low' })),
                ] }],
                text: { format: { type: 'json_schema', name: request.name, schema: request.schema, strict: true } },
                reasoning: { effort: 'none' },
                max_output_tokens: request.maxOutputTokens,
                store: false,
            }),
            signal: AbortSignal.timeout(request.timeoutMs),
        });
    } catch (error) {
        throw wireError(error);
    }
    if (!response.ok) {
        // An unread answer keeps its connection busy.
        await response.body?.cancel().catch(() => undefined);
        throw new CherryOpenAiError('http', response.status);
    }
    let body: ResponsesBody;
    try {
        body = await response.json() as ResponsesBody;
    } catch (error) {
        throw wireError(error);
    }
    if (body.status !== 'completed') throw new CherryOpenAiError('incomplete');
    const parts = (body.output ?? []).filter(item => item.type === 'message').flatMap(item => item.content ?? []);
    if (parts.some(part => part.type === 'refusal')) throw new CherryOpenAiError('refusal');
    const text = parts.filter(part => part.type === 'output_text').map(part => part.text ?? '').join('');
    try {
        return request.parse(JSON.parse(text));
    } catch {
        throw new CherryOpenAiError('invalid');
    }
}
