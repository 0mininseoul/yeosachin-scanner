import { channel } from 'node:diagnostics_channel';
import { withPaidStandardCapacityJob } from '@/lib/services/analysis/paid-standard-capacity';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { DevLiveVertexBudgetReservationPendingError } from '@/lib/services/dev-ui/live-budget-signals';
import { vertexDispatchFetch, withVertexDispatchAuthorization } from '@/lib/services/ai/vertex-dispatch-window';
import {
    acquireResolverGenerationSlots, acquireResolverPermit, AsyncSemaphore, createGeminiGenerationLimiter,
    getGeminiGenerationLimiter, getStageGenerationSemaphore,
    LocalResolverPermitTimeoutError,
} from '@/lib/services/ai/gemini-generation-limiter';
import { remainingResolverAdmissionWait, withStandardResolverAdmission } from '@/lib/services/ai/standard-resolver-admission';
import devRegistry from '@/config/dev-ui-deployment.json';
import { ApiError } from '@google/genai';
import { isAnalysisV2SettledRequestRejection } from '@/lib/services/analysis/v2-ai-fallback-policy';
import { z, type ZodType } from 'zod';
import { issueReplayStatelessCapability } from '@/lib/services/ai/replay-stateless-capability';
import {
    createAnalysisV2AiAttemptStore,
    createAnalysisV2AiOperationKey,
} from '@/lib/services/analysis/v2-ai-attempt-store';

const mocks = vi.hoisted(() => ({
    generateContent: vi.fn(),
    prepareGoogleApplicationCredentials: vi.fn(),
    tokenUsageInsert: vi.fn(),
    requireDevApproval: vi.fn(),
    reserveDevAttempt: vi.fn(),
    rpc: vi.fn(),
    settleDevAttempt: vi.fn(),
    releaseUnusedDevAttempt: vi.fn(),
}));

vi.mock('@google/genai/node', async (importOriginal) => ({
    ...await importOriginal<typeof import('@google/genai')>(),
    GoogleGenAI: class {
        constructor(options: { fetch: typeof fetch }) {
            if (!options.fetch) throw new Error('missing test transport');
        }
        models = { generateContent: mocks.generateContent };
    },
    ThinkingLevel: {
        MINIMAL: 'minimal',
        LOW: 'low',
        MEDIUM: 'medium',
        HIGH: 'high',
    },
}));

vi.mock('@/lib/services/google/credentials', () => ({
    prepareGoogleApplicationCredentials: mocks.prepareGoogleApplicationCredentials,
}));

vi.mock('@/lib/supabase/admin', () => ({
    supabaseAdmin: {
        rpc: mocks.rpc,
        from: vi.fn(() => ({ insert: mocks.tokenUsageInsert })),
    },
}));

vi.mock('@/lib/services/dev-ui/live-budget', () => ({
    DEV_LIVE_BUDGET_UNAVAILABLE: 'DEV_LIVE_BUDGET_UNAVAILABLE',
    DEV_LIVE_BUDGET_EXCEEDED: 'DEV_LIVE_BUDGET_EXCEEDED',
    requireDevLiveProviderApproval: mocks.requireDevApproval,
    reserveDevLiveVertexAttempt: mocks.reserveDevAttempt,
    settleDevLiveVertexAttempt: mocks.settleDevAttempt,
    releaseUnusedDevLiveVertexAttempt: mocks.releaseUnusedDevAttempt,
}));

import {
    analyzeWithGemini,
    GeminiPreDispatchAdmissionError,
    zodToGeminiResponseJsonSchema,
} from '../../lib/services/ai/gemini';
import {
    appearanceAnalysisResponseSchema,
    combinedAnalysisResponseSchema,
    exposureAnalysisResponseSchema,
    genderAnalysisResponseSchema,
    intimacyAnalysisResponseSchema,
    photogenicAnalysisResponseSchema,
} from '../../lib/services/ai/analysis-response-schemas';
import { deepRiskNarrativeResponseSchema } from '../../lib/services/ai/deep-risk-analysis';
import { createPrivateNameBatchResponseSchema } from '../../lib/services/ai/private-name-analysis';
import { AI_STAGE_POLICY_V211_VERSION, AI_STAGE_POLICY_V212_VERSION } from '../../lib/services/ai/stage-policy';
import { generateWithMonogpt } from '../../lib/services/ai/monogpt-transport';
import { ANALYSIS_OPENAI_FALLBACK_STAGES } from '../../lib/services/ai/openai-fallback-transport';
import { InMemoryVertexAiBudgetStore, type VertexAiBudgetGuard } from '../../lib/services/ai/vertex-ai-cost-policy';

const responseSchema = z.object({ value: z.string() }).strict();
const stageRequestId = '11111111-1111-4111-8111-111111111111';

function stageAuditOptions() {
    return {
        requestId: stageRequestId,
        onBeforeAttempt: vi.fn().mockResolvedValue(undefined),
        onAttemptTelemetry: vi.fn().mockResolvedValue(undefined),
    };
}

function responseWithText(
    text: string,
    usageMetadata: Record<string, unknown> | null = {
        promptTokenCount: 10,
        candidatesTokenCount: 4,
        totalTokenCount: 14,
        thoughtsTokenCount: 0,
    }
) {
    return {
        text,
        candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text }] },
        }],
        ...(usageMetadata === null ? {} : { usageMetadata }),
    };
}

function successfulResponse() {
    return responseWithText(JSON.stringify({ value: 'ok' }));
}

function analyze(
    onTelemetry?: ReturnType<typeof vi.fn>,
    onAttemptTelemetry?: ReturnType<typeof vi.fn>
) {
    return analyzeWithGemini('prompt', undefined, {
        schema: responseSchema,
        analysisType: 'cost_guard_test',
        skipTokenLog: true,
        onTelemetry,
        onAttemptTelemetry,
    });
}

describe('analyzeWithGemini generation retry policy', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.settleDevAttempt.mockReset().mockResolvedValue(undefined);
        mocks.releaseUnusedDevAttempt.mockReset().mockImplementation(reservation => mocks.settleDevAttempt(reservation, 0));
        mocks.tokenUsageInsert.mockResolvedValue({ error: null });
        vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
        vi.stubEnv('VERTEX_AI_COST_OPTIMIZED', 'false');
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('sends a scoped MonoGPT request after the durable dispatch check and records the supplied cost', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        const audit = stageAuditOptions();
        const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
            model: 'google/gemini-3.1-flash-lite', provider: 'Google',
            choices: [{ finish_reason: 'stop', message: { content: '{"value":"ok"}' } }],
            usage: { prompt_tokens: 23, completion_tokens: 11, total_tokens: 34,
                completion_tokens_details: { reasoning_tokens: 8 }, cost: 0.005 },
        }));
        vi.stubGlobal('fetch', fetch);
        const authorize = vi.fn().mockResolvedValue(true);

        await expect(withVertexDispatchAuthorization(authorize, () => analyzeWithGemini('prompt', ['aW1hZ2U='], {
            ...audit, schema: responseSchema, stage: 'featureAnalysis',
        }))).resolves.toEqual({ value: 'ok' });

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(audit.onBeforeAttempt.mock.invocationCallOrder[0]!);
        expect(audit.onBeforeAttempt.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[0]!);
        const [url, init] = fetch.mock.calls[0]!;
        expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect(new Headers(init!.headers).get('X-OpenRouter-Metadata')).toBe('enabled');
        expect(JSON.parse(init!.body as string)).toMatchObject({
            provider: { only: ['google-vertex/global'], allow_fallbacks: false, data_collection: 'deny', zdr: true },
            usage: { include: true },
            model: 'google/gemini-3.1-flash-lite', response_format: { type: 'json_schema' },
            messages: [{ content: [{ text: 'prompt' }, { image_url: { url: 'data:image/jpeg;base64,aW1hZ2U=' } }] }],
        });
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'success', estimatedCostUsd: 0.005, usageComplete: true,
            tokenUsage: { promptTokens: 23, completionTokens: 3, totalTokens: 34, thinkingTokens: 8 },
        }), { value: 'ok' });
    });

    it.each([
        ['workspace budget', 'openrouter_workspace_budget', 'OPENROUTER_WORKSPACE_BUDGET'],
        ['key budget', 'openrouter_key_limit', 'OPENROUTER_KEY_LIMIT'],
        ['guardrail budget', 'openrouter_guardrail_budget', 'OPENROUTER_GUARDRAIL_BUDGET'],
    ] as const)('reports a MonoGPT 403 for a %s as the loud 402 it means, never a settled refusal', async (
        _case, limitSource, reason,
    ) => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.stubEnv('ANALYSIS_OPENAI_API_KEY', '');
        vi.stubEnv('CHERRY_OPENAI_API_KEY', '');
        mocks.generateContent.mockRejectedValueOnce(new ApiError({ message: 'busy', status: 429 }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        const fetch = vi.fn().mockResolvedValue(Response.json({
            error: { code: 403, message: 'private-fixture-message', metadata: { limit_source: limitSource } },
        }, { status: 403 }));
        vi.stubGlobal('fetch', fetch);

        const error = await analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'highRiskNarrative', maxAttempts: 3,
        }).catch((caught: unknown) => caught);

        expect(error).toMatchObject({ httpStatus: 402, contentRejected: false });
        expect(isAnalysisV2SettledRequestRejection(error)).toBe(false);
        expect(fetch).toHaveBeenCalledOnce();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'rejected', finishReason: null, usageMetadataStatus: 'missing',
        }));
        const diagnostic = warn.mock.calls.map(([entry]) => String(entry))
            .find(entry => entry.includes('gemini.generation_request_rejected'));
        expect(JSON.parse(diagnostic ?? '{}')).toMatchObject({ http_status: 402, provider_reason: reason });
        expect(warn.mock.calls.flat().map(String).join(' ')).not.toMatch(/private-fixture|sk-or-v1-test-placeholder/);
    });

    it.each([
        ['content policy', { error_type: 'content_policy_violation' }, undefined, 'OPENROUTER_CONTENT_POLICY_VIOLATION'],
        ['provider refusal', { error_type: 'refusal' }, undefined, 'OPENROUTER_REFUSAL'],
        ['permission', { error_type: 'permission_denied' }, undefined, 'OPENROUTER_PERMISSION_DENIED'],
        ['blocking guardrail', { error_type: 'permission_denied' }, [
            { type: 'guardrail', name: 'private-fixture-guardrail', guardrail_id: 'private-fixture-id',
                summary: 'private-fixture-summary', data: { action: 'blocked', patterns: ['private-fixture-pattern'] } },
        ], 'OPENROUTER_GUARDRAIL_BLOCKED'],
        ['unrecognized reason', { error_type: 'private-fixture-reason', limit_source: 'private-fixture-source' }, [
            { type: 'guardrail', data: { action: 'flagged' } },
        ], null],
    ] as const)('logs only the safe MonoGPT 403 classification for %s', async (_case, metadata, pipeline, reason) => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        // The Vertex fallback also fails, so the attempt ends with the MonoGPT rejection.
        mocks.generateContent.mockRejectedValueOnce(new ApiError({ message: 'busy', status: 429 }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        const fetch = vi.fn().mockResolvedValue(Response.json({
            error: { code: 403, message: 'private-fixture-message', metadata: {
                ...metadata, raw: { body: 'private-fixture-detail' }, flagged_input: 'private-fixture-input',
            } },
            openrouter_metadata: { pipeline },
        }, { status: 403 }));
        vi.stubGlobal('fetch', fetch);

        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'featureAnalysis', maxAttempts: 3,
        })).rejects.toMatchObject({
            httpStatus: 403, message: 'AI_GENERATION_REQUEST_ERROR: Gemini rejected the generation request.',
        });

        expect(fetch).toHaveBeenCalledOnce();
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'rejected', finishReason: 'REQUEST_HTTP_403', usageMetadataStatus: 'missing',
        }));
        const diagnostic = warn.mock.calls.map(([entry]) => String(entry))
            .find(entry => entry.includes('gemini.generation_request_rejected'));
        expect(JSON.parse(diagnostic ?? '{}')).toMatchObject({ http_status: 403, provider_reason: reason });
        expect(warn.mock.calls.flat().map(String).join(' ')).not.toMatch(/private-fixture|sk-or-v1-test-placeholder/);
    });

    it.each([
        ['invalid JSON', () => new Response('private-fixture-invalid', { status: 403,
            headers: { 'Content-Type': 'application/json' } })],
        ['oversized body', () => Response.json({ error: { code: 403, message: 'private-fixture'.repeat(2048),
            metadata: { error_type: 'refusal' } } }, { status: 403 })],
        ['stalled body', () => new Response(new ReadableStream<Uint8Array>(), { status: 403,
            headers: { 'Content-Type': 'application/json' } })],
    ] as const)('preserves the MonoGPT rejection when there is an %s', async (_case, createResponse) => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        mocks.generateContent.mockRejectedValueOnce(new ApiError({ message: 'busy', status: 429 }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const fetch = vi.fn().mockResolvedValue(createResponse());
        vi.stubGlobal('fetch', fetch);

        await expect(analyzeWithGemini('prompt', undefined, {
            ...stageAuditOptions(), schema: responseSchema, stage: 'featureAnalysis',
        })).rejects.toMatchObject({ httpStatus: 403 });
        expect(fetch).toHaveBeenCalledOnce();
        const diagnostic = warn.mock.calls.map(([entry]) => String(entry))
            .find(entry => entry.includes('gemini.generation_request_rejected'));
        expect(JSON.parse(diagnostic ?? '{}')).toMatchObject({ http_status: 403, provider_reason: null });
        expect(diagnostic).not.toContain('private-fixture');
    });

    it('answers a MonoGPT 403 from Vertex on the same audited attempt', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        const reservation = { reservationKey: 'fixture' };
        const budgetGuard = { reserve: vi.fn().mockResolvedValue(reservation), settle: vi.fn().mockResolvedValue(undefined),
            cancel: vi.fn().mockResolvedValue(undefined), snapshot: vi.fn() };
        const fetch = vi.fn().mockResolvedValue(Response.json({ error: { code: 403 } }, { status: 403 }));
        vi.stubGlobal('fetch', fetch);
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());
        const authorize = vi.fn().mockResolvedValue(true);

        await expect(withVertexDispatchAuthorization(authorize, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'featureAnalysis', budgetGuard,
        }))).resolves.toEqual({ value: 'ok' });

        expect(authorize).toHaveBeenCalledOnce();
        expect(audit.onBeforeAttempt).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledOnce();
        expect(mocks.generateContent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            config: expect.objectContaining({ httpOptions: expect.objectContaining({ retryOptions: { attempts: 1 } }) }),
        }));
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ disposition: 'success' }), { value: 'ok' });
        expect(budgetGuard.settle).toHaveBeenCalledExactlyOnceWith(reservation,
            { actualCostUsd: expect.any(Number) });
        expect(warn.mock.calls.map(([entry]) => String(entry)).find(entry => entry.includes('provider_fallback')))
            .toContain('"to":"vertex"');
    });

    it.each([
        ['genderTriage', true],
        ['highRiskNarrative', true],
        ['featureAnalysis', false],
    ] as const)('uses OpenAI after MonoGPT and Vertex fail only for text stages: %s', async (stage, openAi) => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.stubEnv('CHERRY_OPENAI_API_KEY', 'sk-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        const reservation = { reservationKey: 'fixture' };
        const budgetGuard = { reserve: vi.fn().mockResolvedValue(reservation), settle: vi.fn().mockResolvedValue(undefined),
            cancel: vi.fn().mockResolvedValue(undefined), snapshot: vi.fn() };
        const fetch = vi.fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(Response.json({ error: { code: 429 } }, { status: 429 }))
            .mockResolvedValueOnce(Response.json({
                status: 'completed',
                output: [{ type: 'message', content: [{ type: 'output_text', text: '{"value":"ok"}' }] }],
                usage: { input_tokens: 1_000, output_tokens: 200, total_tokens: 1_200,
                    output_tokens_details: { reasoning_tokens: 150 } },
            }));
        vi.stubGlobal('fetch', fetch);
        mocks.generateContent.mockRejectedValueOnce(new ApiError({ message: 'busy', status: 429 }));
        const operation = withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', ['aW1hZ2U='], {
            ...audit, schema: responseSchema, stage, aiStagePolicyVersion: 'ai-stage-policy-v2.11', budgetGuard, maxAttempts: 1,
        }));

        if (!openAi) {
            // The MonoGPT rate limit stays the outcome, so the usual retry rules apply.
            await expect(operation).rejects.toMatchObject({ name: 'RetryableGeminiRateLimitError' });
            expect(fetch).toHaveBeenCalledOnce();
            return;
        }
        await expect(operation).resolves.toEqual({ value: 'ok' });
        expect(fetch).toHaveBeenCalledTimes(2);
        const [url, init] = fetch.mock.calls[1]!;
        expect(url).toBe('https://api.openai.com/v1/responses');
        expect(JSON.parse(init!.body as string)).toMatchObject({
            model: 'gpt-6-luna', store: false,
            text: { format: { type: 'json_schema', strict: false } },
            input: [{ content: [{ type: 'input_text', text: 'prompt' }, { type: 'input_image' }] }],
        });
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'success', finishReason: 'STOP',
            tokenUsage: { promptTokens: 1_000, completionTokens: 50, totalTokens: 1_200, thinkingTokens: 150 },
        }), { value: 'ok' });
        expect(budgetGuard.settle).toHaveBeenCalledExactlyOnceWith(reservation, { actualCostUsd: 0.0002 });
    });

    it.each([408, 500, 503])('keeps a MonoGPT %s on MonoGPT as an ambiguous outcome', async status => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.stubEnv('CHERRY_OPENAI_API_KEY', 'sk-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        const fetch = vi.fn().mockResolvedValue(Response.json({ error: { code: status } }, { status }));
        vi.stubGlobal('fetch', fetch);

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'genderTriage', maxAttempts: 4,
        }))).rejects.toThrow(/^AI_AMBIGUOUS_GENERATION_ERROR:/);

        expect(fetch).toHaveBeenCalledOnce();
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ disposition: 'ambiguous' }));
    });

    it.each([
        ['a Vertex timeout after its send', 'featureAnalysis', async () => {
            await vertexDispatchFetch('https://vertex.fixture.invalid/generate', { method: 'POST' });
            throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
        }, /^AI_AMBIGUOUS_GENERATION_ERROR:/, 'ambiguous', 2],
        ['a Vertex failure before the network', 'featureAnalysis', async () => {
            throw new Error('Could not load the default credentials');
        }, /^AI_RATE_LIMIT_ERROR:/, 'rate_limited', 1],
        ['an OpenAI 502 after a Vertex 429', 'genderTriage', async () => {
            throw new ApiError({ message: 'busy', status: 429 });
        }, /^AI_AMBIGUOUS_GENERATION_ERROR:/, 'ambiguous', 2],
    ] as const)('ends a MonoGPT 429 chain with its most conservative outcome: %s', async (
        _case, stage, vertex, message, disposition, sends,
    ) => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.stubEnv('CHERRY_OPENAI_API_KEY', 'sk-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        const fetch = vi.fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(Response.json({ error: { code: 429 } }, { status: 429 }))
            .mockResolvedValue(new Response(null, { status: 502 }));
        vi.stubGlobal('fetch', fetch);
        mocks.generateContent.mockImplementationOnce(vertex);

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage, maxAttempts: 1,
        }))).rejects.toThrow(message);

        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(sends);
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ disposition }));
    });

    it('gives each fallback only the rest of the first send budget on a call without an abort signal', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.stubEnv('CHERRY_OPENAI_API_KEY', 'sk-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        let now = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const timeouts = vi.spyOn(AbortSignal, 'timeout');
        const budgetGuard = { reserve: vi.fn().mockResolvedValue({ reservationKey: 'fixture' }),
            settle: vi.fn().mockResolvedValue(undefined), cancel: vi.fn().mockResolvedValue(undefined), snapshot: vi.fn() };
        const fetch = vi.fn<typeof globalThis.fetch>()
            .mockImplementationOnce(async () => {
                now += 60_000;
                return Response.json({ error: { code: 429 } }, { status: 429 });
            })
            .mockResolvedValueOnce(Response.json({
                status: 'completed',
                output: [{ type: 'message', content: [{ type: 'output_text', text: '{"value":"ok"}' }] }],
                usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
            }));
        vi.stubGlobal('fetch', fetch);
        mocks.generateContent.mockImplementationOnce(async () => {
            now += 40_000;
            throw new ApiError({ message: 'busy', status: 429 });
        });

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...stageAuditOptions(), schema: responseSchema, stage: 'highRiskNarrative',
            aiStagePolicyVersion: 'ai-stage-policy-v2.11', budgetGuard, maxAttempts: 1,
        }))).resolves.toEqual({ value: 'ok' });

        expect(mocks.generateContent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            config: expect.objectContaining({ httpOptions: expect.objectContaining({ timeout: 150_000 }) }),
        }));
        expect(timeouts).toHaveBeenCalledWith(210_000);
        expect(timeouts).toHaveBeenLastCalledWith(110_000);
    });

    it('skips the fallback when less than its minimum budget is left', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        let now = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const audit = stageAuditOptions();
        vi.stubGlobal('fetch', vi.fn().mockImplementationOnce(async () => {
            now += 185_000;
            return Response.json({ error: { code: 429 } }, { status: 429 });
        }));

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'featureAnalysis', maxAttempts: 1,
        }))).rejects.toThrow(/^AI_RATE_LIMIT_ERROR:/);

        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ disposition: 'rate_limited' }));
    });

    it('ends a MonoGPT 402 key limit as the billing-limit code when no fallback answers', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code: 402 } }, { status: 402 })));
        mocks.generateContent.mockRejectedValueOnce(Object.assign(new Error('fixture refusal'), { status: 400 }));

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'featureAnalysis', maxAttempts: 3,
        }))).rejects.toMatchObject({
            name: 'GeminiGenerationRequestRejectedError',
            httpStatus: 402,
            message: expect.stringMatching(/^AI_PROVIDER_BILLING_LIMIT_ERROR:/),
        });

        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ disposition: 'rejected' }));
    });

    it('keeps the MonoGPT 403 when the Vertex fallback may have generated', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code: 403 } }, { status: 403 })));
        mocks.generateContent.mockImplementationOnce(async () => {
            await vertexDispatchFetch('https://vertex.fixture.invalid/generate', { method: 'POST' });
            throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
        });

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'featureAnalysis', maxAttempts: 3,
        }))).rejects.toMatchObject({ name: 'GeminiGenerationRequestRejectedError', httpStatus: 403 });

        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'rejected', finishReason: 'REQUEST_HTTP_403',
        }));
    });

    it.each([
        ['an OpenRouter content error type', 400, { error_type: 'content_policy_violation' }, true],
        ['a Google block reason', 400, { raw: '{"promptFeedback":{"blockReason":"PROHIBITED_CONTENT"}}' }, true],
        ['an escaped Google block reason', 422, { raw: { body: '{\\"finishReason\\":\\"SAFETY\\"}' } }, true],
        ['a malformed request', 400, { raw: 'Invalid value at safety_settings[0].category' }, false],
        ['a missing model', 404, { error_type: 'content_policy_violation' }, false],
        ['bad credentials', 401, { error_type: 'refusal' }, false],
        // A spent key limit is an operator problem, even when the body names a content reason.
        ['an exhausted key limit', 402, { error_type: 'content_policy_violation' }, false],
    ] as const)('audits a MonoGPT 4xx with %s as a content rejection only when it is one', async (
        _case, status, metadata, content,
    ) => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        // The Vertex fallback also refuses, so the attempt ends with the MonoGPT rejection.
        mocks.generateContent.mockRejectedValueOnce(new ApiError({ message: 'denied', status: 403 }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
            error: { code: status, message: 'private-fixture-message', metadata },
        }, { status })));

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'privateAccountName', maxAttempts: 3,
        }))).rejects.toMatchObject({
            name: 'GeminiGenerationRequestRejectedError', httpStatus: status, contentRejected: content,
        });

        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'rejected', usageMetadataStatus: 'missing',
            finishReason: content ? 'REQUEST_HTTP_4XX_CONTENT' : null,
        }));
        const diagnostic = warn.mock.calls.map(([entry]) => String(entry))
            .find(entry => entry.includes('gemini.generation_request_rejected'));
        expect(JSON.parse(diagnostic ?? '{}')).toMatchObject({ http_status: status });
        expect(JSON.parse(diagnostic ?? '{}').content_rejected).toBe(content ? true : undefined);
        expect(warn.mock.calls.flat().map(String).join(' ')).not.toMatch(/private-fixture/);
    });

    it.each([
        ['a safety block', { candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0, totalTokenCount: 10 } }],
        ['no candidate', { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
            usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 } }],
    ] as const)('keeps the MonoGPT 403 when the Vertex fallback answers with %s', async (_case, vertexResponse) => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code: 403 } }, { status: 403 })));
        mocks.generateContent.mockResolvedValueOnce(vertexResponse);

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'featureAnalysis', maxAttempts: 3,
        }))).rejects.toMatchObject({ name: 'GeminiGenerationRequestRejectedError', httpStatus: 403 });

        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'rejected', finishReason: 'REQUEST_HTTP_403', usageMetadataStatus: 'missing',
        }));
    });

    it.each([
        ['genderResolution', 'gemini-3-flash-preview', 1_024],
        ['partnerSafety', 'gemini-3.1-flash-lite', 1_536],
    ] as const)('sends the %s output limit and records it on the same attempt', async (stage, model, limit) => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        const audit = stageAuditOptions();
        const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
            model: `google/${model}`, provider: 'Google',
            choices: [{ finish_reason: 'stop', message: { content: '{"value":"ok"}' } }],
            usage: { prompt_tokens: 100, completion_tokens: 900, total_tokens: 1_000,
                completion_tokens_details: { reasoning_tokens: 875 }, cost: 0.005 },
        }));
        vi.stubGlobal('fetch', fetch);

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage, aiStagePolicyVersion: 'ai-stage-policy-v2.11', maxOutputTokens: limit,
        }))).resolves.toEqual({ value: 'ok' });

        expect(fetch).toHaveBeenCalledOnce();
        expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toMatchObject({ max_tokens: limit });
        expect(audit.onBeforeAttempt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxOutputTokens: limit }));
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            maxOutputTokens: limit, disposition: 'success', finishReason: 'STOP',
        }), { value: 'ok' });
    });

    it('settles a MonoGPT cost receipt while keeping incomplete usage out of durable attempt cost telemetry', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        const audit = stageAuditOptions();
        const reservation = { reservationKey: 'fixture' };
        const budgetGuard = {
            reserve: vi.fn().mockResolvedValue(reservation),
            settle: vi.fn().mockResolvedValue(undefined),
            cancel: vi.fn().mockResolvedValue(undefined),
            snapshot: vi.fn(),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
            model: 'google/gemini-3.1-flash-lite', provider: 'Google',
            choices: [{ finish_reason: 'stop', message: { content: '{"value":"ok"}' } }],
            usage: { cost: 0.004000000000002 },
        })));

        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'featureAnalysis', budgetGuard,
        })).resolves.toEqual({ value: 'ok' });
        expect(budgetGuard.settle).toHaveBeenCalledExactlyOnceWith(reservation, { actualCostUsd: 0.004 });
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            usageComplete: false, estimatedCostUsd: null,
        }), { value: 'ok' });
    });

    it('fails before budget or attempt admission if a selected MonoGPT key is missing', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', undefined);
        const audit = stageAuditOptions();
        const budgetGuard = { reserve: vi.fn(), settle: vi.fn(), cancel: vi.fn(), snapshot: vi.fn() };

        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, schema: responseSchema, stage: 'featureAnalysis', budgetGuard,
        })).rejects.toThrow('MONOGPT_OPENROUTER_KEY_UNAVAILABLE');
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(budgetGuard.reserve).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });

    it('does not change the Cherry provider when MonoGPT is enabled for the scanner', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, analysisType: 'cherry_account_summary', skipTokenLog: true,
        })).resolves.toEqual({ value: 'ok' });
        expect(mocks.generateContent).toHaveBeenCalledOnce();
    });

    it('refuses a staged Dev attempt before acquiring audit or provider leases when the budget is exhausted', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const grant = { id: 'synthetic-approval' };
        const audit = stageAuditOptions();
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockRejectedValueOnce(new Error('DEV_LIVE_BUDGET_EXCEEDED'));

        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        })).rejects.toThrow('DEV_LIVE_BUDGET_EXCEEDED');
        expect(mocks.reserveDevAttempt).toHaveBeenCalledExactlyOnceWith(grant, expect.objectContaining({
            model: 'gemini-3.1-flash-lite',
            config: expect.objectContaining({ maxOutputTokens: 128 }),
        }), 'global', undefined);
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(mocks.settleDevAttempt).not.toHaveBeenCalled();

        const reservation = { grantId: grant.id, reservationId: 'another-reservation' };
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());
        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        })).resolves.toEqual({ value: 'ok' });
        expect(audit.onBeforeAttempt).toHaveBeenCalledOnce();
        expect(mocks.generateContent).toHaveBeenCalledOnce();
    });

    const rollback = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
    const canceled = { data: null, error: { code: '57014', message: 'canceling statement due to user request' } };
    const deadlock = { data: null, error: { code: '40P01', message: 'deadlock detected' } };
    const committed = { data: true, error: null };
    it.each([
        { scenario: 'confirmed rollback then success', replies: [rollback, committed], successful: true },
        { scenario: 'two confirmed rollbacks', replies: [rollback, rollback], successful: false },
        { scenario: 'unknown commit after connection loss', replies: [new Error('connection lost')], successful: false },
        { scenario: 'operator cancellation', replies: [canceled], successful: false },
        { scenario: 'deadlock', replies: [deadlock], successful: false },
    ])('replays only the budget transaction: $scenario', async ({ replies, successful }) => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', `https://${devRegistry.deployments[0].supabaseProjectRef}.supabase.co`);
        const budget = await vi.importActual<typeof import('@/lib/services/dev-ui/live-budget')>(
            '@/lib/services/dev-ui/live-budget',
        );
        mocks.requireDevApproval.mockReturnValue({
            id: 'synthetic-approval', approvedAt: '2026-01-01T00:00:00Z', expiresAt: null,
            apifyMaxCents: 600, aiMaxCents: 1800,
        });
        mocks.reserveDevAttempt.mockImplementationOnce(budget.reserveDevLiveVertexAttempt);
        mocks.rpc.mockReset();
        for (const reply of replies) {
            if (reply instanceof Error) mocks.rpc.mockRejectedValueOnce(reply);
            else mocks.rpc.mockResolvedValueOnce(reply);
        }
        const audit = stageAuditOptions();
        if (successful) mocks.generateContent.mockResolvedValueOnce(successfulResponse());
        const response = analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        });
        if (successful) await expect(response).resolves.toEqual({ value: 'ok' });
        else await expect(response).rejects.toThrow('DEV_LIVE_BUDGET_UNAVAILABLE');
        expect(mocks.rpc).toHaveBeenCalledTimes(replies.length);
        expect(mocks.rpc.mock.calls[0]).toEqual(['dev_live_budget_reserve_v1', expect.objectContaining({
            p_reservation_id: expect.any(String), p_provider: 'vertex',
        })]);
        if (replies.length === 2) expect(mocks.rpc.mock.calls[1]).toEqual(mocks.rpc.mock.calls[0]);
        expect(audit.onBeforeAttempt).toHaveBeenCalledTimes(successful ? 1 : 0);
        expect(mocks.generateContent).toHaveBeenCalledTimes(successful ? 1 : 0);
        expect(mocks.settleDevAttempt).toHaveBeenCalledTimes(successful ? 1 : 0);
    });

    async function useStagedDevBudget(workload: 'paid' | 'preflight' = 'paid') {
        vi.stubEnv('DEV_LIVE_WORKLOAD', workload);
        vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', `https://${devRegistry.deployments[0].supabaseProjectRef}.supabase.co`);
        mocks.requireDevApproval.mockReturnValue({
            id: 'synthetic', approvedAt: '2026-01-01T00:00:00Z', expiresAt: null,
            apifyMaxCents: 600, aiMaxCents: 1800,
        });
        return vi.importActual<typeof import('@/lib/services/dev-ui/live-budget')>('@/lib/services/dev-ui/live-budget');
    }

    it.each(['staged', 'preflight'] as const)('resumes a rolled-back %s Dev reservation under the same ID on redelivery', async caller => {
        const budget = await useStagedDevBudget(caller === 'preflight' ? 'preflight' : 'paid');
        mocks.reserveDevAttempt.mockImplementationOnce(budget.reserveDevLiveVertexAttempt)
            .mockImplementationOnce(budget.reserveDevLiveVertexAttempt)
            .mockImplementationOnce(budget.reserveDevLiveVertexAttempt);
        mocks.settleDevAttempt.mockImplementationOnce(budget.settleDevLiveVertexAttempt);
        mocks.rpc.mockReset().mockResolvedValueOnce(rollback);
        let accepted = false;
        mocks.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
            if (name === 'dev_live_budget_settle_vertex_v1') return committed;
            if (accepted) return { data: null, error: { code: 'P0001', message: 'DEV_LIVE_BUDGET_UNAVAILABLE' } };
            accepted = true;
            return { data: args.p_reservation_id, error: null };
        });
        const audit = stageAuditOptions();
        const invoke = () => analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
            ...(caller === 'staged'
                ? { ...audit, stage: 'genderTriage' as const, budgetOperationKey: createAnalysisV2AiOperationKey('genderTriage', 'synthetic-stage') }
                : { requestId: stageRequestId, devLiveBudgetOperationKey: 'preflight:blite' as const, analysisType: 'precheckout_blite', maxAttempts: 1 }),
        });
        await expect(invoke()).rejects.toBeInstanceOf(DevLiveVertexBudgetReservationPendingError);
        expect(mocks.rpc).toHaveBeenCalledTimes(1);
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
        expect(mocks.releaseUnusedDevAttempt).not.toHaveBeenCalled();
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());
        await expect(invoke()).resolves.toEqual({ value: 'ok' });
        await expect(invoke()).rejects.toThrow('DEV_LIVE_BUDGET_UNAVAILABLE');
        const [first, second, settlement, duplicate] = mocks.rpc.mock.calls;
        expect(first).toEqual(['dev_live_budget_reserve_vertex_attempt_v1', expect.objectContaining({ p_reservation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })]);
        expect(second).toEqual(first);
        expect(duplicate).toEqual(first);
        expect(settlement).toEqual(['dev_live_budget_settle_vertex_v1', expect.objectContaining({ p_reservation_id: first[1].p_reservation_id })]);
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(mocks.settleDevAttempt).toHaveBeenCalledOnce();
        expect(audit.onBeforeAttempt).toHaveBeenCalledTimes(caller === 'staged' ? 1 : 0);
    });

    it.each([
        ['unconfirmed RPC response', new Error('canceling statement due to statement timeout')],
        ['operator cancellation', canceled],
        ['deadlock', deadlock],
        ['timeout text from another SQLSTATE', { data: null, error: { code: 'P0001', message: rollback.error.message } }],
        ['unrelated RPC returning the pending text', { data: null, error: { code: 'P0001', message: 'DEV_LIVE_VERTEX_BUDGET_RESERVATION_PENDING' } }],
    ] as const)('never authorizes redelivery for %s', async (_label, response) => {
        const budget = await useStagedDevBudget();
        mocks.reserveDevAttempt.mockImplementationOnce(budget.reserveDevLiveVertexAttempt);
        mocks.rpc.mockReset();
        if (response instanceof Error) mocks.rpc.mockRejectedValueOnce(response);
        else mocks.rpc.mockResolvedValueOnce(response);
        await expect(analyzeWithGemini('prompt', undefined, {
            ...stageAuditOptions(), stage: 'genderTriage', schema: responseSchema,
            budgetOperationKey: createAnalysisV2AiOperationKey('genderTriage', 'synthetic-stage'),
        })).rejects.toThrow('DEV_LIVE_BUDGET_UNAVAILABLE');
        expect(mocks.rpc).toHaveBeenCalledTimes(1);
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(mocks.settleDevAttempt).not.toHaveBeenCalled();
    });

    it.each(['unused', '429', 'post-send transport error'] as const)('preserves the distinct Dev reservation disposition for %s', async disposition => {
        const budget = await useStagedDevBudget();
        mocks.reserveDevAttempt.mockImplementationOnce(budget.reserveDevLiveVertexAttempt);
        mocks.releaseUnusedDevAttempt.mockImplementationOnce(budget.releaseUnusedDevLiveVertexAttempt);
        mocks.settleDevAttempt.mockImplementationOnce(budget.settleDevLiveVertexAttempt);
        mocks.rpc.mockReset().mockImplementationOnce(async (_name, args) => ({ data: args.p_reservation_id, error: null }));
        if (disposition === 'post-send transport error') mocks.rpc.mockRejectedValueOnce(new Error('connection lost'));
        else mocks.rpc.mockResolvedValueOnce(committed);
        const audit = stageAuditOptions();
        if (disposition === 'unused') audit.onBeforeAttempt.mockRejectedValueOnce(new Error('ANALYSIS_V2_AI_CAPACITY_PENDING'));
        else if (disposition === '429') mocks.generateContent.mockRejectedValueOnce(new ApiError({ message: 'quota', status: 429 }));
        else mocks.generateContent.mockResolvedValueOnce(successfulResponse());
        const expectedError = {
            unused: 'ANALYSIS_V2_AI_CAPACITY_PENDING',
            '429': 'AI_RATE_LIMIT_ERROR',
            'post-send transport error': 'DEV_LIVE_BUDGET_UNAVAILABLE',
        }[disposition];
        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema, maxAttempts: 1,
            budgetOperationKey: createAnalysisV2AiOperationKey('genderTriage', 'synthetic-stage'),
        })).rejects.toThrow(expectedError);
        const [reserve, close] = mocks.rpc.mock.calls;
        expect(mocks.rpc).toHaveBeenCalledTimes(2);
        expect(close[1].p_reservation_id).toBe(reserve[1].p_reservation_id);
        expect(close[0]).toBe(disposition === 'unused' ? 'dev_live_budget_release_unused_vertex_v1' : 'dev_live_budget_settle_vertex_v1');
        expect(mocks.generateContent).toHaveBeenCalledTimes(disposition === 'unused' ? 0 : 1);
    });

    it.each([
        { outcome: 'success', rejectedByVertex: false, retryReply: committed },
        { outcome: '429', rejectedByVertex: true, retryReply: committed },
        { outcome: 'a second settlement timeout', rejectedByVertex: false, retryReply: rollback },
    ])('retries only the rolled-back Dev settlement for $outcome', async ({ rejectedByVertex, retryReply }) => {
        const budget = await useStagedDevBudget();
        mocks.reserveDevAttempt.mockImplementationOnce(budget.reserveDevLiveVertexAttempt);
        mocks.settleDevAttempt.mockImplementationOnce(budget.settleDevLiveVertexAttempt);
        mocks.rpc.mockReset()
            .mockImplementationOnce(async (_name, args) => ({ data: args.p_reservation_id, error: null }))
            .mockResolvedValueOnce(rollback)
            .mockResolvedValueOnce(retryReply);
        const audit = stageAuditOptions();
        const fetch = vi.fn(async () => new Response());
        vi.stubGlobal('fetch', fetch);
        mocks.generateContent.mockImplementationOnce(async () => {
            await vertexDispatchFetch('https://vertex.invalid');
            if (rejectedByVertex) throw new ApiError({ message: 'quota', status: 429 });
            return successfulResponse();
        });

        const result = withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            budgetOperationKey: createAnalysisV2AiOperationKey('genderTriage', 'synthetic-stage'),
            maxAttempts: rejectedByVertex ? 1 : undefined,
        }));
        if (rejectedByVertex) await expect(result).rejects.toThrow('AI_RATE_LIMIT_ERROR');
        else if (retryReply.error) await expect(result).rejects.toThrow('DEV_LIVE_BUDGET_UNAVAILABLE');
        else await expect(result).resolves.toEqual({ value: 'ok' });

        const [reserve, firstSettlement, secondSettlement] = mocks.rpc.mock.calls;
        expect(mocks.rpc).toHaveBeenCalledTimes(3);
        expect(firstSettlement).toEqual(['dev_live_budget_settle_vertex_v1', {
            p_grant_id: reserve[1].p_grant_id,
            p_reservation_id: reserve[1].p_reservation_id,
            p_actual_micros: rejectedByVertex ? 0 : expect.any(Number),
        }]);
        if (!rejectedByVertex) expect(firstSettlement[1].p_actual_micros).toBeGreaterThan(0);
        expect(secondSettlement).toEqual(firstSettlement);
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledOnce();
        expect(mocks.releaseUnusedDevAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledTimes(retryReply.error ? 0 : 1);
    });

    it.each(['audit', 'SDK authentication'])('rejects a worker suspended during %s and returns its unused reservation once', async suspension => {
        vi.useFakeTimers();
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const reservation = { grantId: 'synthetic', reservationId: 'synthetic-reservation' };
        mocks.requireDevApproval.mockReturnValue({ id: 'synthetic' });
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);
        const audit = stageAuditOptions();
        // Move wall time without running timers or aborting the signal.
        const stall = () => vi.setSystemTime(Date.now() + 300_000);
        if (suspension === 'audit') audit.onBeforeAttempt.mockImplementationOnce(async () => { stall(); });
        else mocks.generateContent.mockImplementationOnce(async () => {
            stall();
            return vertexDispatchFetch('https://vertex.invalid');
        });
        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema, abortSignal: new AbortController().signal,
            model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        })).rejects.toThrow('ANALYSIS_V2_AI_PREDISPATCH_REJECTED');
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'rejected', attempt: 1,
        }));
        expect(mocks.generateContent).toHaveBeenCalledTimes(suspension === 'audit' ? 0 : 1);
        expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation, 0);
    });

    it('checks for a failure recorded during SDK authentication before reserving an attempt', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const audit = stageAuditOptions();
        const fetch = vi.fn();
        let failureRecorded = false;
        const authorize = vi.fn(async () => !failureRecorded);
        vi.stubGlobal('fetch', fetch);
        mocks.requireDevApproval.mockReturnValue({ id: 'synthetic' });
        mocks.generateContent.mockImplementationOnce(async () => {
            failureRecorded = true;
            return vertexDispatchFetch('https://vertex.invalid');
        });

        await expect(withVertexDispatchAuthorization(authorize, () => analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        }))).rejects.toThrow('ANALYSIS_V2_DAG_STATE_FENCE_MISMATCH');
        expect(authorize).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
        expect(mocks.reserveDevAttempt).not.toHaveBeenCalled();
    });

    it('defers a transient dispatch check failure without reserving or recording a rejection', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const audit = stageAuditOptions();
        const fetch = vi.fn(async () => new Response());
        const authorize = vi.fn().mockRejectedValueOnce(new Error('synthetic 57014')).mockResolvedValueOnce(true);
        const reservation = { grantId: 'synthetic', reservationId: 'synthetic-reservation' };
        vi.stubGlobal('fetch', fetch);
        mocks.requireDevApproval.mockReturnValue({ id: 'synthetic' });
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);
        const generateWithFetch = async () => {
            await vertexDispatchFetch('https://vertex.invalid');
            return successfulResponse();
        };
        mocks.generateContent.mockImplementationOnce(generateWithFetch).mockImplementationOnce(generateWithFetch);
        const run = () => withVertexDispatchAuthorization(authorize, () => analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        }));

        await expect(run()).rejects.toThrow('ANALYSIS_V2_AI_ATTEMPT_NOT_READY');
        expect(fetch).not.toHaveBeenCalled();
        expect(mocks.reserveDevAttempt).not.toHaveBeenCalled();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
        await expect(run()).resolves.toEqual({ value: 'ok' });
        expect(fetch).toHaveBeenCalledOnce();
        expect(mocks.reserveDevAttempt).toHaveBeenCalledOnce();
        expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation, expect.any(Number));
        expect(audit.onBeforeAttempt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempt: 1 }));
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ attempt: 1, disposition: 'success' }), { value: 'ok' },
        );
    });

    it.each(['cancellation', 'auth failure'])('defers SDK %s before preparing an attempt', async failure => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const audit = stageAuditOptions();
        const fetch = vi.fn();
        const authorize = vi.fn(async () => true);
        vi.stubGlobal('fetch', fetch);
        mocks.requireDevApproval.mockReturnValue({ id: 'synthetic' });
        mocks.generateContent.mockImplementationOnce(async () => {
            if (failure === 'auth failure') throw new Error('synthetic SDK auth failure');
            return vertexDispatchFetch('https://vertex.invalid', { signal: AbortSignal.abort() });
        });

        await expect(withVertexDispatchAuthorization(authorize, () => analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        }))).rejects.toThrow('ANALYSIS_V2_AI_ATTEMPT_NOT_READY');
        expect(authorize).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(mocks.reserveDevAttempt).not.toHaveBeenCalled();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
    });

    it('audits and releases a prepared call if the SDK wire signal aborts during preparation', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const audit = stageAuditOptions();
        const fetch = vi.fn();
        const controller = new AbortController();
        const reservation = { grantId: 'synthetic', reservationId: 'synthetic-reservation', durableAttempt: true };
        vi.stubGlobal('fetch', fetch);
        mocks.requireDevApproval.mockReturnValue({ id: 'synthetic' });
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);
        mocks.releaseUnusedDevAttempt.mockResolvedValueOnce(undefined);
        audit.onBeforeAttempt.mockImplementationOnce(async () => { controller.abort(); });
        mocks.generateContent.mockImplementationOnce(
            () => vertexDispatchFetch('https://vertex.invalid', { signal: controller.signal }),
        );

        await expect(withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        }))).rejects.toThrow('ANALYSIS_V2_AI_PREDISPATCH_REJECTED');
        expect(fetch).not.toHaveBeenCalled();
        expect(mocks.releaseUnusedDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation);
        expect(mocks.settleDevAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            disposition: 'rejected', attempt: 1,
        }));
    });

    it('stops at the Dev budget boundary when the database has recorded a failure intent', async () => {
        const budget = await useStagedDevBudget();
        mocks.reserveDevAttempt.mockImplementationOnce(budget.reserveDevLiveVertexAttempt);
        mocks.rpc.mockResolvedValueOnce({
            data: null, error: { code: 'P0001', message: 'ANALYSIS_V2_VERTEX_DISPATCH_STOPPED' },
        });
        const audit = stageAuditOptions();

        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            budgetOperationKey: createAnalysisV2AiOperationKey('genderTriage', 'synthetic-stage'),
        })).rejects.toThrow('ANALYSIS_V2_DAG_STATE_FENCE_MISMATCH');
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(mocks.releaseUnusedDevAttempt).not.toHaveBeenCalled();
        expect(mocks.settleDevAttempt).not.toHaveBeenCalled();
    });

    it('settles an authorized in-flight Dev call after a sibling failure and does not send a second SDK fetch', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const reservation = { grantId: 'synthetic', reservationId: 'synthetic-reservation' };
        const audit = stageAuditOptions();
        let failureRecorded = false;
        const fetch = vi.fn(async () => { failureRecorded = true; return new Response(); });
        const authorize = vi.fn(async () => !failureRecorded);
        vi.stubGlobal('fetch', fetch);
        mocks.requireDevApproval.mockReturnValue({ id: 'synthetic' });
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);
        mocks.generateContent.mockImplementationOnce(async () => {
            await vertexDispatchFetch('https://vertex.invalid');
            await expect(vertexDispatchFetch('https://vertex.invalid')).rejects.toThrow('VERTEX_ATTEMPT_ALREADY_SENT');
            return successfulResponse();
        });

        await expect(withVertexDispatchAuthorization(authorize, () => analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
        }))).resolves.toEqual({ value: 'ok' });
        expect(authorize).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledOnce();
        expect(mocks.releaseUnusedDevAttempt).not.toHaveBeenCalled();
        expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation, expect.any(Number));
        expect(audit.onAttemptTelemetry).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'success' }), { value: 'ok' });
    });

    it('releases an approved Dev reservation at zero when audit admission rejects before dispatch', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const grant = { id: 'synthetic-approval' };
        const reservation = { grantId: grant.id, reservationId: 'synthetic-reservation' };
        const audit = stageAuditOptions();
        audit.onBeforeAttempt.mockRejectedValueOnce(new Error('ANALYSIS_V2_AI_CAPACITY_PENDING'));
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);

        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
        })).rejects.toThrow('ANALYSIS_V2_AI_CAPACITY_PENDING');
        expect(mocks.reserveDevAttempt.mock.invocationCallOrder[0])
            .toBeLessThan(audit.onBeforeAttempt.mock.invocationCallOrder[0]);
        expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation, 0);
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });

    it.each([false, true])('charges once after a rolled-back audit intent (redelivery=%s)', async redelivered => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const grant = { id: 'synthetic-approval' };
        const spend = { grantId: grant.id, reservationId: 'synthetic-reservation' };
        mocks.requireDevApproval.mockReturnValue(grant);
        const unused = { grantId: grant.id, reservationId: 'synthetic-unused-reservation' };
        if (redelivered) mocks.reserveDevAttempt.mockResolvedValueOnce(unused);
        mocks.reserveDevAttempt.mockResolvedValueOnce(spend);
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());
        const attempt = {
            requestId: stageRequestId,
            jobKey: 'track:profile-ai:batch:0',
            operationKey: createAnalysisV2AiOperationKey('genderTriage', 'synthetic-checkpoint'),
            attempt: 1,
            retryCount: 0,
            modelName: 'gemini-3.1-flash-lite',
            location: 'global',
            stage: 'genderTriage',
            thinkingLevel: 'MINIMAL',
            mediaCount: 0,
            mediaResolution: 'LOW',
            promptVersion: 'gender-triage-v2',
            schemaVersion: 2,
            maxOutputTokens: 128,
        } as const;
        const rollback = {
            data: null,
            error: { code: '57014', message: 'canceling statement due to statement timeout' },
        };
        const rpc = vi.fn().mockResolvedValueOnce(rollback);
        if (redelivered) rpc.mockResolvedValueOnce(rollback);
        rpc.mockImplementation(async (_, args: Record<string, unknown>) => ({
                data: {
                    ...attempt,
                    reservationToken: args.p_reservation_token,
                    created: true,
                    status: 'reserved',
                    usageMetadataStatus: null,
                    usageComplete: null,
                    tokenUsage: null,
                    latencyMs: null,
                    estimatedCostUsd: null,
                    finishReason: null,
                    createdAt: '2026-07-14T01:00:00.000Z',
                    terminalizedAt: null,
                },
                error: null,
            }));
        const attemptStore = createAnalysisV2AiAttemptStore({ rpc });
        const audit = stageAuditOptions();
        let jobClaimToken = '123e4567-e89b-42d3-a456-426614174001';
        audit.onBeforeAttempt.mockImplementation(async () => {
            const reserved = await attemptStore.reserve({
                ...attempt,
                claimToken: jobClaimToken,
            });
            expect(reserved.created).toBe(true);
        });

        const invoke = () => analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            model: attempt.modelName, maxOutputTokens: attempt.maxOutputTokens,
        });
        if (redelivered) {
            await expect(invoke()).rejects.toThrow('AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR');
            expect(mocks.generateContent).not.toHaveBeenCalled();
            expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(unused, 0);
            jobClaimToken = '123e4567-e89b-42d3-a456-426614174002';
        }

        await expect(invoke()).resolves.toEqual({ value: 'ok' });
        expect(rpc).toHaveBeenCalledTimes(redelivered ? 3 : 2);
        expect(rpc.mock.calls[1]).toEqual(rpc.mock.calls[0]);
        expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({
            p_operation_key: attempt.operationKey, p_attempt: 1, p_claim_token: jobClaimToken,
        });
        expect(rpc.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.generateContent.mock.invocationCallOrder[0]);
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(mocks.reserveDevAttempt).toHaveBeenCalledTimes(redelivered ? 2 : 1);
        expect(mocks.settleDevAttempt).toHaveBeenCalledTimes(redelivered ? 2 : 1);
        expect(mocks.settleDevAttempt).toHaveBeenLastCalledWith(spend, expect.any(Number));
        expect(mocks.settleDevAttempt.mock.calls.at(-1)?.[1]).toBeGreaterThan(0);
        expect(audit.onAttemptTelemetry).toHaveBeenCalledOnce();
    });

    it.each([
        { failures: 1, code: 'AI_GENERATION_DEADLINE_EXCEEDED' },
        { failures: 2, code: 'DEV_LIVE_BUDGET_UNAVAILABLE' },
    ])('retries the same unused Dev reservation at zero after cancellation ($code)', async ({ failures, code }) => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const grant = { id: 'synthetic-approval' };
        const reservation = { grantId: grant.id, reservationId: 'synthetic-reservation' };
        const audit = stageAuditOptions();
        const controller = new AbortController();
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockImplementationOnce(async () => {
            controller.abort();
            return reservation;
        });
        for (let index = 0; index < failures; index++) {
            mocks.settleDevAttempt.mockRejectedValueOnce(new Error('synthetic settlement fault'));
        }

        await expect(analyzeWithGemini('prompt', undefined, {
            ...audit, stage: 'genderTriage', schema: responseSchema,
            abortSignal: controller.signal,
        })).rejects.toThrow(code);
        expect(mocks.settleDevAttempt.mock.calls).toEqual([[reservation, 0], [reservation, 0]]);
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });

    it('reserves an owner-start run independently of the shared daily ledger', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.stubEnv('DEV_LIVE_ANALYSIS_ARMED', 'true');
        vi.stubEnv('DEV_LIVE_ANALYSIS_MODE', 'owner_start');
        const grant = { id: 'synthetic-owner-grant' };
        const reservation = { grantId: grant.id, reservationId: 'synthetic-reservation' };
        const budgetGuard = { reserve: vi.fn(), settle: vi.fn(), cancel: vi.fn() };
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockResolvedValue(reservation);
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128, skipTokenLog: true,
            budgetGuard: budgetGuard as unknown as VertexAiBudgetGuard,
        })).resolves.toEqual({ value: 'ok' });
        expect(budgetGuard.reserve).not.toHaveBeenCalled();
        expect(mocks.reserveDevAttempt).toHaveBeenCalledExactlyOnceWith(
            grant, mocks.generateContent.mock.calls[0][0], 'global', undefined,
        );
        expect(mocks.settleDevAttempt).toHaveBeenCalledOnce();
    });

    it.each(['before', 'after'] as const)('settles an owner-start response only when received before cutoff (%s)', async timing => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.stubEnv('DEV_LIVE_ANALYSIS_MODE', 'owner_start');
        const controller = new AbortController();
        const grant = { id: 'synthetic-owner-grant', planId: 'standard', expiresAt: null };
        const reservation = { grantId: grant.id, reservationId: 'synthetic-reservation', durableAttempt: true };
        const audit = stageAuditOptions();
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockResolvedValue(reservation);
        mocks.generateContent.mockImplementationOnce(async () => {
            if (timing === 'after') controller.abort();
            return successfulResponse();
        });
        mocks.settleDevAttempt.mockImplementationOnce(async () => { controller.abort(); });

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', stage: 'genderResolution',
            aiStagePolicyVersion: 'ai-stage-policy-v2.11', budgetOperationKey: 'gender-resolution:' + 'a'.repeat(64),
            abortSignal: controller.signal, ...audit,
        })).rejects.toThrow('AI_GENERATION_DEADLINE_EXCEEDED');

        expect(mocks.reserveDevAttempt).toHaveBeenCalledOnce();
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        if (timing === 'before') {
            expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation, 0.0000085);
        } else {
            expect(mocks.settleDevAttempt).not.toHaveBeenCalled();
        }
        expect(mocks.releaseUnusedDevAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
        expect(mocks.tokenUsageInsert).not.toHaveBeenCalled();
    });

    it('reserves against the same structured request and sliced image parts dispatched to Vertex', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const grant = { id: 'synthetic-approval' };
        const reservation = { grantId: grant.id, reservationId: 'synthetic-reservation' };
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());
        const schema = z.object({ value: z.string().describe('후보 평가') }).strict();

        await expect(analyzeWithGemini('한글 입력', ['first', 'second', 'omitted'], {
            ...stageAuditOptions(),
            stage: 'genderTriage',
            aiStagePolicyVersion: 'ai-stage-policy-v2.11',
            model: 'gemini-3-flash-preview',
            mediaResolution: 'MEDIUM',
            maxOutputTokens: 1_024,
            maxImages: 2,
            schema,
        })).resolves.toEqual({ value: 'ok' });

        const [request] = mocks.generateContent.mock.calls[0];
        expect(request).toMatchObject({
            contents: [{
                role: 'user',
                parts: [
                    { text: '한글 입력' },
                    { inlineData: { mimeType: 'image/jpeg', data: 'first' } },
                    { inlineData: { mimeType: 'image/jpeg', data: 'second' } },
                ],
            }],
            config: {
                responseJsonSchema: zodToGeminiResponseJsonSchema(schema),
                candidateCount: 1,
                maxOutputTokens: 1_024,
            },
        });
        expect(mocks.reserveDevAttempt).toHaveBeenCalledExactlyOnceWith(grant, request, 'global', undefined);
        expect(mocks.reserveDevAttempt.mock.calls[0][1]).toBe(request);
        expect(mocks.reserveDevAttempt.mock.invocationCallOrder[0])
            .toBeLessThan(mocks.generateContent.mock.invocationCallOrder[0]);
    });

    it('disables SDK retry for a reserved Dev attempt and settles only complete usage', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const grant = { id: 'synthetic-approval' };
        const reservation = { grantId: 'synthetic-approval', reservationId: 'synthetic-reservation' };
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockResolvedValue(reservation);
        mocks.generateContent
            .mockResolvedValueOnce(successfulResponse())
            .mockResolvedValueOnce(responseWithText('{"value":"ok"}', null))
            .mockResolvedValueOnce(responseWithText('{"value":"ok"}', { promptTokenCount: 10 }));
        const options = {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128, skipTokenLog: true,
        };

        await expect(analyzeWithGemini('prompt', undefined, options)).resolves.toEqual({ value: 'ok' });
        await expect(analyzeWithGemini('prompt', undefined, options)).resolves.toEqual({ value: 'ok' });
        await expect(analyzeWithGemini('prompt', undefined, options)).resolves.toEqual({ value: 'ok' });
        expect(mocks.reserveDevAttempt).toHaveBeenCalledTimes(3);
        expect(mocks.generateContent).toHaveBeenCalledWith(expect.objectContaining({
            config: expect.objectContaining({
                maxOutputTokens: 128, candidateCount: 1,
                httpOptions: expect.objectContaining({ retryOptions: { attempts: 1 } }),
            }),
        }));
        expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation, 0.0000085);
    });

    it('settles the confirmed Dev SDK 429 at zero before reserving the retry', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.useFakeTimers();
        const grant = { id: 'synthetic-approval' };
        const rejected = { grantId: grant.id, reservationId: 'rejected-reservation' };
        const succeeded = { grantId: grant.id, reservationId: 'succeeded-reservation' };
        const zeroSettlement = Promise.withResolvers<void>();
        const onAttemptTelemetry = vi.fn();
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockResolvedValueOnce(rejected).mockResolvedValueOnce(succeeded);
        mocks.settleDevAttempt.mockReturnValueOnce(zeroSettlement.promise);
        mocks.generateContent
            .mockRejectedValueOnce(new ApiError({ message: 'provider quota detail', status: 429 }))
            .mockResolvedValueOnce(successfulResponse());

        const attempt = analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
            skipTokenLog: true, maxAttempts: 2, onAttemptTelemetry,
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(rejected, 0);
        expect(mocks.reserveDevAttempt).toHaveBeenCalledOnce();
        expect(mocks.generateContent).toHaveBeenCalledOnce();

        zeroSettlement.resolve();
        await vi.runAllTimersAsync();

        await expect(attempt).resolves.toEqual({ value: 'ok' });
        expect(mocks.settleDevAttempt.mock.calls).toEqual([[rejected, 0], [succeeded, 0.0000085]]);
        expect(onAttemptTelemetry.mock.calls.map(([entry]) => entry.disposition)).toEqual(['rate_limited', 'success']);
    });

    it.each([
        { error: new Error('network timeout after sending data'), code: 'AI_AMBIGUOUS_GENERATION_ERROR' },
        { error: new Error('provider message mentions HTTP 429'), code: 'AI_AMBIGUOUS_GENERATION_ERROR' },
        { error: new ApiError({ message: 'provider server failure', status: 503 }), code: 'AI_AMBIGUOUS_GENERATION_ERROR' },
        { error: Object.assign(new Error('status from an unknown source'), { status: 429 }), code: 'AI_RATE_LIMIT_ERROR' },
    ])('retains the reserved Dev cost when the rejection is unconfirmed: $error.message', async ({ error, code }) => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const grant = { id: 'synthetic-approval' };
        const reservation = { grantId: grant.id, reservationId: 'reserved-attempt' };
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);
        mocks.generateContent.mockRejectedValueOnce(error);

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
            skipTokenLog: true, maxAttempts: 1,
        })).rejects.toThrow(code);
        expect(mocks.reserveDevAttempt).toHaveBeenCalledOnce();
        expect(mocks.settleDevAttempt).not.toHaveBeenCalled();
    });

    it.each([
        ['IAM_PERMISSION_DENIED', 'IAM_PERMISSION_DENIED'],
        ['PRIVATE_UNRECOGNIZED_REASON', null],
        [null, null],
    ])('records a provider HTTP 403 and only its allowed reason (%s)', async (reason, safeReason) => {
        const onAttemptTelemetry = vi.fn();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const message = reason ? JSON.stringify({
            error: {
                code: 403,
                status: 'PERMISSION_DENIED',
                message: 'private provider detail',
                details: [{
                    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                    domain: 'googleapis.com',
                    reason,
                    metadata: { resource: 'private provider resource' },
                }],
            },
        }) : 'private provider detail';
        mocks.generateContent.mockRejectedValueOnce(new ApiError({ message, status: 403 }));
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
            skipTokenLog: true, onAttemptTelemetry,
        })).rejects.toMatchObject({
            httpStatus: 403,
            message: 'AI_GENERATION_REQUEST_ERROR: Gemini rejected the generation request.',
        });
        expect(onAttemptTelemetry.mock.calls[0]?.[0]).toMatchObject({
            disposition: 'rejected', finishReason: 'REQUEST_HTTP_403', usageMetadataStatus: 'missing',
        });
        const diagnostic = warn.mock.calls.map(([entry]) => String(entry))
            .find(entry => entry.includes('gemini.generation_request_rejected'));
        expect(JSON.parse(diagnostic ?? '{}')).toMatchObject({
            http_status: 403,
            provider_reason: safeReason,
        });
        expect(diagnostic).not.toMatch(/private provider|PRIVATE_UNRECOGNIZED_REASON/i);
        expect(mocks.generateContent).toHaveBeenCalledOnce();
    });

    it('records the confirmed Dev 429 and stops if its zero settlement fails', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.useFakeTimers();
        const grant = { id: 'synthetic-approval' };
        const reservation = { grantId: grant.id, reservationId: 'reserved-attempt' };
        const onAttemptTelemetry = vi.fn();
        mocks.requireDevApproval.mockReturnValue(grant);
        mocks.reserveDevAttempt.mockResolvedValueOnce(reservation);
        mocks.settleDevAttempt.mockRejectedValueOnce(new Error('DEV_LIVE_BUDGET_UNAVAILABLE'));
        mocks.generateContent.mockRejectedValueOnce(new ApiError({ message: 'provider quota detail', status: 429 }));

        const rejection = expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
            skipTokenLog: true, maxAttempts: 2, onAttemptTelemetry,
        })).rejects.toThrow('DEV_LIVE_BUDGET_UNAVAILABLE');
        await vi.runAllTimersAsync();
        await rejection;

        expect(onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ disposition: 'rate_limited' }));
        expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation, 0);
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(mocks.reserveDevAttempt).toHaveBeenCalledOnce();
    });

    it('does not retry an ambiguous generation and never exposes the provider error', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const attemptTelemetry = vi.fn();
        const providerSecret = 'fetch failed: ECONNRESET api-key=provider-secret';
        mocks.generateContent.mockRejectedValueOnce(new Error(providerSecret));

        const result = analyze(undefined, attemptTelemetry);
        await expect(result).rejects.toThrow(
            'AI_AMBIGUOUS_GENERATION_ERROR: Gemini generation status is unknown; the request was not retried.'
        );

        expect(mocks.generateContent).toHaveBeenCalledTimes(1);
        expect(attemptTelemetry).toHaveBeenCalledWith(expect.objectContaining({
            attempt: 1,
            retryCount: 0,
            disposition: 'ambiguous',
            tokenUsage: null,
            usageComplete: false,
            estimatedCostUsd: null,
        }));
        expect(JSON.stringify(attemptTelemetry.mock.calls)).not.toContain(providerSecret);
        expect(consoleError.mock.calls.flat().join(' ')).not.toContain(providerSecret);
        consoleError.mockRestore();
    });

    it('rejects an unclassified 3.7 override before provider dispatch in the cost policy', async () => {
        const audit = stageAuditOptions();

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'featureAnalysis',
            aiStagePolicyVersion: AI_STAGE_POLICY_V212_VERSION,
            model: 'gemini-3.7-flash',
            ...audit,
        })).rejects.toThrow('VERTEX_AI_ESCALATION_REASON_REQUIRED');

        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
    });

    it.each([
        ['gemini-3-flash-preview', 'default'],
        ['custom-free-form-model', 'default'],
    ] as const)('rejects a non-canonical v2.12 model override (%s) before dispatch', async (model, route) => {
        const audit = stageAuditOptions();

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'featureAnalysis',
            aiStagePolicyVersion: AI_STAGE_POLICY_V212_VERSION,
            model,
            budgetRoute: route,
            ...audit,
        })).rejects.toThrow('VERTEX_AI_DEFAULT_MODEL_MISMATCH');

        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
    });

    it('fails closed before a v2.12 provider call when production has no durable budget store', async () => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('VERTEX_AI_BUDGET_STORE', 'memory');
        vi.stubEnv('VERTEX_AI_BUDGET_GUARD_ENABLED', 'false');
        const audit = stageAuditOptions();

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'featureAnalysis',
            aiStagePolicyVersion: AI_STAGE_POLICY_V212_VERSION,
            ...audit,
        })).rejects.toThrow('VERTEX_AI_BUDGET_STORE_REQUIRED');

        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
    });

    it('reserves the budget before attempt audit and provider dispatch', async () => {
        const audit = stageAuditOptions();
        const budgetGuard = {
            reserve: vi.fn().mockRejectedValue(new Error('VERTEX_AI_BUDGET_EXCEEDED:run')),
            settle: vi.fn(),
            cancel: vi.fn(),
            snapshot: vi.fn(),
        } as unknown as VertexAiBudgetGuard;

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'featureAnalysis',
            aiStagePolicyVersion: AI_STAGE_POLICY_V212_VERSION,
            budgetGuard,
            ...audit,
        })).rejects.toThrow('VERTEX_AI_BUDGET_EXCEEDED:run');

        expect(budgetGuard.reserve).toHaveBeenCalledOnce();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });

    it('does not retry a rate-limit phrase without an explicit 429 status', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const attemptTelemetry = vi.fn();
        mocks.generateContent.mockRejectedValueOnce(new Error('RESOURCE_EXHAUSTED rate limit'));

        await expect(analyze(undefined, attemptTelemetry)).rejects.toThrow(
            'AI_AMBIGUOUS_GENERATION_ERROR'
        );

        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(attemptTelemetry).toHaveBeenCalledWith(expect.objectContaining({
            disposition: 'ambiguous',
        }));
    });

    it('bounds explicit 429 retries at the configured maximum', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        mocks.generateContent.mockRejectedValue(new ApiError({ message: 'provider quota detail', status: 429 }));

        const attemptTelemetry = vi.fn();
        const result = analyze(undefined, attemptTelemetry);
        const rejection = expect(result).rejects.toThrow(
            'AI_RATE_LIMIT_ERROR: Gemini rejected the request due to rate limiting.'
        );
        await vi.runAllTimersAsync();
        await rejection;

        expect(mocks.generateContent).toHaveBeenCalledTimes(4);
        expect(mocks.settleDevAttempt).not.toHaveBeenCalled();
        expect(attemptTelemetry).toHaveBeenCalledTimes(4);
        expect(attemptTelemetry.mock.calls.map(call => call[0].disposition))
            .toEqual(['rate_limited', 'rate_limited', 'rate_limited', 'rate_limited']);
        expect(attemptTelemetry.mock.calls.map(call => call[0].retryCount))
            .toEqual([0, 1, 2, 3]);
    });

    it('retains success telemetry after a rate-limit backoff', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const telemetry = vi.fn();
        const attemptTelemetry = vi.fn();
        mocks.generateContent
            .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }))
            .mockResolvedValueOnce(successfulResponse());

        const result = analyze(telemetry, attemptTelemetry);
        await vi.runAllTimersAsync();

        await expect(result).resolves.toEqual({ value: 'ok' });
        expect(mocks.generateContent).toHaveBeenCalledTimes(2);
        expect(telemetry).toHaveBeenCalledTimes(1);
        expect(telemetry).toHaveBeenCalledWith(expect.objectContaining({
            tokenUsage: {
                promptTokens: 10,
                completionTokens: 4,
                totalTokens: 14,
                thinkingTokens: 0,
            },
        }));
        expect(attemptTelemetry.mock.calls.map(call => call[0].disposition))
            .toEqual(['rate_limited', 'success']);
    });

    it('logs known usage and attempt telemetry before rejecting an empty response', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const telemetry = vi.fn();
        const attemptTelemetry = vi.fn();
        mocks.generateContent.mockResolvedValueOnce(responseWithText('', {
                promptTokenCount: 12,
                candidatesTokenCount: 0,
                totalTokenCount: 12,
                thoughtsTokenCount: 0,
        }));

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            analysisType: 'empty_response_test',
            requestId: 'request-1',
            onTelemetry: telemetry,
            onAttemptTelemetry: attemptTelemetry,
        })).rejects.toThrow('AI_GENERATION_RESPONSE_REJECTED_ERROR');

        expect(mocks.generateContent).toHaveBeenCalledTimes(1);
        expect(mocks.tokenUsageInsert).toHaveBeenCalledTimes(1);
        expect(mocks.tokenUsageInsert).toHaveBeenCalledWith(expect.objectContaining({
            request_id: 'request-1',
            prompt_tokens: 12,
            completion_tokens: 0,
            total_tokens: 12,
            analysis_type: 'empty_response_test',
        }));
        expect(telemetry).not.toHaveBeenCalled();
        expect(attemptTelemetry).toHaveBeenCalledWith(expect.objectContaining({
            disposition: 'response_rejected',
            tokenUsage: {
                promptTokens: 12,
                completionTokens: 0,
                totalTokens: 12,
                thinkingTokens: 0,
            },
        }));
    });

    it.each(['abort', 'committed fence', 'abort and committed fence', 'uncommitted fence', 'insert error', 'lost acknowledgement'] as const)(
        'mirrors only measured and committed V2 usage on %s, without redispatch', async scenario => {
            const controller = new AbortController();
            const audit = stageAuditOptions();
            const finished = vi.fn();
            const outcomes = vi.fn();
            const diagnostics = channel('yeosachin.gemini-token-log');
            diagnostics.subscribe(outcomes);
            try {
                audit.onAttemptTelemetry.mockImplementationOnce(async () => {
                    if (scenario.startsWith('abort')) controller.abort();
                    if (scenario.endsWith('fence')) throw Object.assign(new Error('fixture audit fence'), {
                        name: 'AnalysisV2AiResultFenceError', telemetryCommitted: scenario !== 'uncommitted fence',
                    });
                });
                if (scenario === 'insert error') mocks.tokenUsageInsert.mockResolvedValueOnce({error:{code:'57014'}});
                if (scenario === 'lost acknowledgement') mocks.tokenUsageInsert.mockRejectedValueOnce(new Error('fixture connection closed'));
                mocks.generateContent.mockResolvedValueOnce(successfulResponse());
                const result = analyzeWithGemini('prompt', undefined, {
                    ...audit, stage: 'genderResolution', aiStagePolicyVersion: 'ai-stage-policy-v2.11',
                    schema: responseSchema, model: 'gemini-3.1-flash-lite', maxOutputTokens: 128,
                    abortSignal: controller.signal, onTelemetry: finished,
                });
                if (scenario === 'abort') await expect(result).rejects.toThrow('AI_GENERATION_DEADLINE_EXCEEDED');
                else if (scenario.endsWith('fence')) await expect(result).rejects.toThrow('fixture audit fence');
                else await expect(result).resolves.toEqual({value:'ok'});

                expect(audit.onAttemptTelemetry).toHaveBeenCalledTimes(1);
                expect(mocks.generateContent).toHaveBeenCalledTimes(1);
                expect(finished).toHaveBeenCalledTimes(scenario === 'insert error' || scenario === 'lost acknowledgement' ? 1 : 0);
                const expected = {
                    'abort': ['audit_committed_then_aborted','insert_acknowledged'],
                    'committed fence': ['audit_committed_fenced','insert_acknowledged'],
                    'abort and committed fence': ['audit_committed_fenced','insert_acknowledged'],
                    'uncommitted fence': [],
                    'insert error': ['insert_error_response'],
                    'lost acknowledgement': ['insert_threw'],
                }[scenario];
                expect(outcomes.mock.calls.map(([payload]) => payload)).toEqual(
                    expected.map(outcome => ({stage:'genderResolution',outcome})),
                );
                if (scenario === 'uncommitted fence') expect(mocks.tokenUsageInsert).not.toHaveBeenCalled();
                else expect(mocks.tokenUsageInsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({total_tokens:14}));
            } finally {
                diagnostics.unsubscribe(outcomes);
            }
        },
    );

    it('does not log token usage or invoke later telemetry after B-lite aborts during attempt telemetry', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const controller = new AbortController();
        let markAttemptTelemetryStarted!: () => void;
        let releaseAttemptTelemetry!: () => void;
        const attemptTelemetryStarted = new Promise<void>(resolve => {
            markAttemptTelemetryStarted = resolve;
        });
        const onAttemptTelemetry = vi.fn(() => new Promise<void>(resolve => {
            releaseAttemptTelemetry = resolve;
            markAttemptTelemetryStarted();
        }));
        const onTelemetry = vi.fn();
        const budgetGuard = {
            reserve: vi.fn().mockResolvedValue({
                reservationId: 'reservation-1',
                reservationKey: 'request-1:precheckout_blite:1',
                runId: 'request-1',
                orderId: 'request-1',
                dayKey: '2026-09-02',
                route: 'default',
                modelName: 'gemini-3.1-flash-lite',
                attempt: 1,
                estimatedCostUsd: 0.001,
                actualCostUsd: null,
            }),
            settle: vi.fn().mockResolvedValue(undefined),
            cancel: vi.fn().mockResolvedValue(undefined),
            snapshot: vi.fn(),
        } as unknown as VertexAiBudgetGuard;
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());
        setTimeout(() => controller.abort(), 56_000);

        const result = analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            analysisType: 'precheckout_blite',
            requestId: 'request-1',
            abortSignal: controller.signal,
            onAttemptTelemetry,
            onTelemetry,
            budgetGuard,
        });

        await attemptTelemetryStarted;
        await vi.advanceTimersByTimeAsync(56_000);
        releaseAttemptTelemetry();

        await expect(result).rejects.toThrow('AI_GENERATION_DEADLINE_EXCEEDED');
        expect(mocks.tokenUsageInsert).not.toHaveBeenCalled();
        expect(onTelemetry).not.toHaveBeenCalled();
        expect(budgetGuard.cancel).not.toHaveBeenCalled();
        expect(budgetGuard.settle).toHaveBeenCalledWith(
            expect.objectContaining({ reservationId: 'reservation-1' }),
            { actualCostUsd: 0.000017 },
        );
    });

    it.each([
        { receipt: 'complete before cutoff', beforeCutoff: true, metadata: successfulResponse().usageMetadata, expected: 0.0000085 },
        { receipt: 'complete before cutoff with a lost settlement acknowledgement', beforeCutoff: true,
            metadata: successfulResponse().usageMetadata, expected: 0.0000085, retrySettlement: true },
        { receipt: 'malformed before cutoff', beforeCutoff: true, metadata: { promptTokenCount: 9 }, expected: null },
        { receipt: 'missing before cutoff', beforeCutoff: true, metadata: null, expected: null },
        { receipt: 'complete after cutoff', beforeCutoff: false, metadata: successfulResponse().usageMetadata, expected: null },
        { receipt: 'SDK rejection after dispatch', beforeCutoff: false, metadata: null, expected: null },
    ])('settles the reservation from $receipt and suppresses aborted output', async ({ receipt, beforeCutoff, metadata, expected, retrySettlement }) => {
        const controller = new AbortController();
        const onAttemptTelemetry = vi.fn();
        const settle = vi.fn().mockResolvedValue(undefined);
        if (retrySettlement) settle.mockRejectedValueOnce(new Error('Settlement acknowledgement lost'));
        const budgetGuard = {
            reserve: vi.fn().mockResolvedValue({
                reservationId: 'reservation-aborted',
                reservationKey: 'request-aborted:featureAnalysis:1',
                runId: 'request-aborted',
                orderId: 'request-aborted',
                dayKey: '2026-09-02',
                route: 'default',
                modelName: 'gemini-3.1-flash-lite',
                attempt: 1,
                estimatedCostUsd: 0.001,
                actualCostUsd: null,
            }),
            settle,
            cancel: vi.fn().mockResolvedValue(undefined),
            snapshot: vi.fn(),
        } as unknown as VertexAiBudgetGuard;
        const onTelemetry = vi.fn();
        const readContent = vi.fn();
        const onRejectedResponseTelemetry = vi.fn();
        mocks.generateContent.mockImplementationOnce(() => {
            if (!beforeCutoff) controller.abort();
            if (receipt === 'SDK rejection after dispatch') return Promise.reject(new Error('SDK aborted'));
            const response = responseWithText('{"value":"late"}', metadata ?? null);
            const { usageMetadata, candidates } = response;
            Object.defineProperty(response, 'candidates', { get: () => {
                readContent();
                return candidates;
            } });
            // The SDK has returned. Abort between reading its usage and processing its content.
            Object.defineProperty(response, 'usageMetadata', { get: () => {
                if (beforeCutoff) queueMicrotask(() => controller.abort());
                return usageMetadata;
            } });
            return Promise.resolve(response);
        });

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            model: 'gemini-3.1-flash-lite',
            stage: 'featureAnalysis',
            requestId: stageRequestId,
            abortSignal: controller.signal,
            onBeforeAttempt: vi.fn().mockResolvedValue(undefined),
            onAttemptTelemetry,
            onRejectedResponseTelemetry,
            onTelemetry,
            budgetGuard,
        })).rejects.toThrow('AI_GENERATION_DEADLINE_EXCEEDED');

        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(readContent).not.toHaveBeenCalled();
        expect(onAttemptTelemetry).not.toHaveBeenCalled();
        expect(onRejectedResponseTelemetry).not.toHaveBeenCalled();
        expect(onTelemetry).not.toHaveBeenCalled();
        expect(mocks.tokenUsageInsert).not.toHaveBeenCalled();
        expect(budgetGuard.cancel).not.toHaveBeenCalled();
        expect(settle.mock.calls).toEqual(Array.from({ length: retrySettlement ? 2 : 1 }, () => [
            expect.objectContaining({ reservationId: 'reservation-aborted' }),
            { actualCostUsd: expected },
        ]));
    });

    it('closes a failed settlement write with the same observed SDK cost without aborting or redispatching', async () => {
        const reservation = { reservationId: 'synthetic-reservation', estimatedCostUsd: 0.001 };
        const guard = {
            reserve: vi.fn().mockResolvedValue(reservation),
            settle: vi.fn().mockRejectedValueOnce(new Error('First settlement write failed')).mockResolvedValue(undefined),
            cancel: vi.fn(),
        };
        const audit = stageAuditOptions();
        mocks.generateContent.mockResolvedValueOnce(successfulResponse());

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, model: 'gemini-3.1-flash-lite', stage: 'featureAnalysis',
            budgetGuard: guard as unknown as VertexAiBudgetGuard, ...audit,
        })).rejects.toThrow('First settlement write failed');

        expect(guard.settle.mock.calls).toEqual([
            [reservation, { actualCostUsd: 0.0000085 }],
            [reservation, { actualCostUsd: 0.0000085 }],
        ]);
        expect(guard.reserve).toHaveBeenCalledOnce();
        expect(guard.cancel).not.toHaveBeenCalled();
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
    });

    it('does not retry schema-invalid responses', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);

        mocks.generateContent.mockResolvedValueOnce(responseWithText(JSON.stringify({ wrong: true })));
        await expect(analyze()).rejects.toThrow('AI_GENERATION_RESPONSE_REJECTED_ERROR');
        expect(mocks.generateContent).toHaveBeenCalledTimes(1);
    });

    it('retries schema-invalid responses for an opted-in stateless feature replay', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const attemptTelemetry = vi.fn();
        mocks.generateContent
            .mockResolvedValueOnce(responseWithText(JSON.stringify({ wrong: true })))
            .mockResolvedValueOnce(successfulResponse());

        const result = await analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            analysisType: 'feature_analysis_retry_test',
            stage: 'featureAnalysis',
            maxAttempts: 2,
            retryResponseRejections: true,
            replayCapability: issueReplayStatelessCapability(),
            ...stageAuditOptions(),
            onAttemptTelemetry: attemptTelemetry,
        });

        expect(result).toEqual({ value: 'ok' });
        expect(mocks.generateContent).toHaveBeenCalledTimes(2);
        expect(attemptTelemetry.mock.calls.map(call => call[0].disposition))
            .toEqual(['response_rejected', 'success']);
    });

    it('returns the original strict rejection when the durable ledger has terminalized the attempt', async () => {
        let terminal = false;
        const onBeforeAttempt = vi.fn(async () => {
            if (terminal) throw new Error('ANALYSIS_V2_AI_RESULT_VALIDATION_ERROR: unexpected attempt reservation.');
        });
        const onAttemptTelemetry = vi.fn(async () => { terminal = true; });
        mocks.generateContent.mockResolvedValueOnce(responseWithText(JSON.stringify({ wrong: true })));

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'featureAnalysis',
            maxAttempts: 2,
            retryResponseRejections: true,
            ...stageAuditOptions(),
            onBeforeAttempt,
            onAttemptTelemetry,
        })).rejects.toThrow('AI_GENERATION_RESPONSE_REJECTED_ERROR');

        expect(onBeforeAttempt).toHaveBeenCalledOnce();
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ attempt: 1, disposition: 'response_rejected' }),
        );
    });

    const diagnosticStages = ['featureAnalysis', 'genderResolution', 'partnerSafety'] as const;
    it.each(diagnosticStages)('emits PII-free %s response rejection diagnostics', async stage => {
        const rawSecret = 'private-profile-value';
        const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        mocks.generateContent.mockResolvedValueOnce(responseWithText(JSON.stringify({
            value: 123,
            unexpectedPrivateField: rawSecret,
        })));

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage,
            aiStagePolicyVersion: 'ai-stage-policy-v2.11',
            ...audit,
        })).rejects.toThrow('AI_GENERATION_RESPONSE_REJECTED_ERROR');

        expect(audit.onAttemptTelemetry).toHaveBeenCalledWith(
            expect.objectContaining({
                disposition: 'response_rejected',
                responseRejection: {
                    category: 'schema_validation',
                    issues: [
                        { path: 'value', code: 'invalid_type' },
                        { path: '$', code: 'unrecognized_keys' },
                    ],
                    truncated: false,
                },
            })
        );
        expect(consoleWarn).toHaveBeenCalledWith(
            'ANALYSIS_V2_AI_RESPONSE_REJECTION_DIAGNOSTIC',
            expect.stringContaining(`"stage":"${stage}"`)
        );
        expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain(rawSecret);
        expect(JSON.stringify(audit.onAttemptTelemetry.mock.calls)).not.toContain(rawSecret);
    });

    it('logs an allowlisted overview rule without including validation messages or model text', async () => {
        const rawSecret = 'private-profile-value';
        const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        const schema = z.object({ oneLineOverview: z.string()
            .refine(() => false, 'v2.11 public overview must not expose a methodological disclaimer.')
            .refine(() => false, rawSecret) });
        mocks.generateContent.mockResolvedValueOnce(responseWithText(JSON.stringify({ oneLineOverview: rawSecret })));

        await expect(analyzeWithGemini('prompt', undefined, {
            schema,
            stage: 'featureAnalysis',
            ...audit,
        })).rejects.toThrow('AI_GENERATION_RESPONSE_REJECTED_ERROR');

        expect(audit.onAttemptTelemetry).toHaveBeenCalledWith(expect.objectContaining({
            responseRejection: expect.objectContaining({ issues: [
                { path: 'oneLineOverview', code: 'custom', rule: 'methodology' },
                { path: 'oneLineOverview', code: 'custom' },
            ] }),
        }));
        expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain(rawSecret);
        expect(JSON.stringify(audit.onAttemptTelemetry.mock.calls)).not.toContain(rawSecret);
    });

    it('keeps an unknown provider finish reason out of diagnostics and the attempt ledger', async () => {
        const rawReason = 'unexpected-provider-content';
        const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const audit = stageAuditOptions();
        const response = responseWithText('{"value":"ok"}');
        response.candidates[0]!.finishReason = rawReason;
        mocks.generateContent.mockResolvedValueOnce(response);

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema, stage: 'partnerSafety', ...audit,
        })).rejects.toThrow('AI_GENERATION_RESPONSE_REJECTED_ERROR');

        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ finishReason: 'OTHER' }));
        expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain(rawReason);
    });

    it('rejects multiple candidates and non-natural finish reasons with attempt telemetry', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const attemptTelemetry = vi.fn();
        const first = successfulResponse();
        mocks.generateContent.mockResolvedValueOnce({
            ...first,
            candidates: [...first.candidates, ...first.candidates],
        });

        await expect(analyze(undefined, attemptTelemetry)).rejects.toThrow(
            'AI_GENERATION_RESPONSE_REJECTED_ERROR'
        );
        expect(attemptTelemetry).toHaveBeenLastCalledWith(expect.objectContaining({
            disposition: 'response_rejected',
            finishReason: null,
        }));

        mocks.generateContent.mockResolvedValueOnce({
            ...successfulResponse(),
            candidates: [{
                finishReason: 'MAX_TOKENS',
                content: { parts: [{ text: JSON.stringify({ value: 'ok' }) }] },
            }],
        });
        await expect(analyze(undefined, attemptTelemetry)).rejects.toThrow(
            'AI_GENERATION_RESPONSE_REJECTED_ERROR'
        );
        expect(attemptTelemetry).toHaveBeenLastCalledWith(expect.objectContaining({
            disposition: 'response_rejected',
            finishReason: 'MAX_TOKENS',
        }));
        expect(mocks.generateContent).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['missing', null],
        ['malformed', {
            promptTokenCount: 10,
            candidatesTokenCount: '4',
            totalTokenCount: 14,
        }],
    ] as const)(
        'marks %s usage unknown without fabricating zero tokens or cost',
        async (status, usageMetadata) => {
            vi.spyOn(console, 'log').mockImplementation(() => undefined);
            const telemetry = vi.fn();
            const attemptTelemetry = vi.fn();
            mocks.generateContent.mockResolvedValueOnce(responseWithText(
                JSON.stringify({ value: 'ok' }),
                usageMetadata
            ));

            await expect(analyzeWithGemini('prompt', undefined, {
                schema: responseSchema,
                analysisType: 'unknown_usage_test',
                onTelemetry: telemetry,
                onAttemptTelemetry: attemptTelemetry,
            })).resolves.toEqual({ value: 'ok' });

            expect(mocks.tokenUsageInsert).not.toHaveBeenCalled();
            expect(telemetry).toHaveBeenCalledWith(expect.objectContaining({
                tokenUsage: null,
                usageComplete: false,
                usageMetadataStatus: status,
                estimatedCostUsd: null,
            }));
            expect(attemptTelemetry).toHaveBeenCalledWith(
                expect.objectContaining({
                    disposition: 'success',
                    tokenUsage: null,
                    usageComplete: false,
                    usageMetadataStatus: status,
                    estimatedCostUsd: null,
                }),
                { value: 'ok' }
            );
        }
    );

    it('distinguishes complete true-zero usage from missing metadata', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const telemetry = vi.fn();
        mocks.generateContent.mockResolvedValueOnce(responseWithText(
            JSON.stringify({ value: 'ok' }),
            {
                promptTokenCount: 0,
                candidatesTokenCount: 0,
                totalTokenCount: 0,
                thoughtsTokenCount: 0,
            }
        ));

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            analysisType: 'zero_usage_test',
            onTelemetry: telemetry,
        })).resolves.toEqual({ value: 'ok' });
        expect(mocks.tokenUsageInsert).toHaveBeenCalledWith(expect.objectContaining({
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
            estimated_cost_usd: 0,
        }));
        expect(telemetry).toHaveBeenCalledWith(expect.objectContaining({
            tokenUsage: {
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                thinkingTokens: 0,
            },
            usageComplete: true,
            usageMetadataStatus: 'complete',
            estimatedCostUsd: 0,
        }));
    });

    it('infers omitted thinking tokens from an exact total and rejects inconsistent totals', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const completeTelemetry = vi.fn();
        mocks.generateContent.mockResolvedValueOnce(responseWithText(
            JSON.stringify({ value: 'ok' }),
            {
                promptTokenCount: 10,
                candidatesTokenCount: 4,
                totalTokenCount: 20,
            }
        ));

        await analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            onTelemetry: completeTelemetry,
        });
        expect(completeTelemetry).toHaveBeenCalledWith(expect.objectContaining({
            usageComplete: true,
            tokenUsage: expect.objectContaining({ thinkingTokens: 6 }),
        }));

        const malformedTelemetry = vi.fn();
        mocks.generateContent.mockResolvedValueOnce(responseWithText(
            JSON.stringify({ value: 'ok' }),
            {
                promptTokenCount: 10,
                candidatesTokenCount: 4,
                thoughtsTokenCount: 2,
                totalTokenCount: 20,
            }
        ));
        await analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            onTelemetry: malformedTelemetry,
        });
        expect(malformedTelemetry).toHaveBeenCalledWith(expect.objectContaining({
            usageComplete: false,
            usageMetadataStatus: 'malformed',
            tokenUsage: null,
            estimatedCostUsd: null,
        }));
    });
});

describe('analyzeWithGemini pinned feed media resolution', () => {
    // Three images in selection order: the profile photo first, then two feed thumbnails.
    const images = ['cHJvZmlsZQ==', 'cG9zdC0x', 'cG9zdC0y'];
    const feedLow = [null, 'LOW', 'LOW'] as const;
    // Captured on origin/main before imageMediaResolutions existed: an unflagged v2.11
    // featureAnalysis call must keep these bytes. The request-level media_resolution was added
    // later so MEDIUM is really sent at MEDIUM (detail 'auto' alone bills HIGH).
    const UNFLAGGED_MONOGPT_BODY = '{"model":"google/gemini-3.7-flash","messages":[{"role":"user","content":[{"type":"text","text":"prompt"},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,cHJvZmlsZQ==","detail":"auto"}},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,cG9zdC0x","detail":"auto"}},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,cG9zdC0y","detail":"auto"}}]}],"media_resolution":"MEDIA_RESOLUTION_MEDIUM","provider":{"only":["google-vertex/global"],"allow_fallbacks":false,"require_parameters":true,"data_collection":"deny","zdr":true},"usage":{"include":true},"response_format":{"type":"json_schema","json_schema":{"name":"analysis","strict":true,"schema":{"type":"object","properties":{"value":{"type":"string"}},"required":["value"],"additionalProperties":false}}},"reasoning":{"effort":"high","exclude":true},"max_tokens":8192}';
    const UNFLAGGED_VERTEX_PARTS = [
        { text: 'prompt' },
        { inlineData: { mimeType: 'image/jpeg', data: 'cHJvZmlsZQ==' } },
        { inlineData: { mimeType: 'image/jpeg', data: 'cG9zdC0x' } },
        { inlineData: { mimeType: 'image/jpeg', data: 'cG9zdC0y' } },
    ];

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.tokenUsageInsert.mockResolvedValue({ error: null });
        vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
        vi.stubEnv('VERTEX_AI_COST_OPTIMIZED', 'false');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function featureCall(
        imageMediaResolutions?: readonly ('LOW' | 'MEDIUM' | 'HIGH' | null)[],
        overrides: Record<string, unknown> = {},
    ) {
        const audit = stageAuditOptions();
        const operation = withVertexDispatchAuthorization(async () => true, () => analyzeWithGemini('prompt', images, {
            ...audit,
            schema: responseSchema,
            stage: 'featureAnalysis',
            aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION,
            promptVersion: 'feature-analysis-v5',
            schemaVersion: 3,
            ...(imageMediaResolutions ? { imageMediaResolutions } : {}),
            ...overrides,
        }));
        return { audit, operation };
    }

    function monogptFetch() {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
            model: 'google/gemini-3.7-flash', provider: 'Google',
            choices: [{ finish_reason: 'stop', message: { content: '{"value":"ok"}' } }],
            usage: { prompt_tokens: 23, completion_tokens: 11, total_tokens: 34, cost: 0.005 },
        }));
        vi.stubGlobal('fetch', fetch);
        return fetch;
    }

    it('keeps the profile image at the request detail and sends later MonoGPT images at low', async () => {
        const fetch = monogptFetch();
        const unflagged = featureCall();
        await expect(unflagged.operation).resolves.toEqual({ value: 'ok' });
        const flagged = featureCall(feedLow, { promptVersion: 'feature-analysis-v5-feed-low-v1' });
        await expect(flagged.operation).resolves.toEqual({ value: 'ok' });

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch.mock.calls[0]![1]!.body).toBe(UNFLAGGED_MONOGPT_BODY);
        const body = JSON.parse(fetch.mock.calls[1]![1]!.body as string);
        expect(body.messages[0].content.map((part: { image_url?: { detail: string } }) => part.image_url?.detail))
            .toEqual([undefined, 'auto', 'low', 'low']);
        // Only the image details differ from the unflagged body.
        const detailsCleared = (value: string) => value.replaceAll('"detail":"low"', '"detail":"auto"');
        expect(detailsCleared(fetch.mock.calls[1]![1]!.body as string)).toBe(UNFLAGGED_MONOGPT_BODY);
        // The ledger still records the request-level resolution and the prompt version.
        expect(flagged.audit.onBeforeAttempt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            mediaResolution: 'MEDIUM', mediaCount: 3, promptVersion: 'feature-analysis-v5-feed-low-v1',
            thinkingLevel: 'HIGH',
        }));
    });

    it('sends a per-part LOW level on Vertex only for images after the first', async () => {
        mocks.generateContent.mockResolvedValue(successfulResponse());
        await expect(featureCall().operation).resolves.toEqual({ value: 'ok' });
        await expect(featureCall(feedLow).operation).resolves.toEqual({ value: 'ok' });

        const [unflagged, flagged] = mocks.generateContent.mock.calls.map(([request]) => request);
        expect(unflagged.contents).toEqual([{ role: 'user', parts: UNFLAGGED_VERTEX_PARTS }]);
        expect(unflagged.config.mediaResolution).toBe('MEDIA_RESOLUTION_MEDIUM');
        expect(flagged.contents[0].parts).toEqual([
            UNFLAGGED_VERTEX_PARTS[0],
            UNFLAGGED_VERTEX_PARTS[1],
            { ...UNFLAGGED_VERTEX_PARTS[2], mediaResolution: { level: 'MEDIA_RESOLUTION_LOW' } },
            { ...UNFLAGGED_VERTEX_PARTS[3], mediaResolution: { level: 'MEDIA_RESOLUTION_LOW' } },
        ]);
        expect(flagged.config).toEqual(unflagged.config);
        expect(Object.keys(flagged.contents[0].parts[1])).toEqual(['inlineData']);
    });

    it('keeps the per-part levels on the Vertex fallback after a MonoGPT refusal and never reaches OpenAI', async () => {
        vi.stubEnv('ANALYSIS_GEMINI_PROVIDER', 'monogpt');
        vi.stubEnv('ANALYSIS_MONOGPT_OPENROUTER_KEY', 'sk-or-v1-test-placeholder');
        vi.stubEnv('CHERRY_OPENAI_API_KEY', 'sk-test-placeholder');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const fetch = vi.fn<typeof globalThis.fetch>()
            .mockResolvedValue(Response.json({ error: { code: 429 } }, { status: 429 }));
        vi.stubGlobal('fetch', fetch);
        mocks.generateContent.mockRejectedValueOnce(new ApiError({ message: 'busy', status: 429 }));

        await expect(featureCall(feedLow, { maxAttempts: 1 }).operation)
            .rejects.toMatchObject({ name: 'RetryableGeminiRateLimitError' });
        expect(fetch).toHaveBeenCalledOnce();
        expect(String(fetch.mock.calls[0]![0])).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(mocks.generateContent.mock.calls[0]![0].contents[0].parts.map(
            (part: { mediaResolution?: { level: string } }) => part.mediaResolution?.level ?? null,
        )).toEqual([null, null, 'MEDIA_RESOLUTION_LOW', 'MEDIA_RESOLUTION_LOW']);
    });

    it.each([
        ['a length that differs from the images', { imageMediaResolutions: [null, 'LOW'] }],
        ['an unknown resolution', { imageMediaResolutions: [null, 'LOW', 'ULTRA'] }],
        ['a per-image MEDIUM', { imageMediaResolutions: [null, 'MEDIUM', 'LOW'] }],
        ['a per-image HIGH', { imageMediaResolutions: ['HIGH', 'LOW', 'LOW'] }],
        ['another stage', { stage: 'genderResolution', imageMediaResolutions: feedLow }],
        ['another policy', { aiStagePolicyVersion: AI_STAGE_POLICY_V212_VERSION, imageMediaResolutions: feedLow }],
        ['a stateless replay', { replayCapability: issueReplayStatelessCapability(), imageMediaResolutions: feedLow }],
    ] as const)('refuses per-image resolutions with %s before any dispatch', async (_case, overrides) => {
        mocks.generateContent.mockResolvedValue(successfulResponse());
        const { audit, operation } = featureCall(undefined, overrides);
        await expect(operation).rejects.toThrow(/imageMediaResolutions is restricted/);
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });

    it('refuses per-image resolutions on a stage that may fall back to OpenAI', async () => {
        expect(ANALYSIS_OPENAI_FALLBACK_STAGES.has('featureAnalysis')).toBe(false);
        // A future change that lets featureAnalysis fall back to OpenAI must fail closed here.
        vi.spyOn(ANALYSIS_OPENAI_FALLBACK_STAGES, 'has').mockReturnValue(true);
        const { audit, operation } = featureCall(feedLow);
        await expect(operation).rejects.toThrow(/imageMediaResolutions is restricted/);
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });

    it.each([
        ['MEDIUM', 'MEDIA_RESOLUTION_MEDIUM', 'auto'],
        ['LOW', undefined, 'low'],
        ['HIGH', undefined, 'high'],
        [null, undefined, 'auto'],
    ] as const)('sends a %s MonoGPT request with the matching request-level resolution and image detail', async (
        mediaResolution, requestLevel, detail,
    ) => {
        const fetch = monogptFetch();
        await generateWithMonogpt({
            apiKey: 'sk-or-v1-test-placeholder', model: 'gemini-3.7-flash', prompt: 'prompt', images, mediaResolution,
        });
        const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string);
        expect(body.media_resolution).toBe(requestLevel);
        expect(body.messages[0].content.slice(1).map((part: { image_url: { detail: string } }) => part.image_url.detail))
            .toEqual([detail, detail, detail]);
    });

    it('keeps the MEDIUM request level when later images are pinned low', async () => {
        const fetch = monogptFetch();
        await generateWithMonogpt({
            apiKey: 'sk-or-v1-test-placeholder', model: 'gemini-3.7-flash', prompt: 'prompt', images,
            mediaResolution: 'MEDIUM', imageMediaResolutions: feedLow,
        });
        const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string);
        // OpenRouter: an image's 'low' overrides the request level, 'auto' follows it.
        expect(body.media_resolution).toBe('MEDIA_RESOLUTION_MEDIUM');
        expect(body.messages[0].content.slice(1).map((part: { image_url: { detail: string } }) => part.image_url.detail))
            .toEqual(['auto', 'low', 'low']);
    });

    it('sends no request-level resolution on a text-only MEDIUM request', async () => {
        const fetch = monogptFetch();
        await generateWithMonogpt({
            apiKey: 'sk-or-v1-test-placeholder', model: 'gemini-3.7-flash', prompt: 'prompt', images: [],
            mediaResolution: 'MEDIUM',
        });
        expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).not.toHaveProperty('media_resolution');
    });

    it('refuses a per-image MEDIUM under another request level', async () => {
        const fetch = monogptFetch();
        await expect(generateWithMonogpt({
            apiKey: 'sk-or-v1-test-placeholder', model: 'gemini-3.7-flash', prompt: 'prompt', images,
            mediaResolution: 'HIGH', imageMediaResolutions: [null, 'MEDIUM', 'LOW'],
        })).rejects.toThrow('MONOGPT_IMAGE_MEDIUM_REQUIRES_MEDIUM_REQUEST');
        expect(fetch).not.toHaveBeenCalled();
    });

    it('refuses a MonoGPT request whose per-image list does not match its images', async () => {
        await expect(generateWithMonogpt({
            apiKey: 'sk-or-v1-test-placeholder', model: 'gemini-3.7-flash', prompt: 'prompt',
            images, imageMediaResolutions: [null, 'LOW'],
        })).rejects.toThrow('MONOGPT_IMAGE_MEDIA_RESOLUTIONS_MISMATCH');
    });
});

describe('analyzeWithGemini stage request policy', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.tokenUsageInsert.mockResolvedValue({ error: null });
        mocks.generateContent.mockResolvedValue(successfulResponse());
        vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
        vi.stubEnv('VERTEX_AI_COST_OPTIMIZED', 'true');
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    function undispatchedBudgetGuard() {
        return {
            reserve: vi.fn().mockRejectedValue(new Error('test: budget must not be reserved')),
            settle: vi.fn(),
            cancel: vi.fn(),
            snapshot: vi.fn(),
        };
    }

    async function expectUnsupportedThinking(options: {
        model?: string;
        stage?: 'genderTriage' | 'featureAnalysis' | 'privateAccountName';
        thinkingLevel?: 'MINIMAL';
    }) {
        const audit = stageAuditOptions();
        const budgetGuard = undispatchedBudgetGuard();
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            aiStagePolicyVersion: AI_STAGE_POLICY_V212_VERSION,
            budgetRoute: 'high_value',
            budgetGuard: budgetGuard as unknown as VertexAiBudgetGuard,
            ...audit,
            ...options,
        })).rejects.toThrow('VERTEX_AI_THINKING_LEVEL_UNSUPPORTED');

        expect(mocks.prepareGoogleApplicationCredentials).not.toHaveBeenCalled();
        expect(budgetGuard.reserve).not.toHaveBeenCalled();
        expect(budgetGuard.settle).not.toHaveBeenCalled();
        expect(budgetGuard.cancel).not.toHaveBeenCalled();
        expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
        expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(mocks.tokenUsageInsert).not.toHaveBeenCalled();
    }

    it.each([
        'gemini-3.7-flash',
        'gemini-3.7-flash-001',
        'publishers/google/models/gemini-3.7-flash-001',
        'projects/test-project/locations/global/publishers/google/models/gemini-3.7-flash',
    ])('rejects explicit MINIMAL for %s before credential, budget, audit, or SDK work', async model => {
        await expectUnsupportedThinking({ model, stage: 'featureAnalysis', thinkingLevel: 'MINIMAL' });
    });

    it.each(['genderTriage', 'privateAccountName'] as const)(
        'rejects inherited MINIMAL when the %s model is overridden to 3.7',
        async stage => {
            await expectUnsupportedThinking({ model: 'gemini-3.7-flash', stage });
        },
    );

    it('rejects cost-optimized legacy MINIMAL when the configured model resolves to 3.7', async () => {
        vi.stubEnv('VERTEX_AI_MODEL', 'gemini-3.7-flash');

        await expectUnsupportedThinking({});
    });

    it.each(['LOW', 'MEDIUM', 'HIGH'] as const)(
        'dispatches supported 3.7 %s without changing audit or SDK thinking',
        async thinkingLevel => {
            const audit = stageAuditOptions();
            await expect(analyzeWithGemini('prompt', undefined, {
                schema: responseSchema,
                stage: 'genderTriage',
                model: 'publishers/google/models/gemini-3.7-flash-001',
                thinkingLevel,
                ...audit,
            })).resolves.toEqual({ value: 'ok' });

            expect(audit.onBeforeAttempt).toHaveBeenCalledWith(expect.objectContaining({ thinkingLevel }));
            expect(mocks.generateContent).toHaveBeenCalledOnce();
            expect(mocks.generateContent.mock.calls[0][0]).toMatchObject({
                model: 'publishers/google/models/gemini-3.7-flash-001',
                config: { thinkingConfig: { thinkingLevel: thinkingLevel.toLowerCase() } },
            });
        },
    );

    it('uses one SDK request when resuming a settled narrative at attempt two', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mocks.generateContent.mockRejectedValue(new ApiError({ message: 'provider quota', status: 429 }));
        const audit = stageAuditOptions();

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'highRiskNarrative',
            analysisType: 'v2_high_risk_narrative',
            startingAttempt: 2,
            maxAttempts: 1,
            disableSdkRetries: true,
            ...audit,
        })).rejects.toThrow('AI_RATE_LIMIT_ERROR');

        expect(mocks.generateContent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            config: expect.objectContaining({
                httpOptions: expect.objectContaining({ retryOptions: { attempts: 1 } }),
            }),
        }));
        expect(audit.onBeforeAttempt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempt: 2 }));
        expect(audit.onAttemptTelemetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            attempt: 2, disposition: 'rate_limited',
        }));
    });

    it('resumes a durable stage at the supplied absolute attempt and keeps retries contiguous', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        mocks.generateContent
            .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }))
            .mockResolvedValueOnce(successfulResponse());
        const audit = stageAuditOptions();

        const result = analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            analysisType: 'resumed_gender_triage',
            startingAttempt: 2,
            ...audit,
        });
        await vi.runAllTimersAsync();

        await expect(result).resolves.toEqual({ value: 'ok' });
        expect(audit.onBeforeAttempt.mock.calls.map(call => call[0].attempt))
            .toEqual([2, 3]);
        expect(audit.onBeforeAttempt.mock.calls.map(call => call[0].retryCount))
            .toEqual([1, 2]);
        expect(audit.onAttemptTelemetry.mock.calls.map(call => call[0].attempt))
            .toEqual([2, 3]);
    });

    it.each([
        ['genderTriage', 'gemini-3.1-flash-lite', 'minimal', 'MEDIA_RESOLUTION_LOW', 512, 5],
        ['featureAnalysis', 'gemini-3.1-flash-lite', 'medium', 'MEDIA_RESOLUTION_MEDIUM', 2_048, 11],
        ['highRiskNarrative', 'gemini-3-flash-preview', 'high', 'MEDIA_RESOLUTION_MEDIUM', 4_096, 11],
        ['privateAccountName', 'gemini-3.1-flash-lite', 'minimal', 'MEDIA_RESOLUTION_LOW', 8_192, 0],
    ] as const)(
        'maps the %s policy into the generated SDK request',
        async (stage, model, thinking, resolution, maxOutputTokens, expectedMediaCount) => {
            const images = Array.from({ length: 12 }, (_, index) => `image-${index}`);

            await analyzeWithGemini('sensitive prompt', images, {
                schema: responseSchema,
                stage,
                ...stageAuditOptions(),
            });

            const request = mocks.generateContent.mock.calls[0][0];
            expect(request).toMatchObject({
                model,
                config: {
                    maxOutputTokens,
                    mediaResolution: resolution,
                    thinkingConfig: { thinkingLevel: thinking },
                    responseMimeType: 'application/json',
                    responseJsonSchema: {
                        type: 'object',
                        properties: { value: { type: 'string' } },
                        required: ['value'],
                        additionalProperties: false,
                    },
                },
            });
            const mediaParts = request.contents[0].parts.filter(
                (part: { inlineData?: unknown }) => part.inlineData
            );
            expect(mediaParts).toHaveLength(expectedMediaCount);
        }
    );

    it('uses JSON mode for B-lite and still rejects a response outside the local schema', async () => {
        mocks.generateContent.mockResolvedValueOnce(responseWithText('{"value":42}'));

        await expect(analyzeWithGemini('prompt', undefined, {
            analysisType: 'precheckout_blite',
            schema: responseSchema,
            maxAttempts: 1,
        })).rejects.toThrow('AI_GENERATION_RESPONSE_REJECTED');
        expect(mocks.generateContent.mock.calls[0][0].config).toMatchObject({
            responseMimeType: 'application/json',
        });
        expect(mocks.generateContent.mock.calls[0][0].config).not.toHaveProperty('responseJsonSchema');
    });

    it('proves the V2 transport uses inline contents and never sends cachedContent', async () => {
        await analyzeWithGemini('inline-only prompt', ['image'], {
            schema: responseSchema,
            stage: 'featureAnalysis',
            ...stageAuditOptions(),
        });

        const request = mocks.generateContent.mock.calls[0][0] as {
            contents?: Array<{ parts?: Array<Record<string, unknown>> }>;
            config?: Record<string, unknown>;
            cachedContent?: unknown;
        };
        expect(request.contents).toHaveLength(1);
        expect(request.contents?.[0]?.parts).toEqual(expect.arrayContaining([
            expect.objectContaining({ text: 'inline-only prompt' }),
        ]));
        expect(request).not.toHaveProperty('cachedContent');
        expect(request.config).not.toHaveProperty('cachedContent');
    });

    it('admits only the bounded v2.9 two-account gender microbatch media override', async () => {
        const images = Array.from({ length: 11 }, (_, index) => `image-${index}`);
        await analyzeWithGemini('prompt', images, {
            schema: responseSchema,
            stage: 'genderTriage',
            aiStagePolicyVersion: 'ai-stage-policy-v2.9',
            maxImages: 10,
            ...stageAuditOptions(),
        });

        const request = mocks.generateContent.mock.calls[0][0];
        expect(request.config).toMatchObject({ maxOutputTokens: 1_024 });
        expect(request.contents[0].parts.filter(
            (part: { inlineData?: unknown }) => part.inlineData
        )).toHaveLength(10);
        await expect(analyzeWithGemini('prompt', images, {
            schema: responseSchema,
            stage: 'genderTriage',
            aiStagePolicyVersion: 'ai-stage-policy-v2.9',
            maxImages: 11,
            ...stageAuditOptions(),
        })).rejects.toThrow('maxImages override is restricted to bounded v2.9 gender batches');
    });

    it('allows explicit model, thinking, resolution, and output overrides without cost-mode coupling', async () => {
        await analyzeWithGemini('prompt', ['image'], {
            schema: responseSchema,
            stage: 'featureAnalysis',
            model: 'gemini-3-flash-preview',
            thinkingLevel: 'LOW',
            mediaResolution: 'HIGH',
            maxOutputTokens: 777,
            ...stageAuditOptions(),
        });

        expect(mocks.generateContent).toHaveBeenCalledWith(expect.objectContaining({
            model: 'gemini-3-flash-preview',
            config: expect.objectContaining({
                maxOutputTokens: 777,
                mediaResolution: 'MEDIA_RESOLUTION_HIGH',
                thinkingConfig: { thinkingLevel: 'low' },
            }),
        }));
    });

    it('allows a staged caller to bind a distinct prompt and schema version while reusing its stage', async () => {
        const audit = stageAuditOptions();
        const onTelemetry = vi.fn();
        await analyzeWithGemini('name-only prompt', [], {
            schema: responseSchema,
            stage: 'genderTriage',
            aiStagePolicyVersion: 'ai-stage-policy-v2.11',
            promptVersion: 'gender-name-only-v1',
            schemaVersion: 1,
            maxOutputTokens: 4_096,
            ...audit,
            onTelemetry,
        });

        expect(audit.onBeforeAttempt).toHaveBeenCalledWith(expect.objectContaining({
            promptVersion: 'gender-name-only-v1',
            schemaVersion: 1,
            mediaCount: 0,
            maxOutputTokens: 4_096,
        }));
        expect(onTelemetry).toHaveBeenCalledWith(expect.objectContaining({
            promptVersion: 'gender-name-only-v1',
            schemaVersion: 1,
            mediaCount: 0,
            maxOutputTokens: 4_096,
        }));
    });

    it('composes one explicit field with unrelated V1 cost-optimized defaults', async () => {
        await analyzeWithGemini('prompt', Array.from({ length: 11 }, () => 'image'), {
            schema: responseSchema,
            thinkingLevel: 'HIGH',
            skipTokenLog: true,
        });

        const request = mocks.generateContent.mock.calls[0][0];
        expect(request.model).toBe('gemini-3.1-flash-lite');
        expect(request.config).toMatchObject({
            thinkingConfig: { thinkingLevel: 'high' },
            mediaResolution: 'MEDIA_RESOLUTION_LOW',
            maxOutputTokens: 1_024,
        });
        expect(request.contents[0].parts).toHaveLength(4);
    });

    it('emits non-PII stage telemetry with model policy, media, latency, tokens, and cost', async () => {
        const onTelemetry = vi.fn();
        const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

        await analyzeWithGemini('do-not-leak-this-prompt', ['image-1', 'image-2'], {
            schema: responseSchema,
            stage: 'featureAnalysis',
            analysisType: 'feature_analysis',
            ...stageAuditOptions(),
            onTelemetry,
        });

        expect(onTelemetry).toHaveBeenCalledWith({
            tokenUsage: {
                promptTokens: 10,
                completionTokens: 4,
                totalTokens: 14,
                thinkingTokens: 0,
            },
            usageComplete: true,
            usageMetadataStatus: 'complete',
            modelName: 'gemini-3.1-flash-lite',
            location: 'global',
            stage: 'featureAnalysis',
            thinkingLevel: 'MEDIUM',
            mediaCount: 2,
            mediaResolution: 'MEDIUM',
            promptVersion: 'feature-analysis-v3',
            schemaVersion: 3,
            maxOutputTokens: 2_048,
            latencyMs: expect.any(Number),
            estimatedCostUsd: expect.any(Number),
        });
        expect(JSON.stringify(onTelemetry.mock.calls[0][0])).not.toContain('do-not-leak');
        expect(JSON.stringify(consoleLog.mock.calls)).not.toContain('do-not-leak');
    });

    it('preserves the legacy cost-optimized defaults when no stage options are supplied', async () => {
        await analyzeWithGemini('prompt', ['one', 'two', 'three', 'four'], {
            schema: responseSchema,
            skipTokenLog: true,
        });

        const request = mocks.generateContent.mock.calls[0][0];
        expect(request.model).toBe('gemini-3.1-flash-lite');
        expect(request.config).toMatchObject({
            maxOutputTokens: 1_024,
            mediaResolution: 'MEDIA_RESOLUTION_LOW',
            thinkingConfig: { thinkingLevel: 'minimal' },
        });
        expect(request.contents[0].parts).toHaveLength(4);
    });

    it('requires an auditable stage identity and forbids bypassing durable stage logs', async () => {
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
        })).rejects.toThrow('valid request UUID and durable attempt callbacks');

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            requestId: 'not-a-uuid',
            onBeforeAttempt: vi.fn(),
            onAttemptTelemetry: vi.fn(),
        })).rejects.toThrow('valid request UUID and durable attempt callbacks');

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            ...stageAuditOptions(),
            skipTokenLog: true,
        })).rejects.toThrow('cannot skip durable token logging');
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });

    it('rejects forged or legacy boolean stateless replay bypasses', async () => {
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            ...stageAuditOptions(),
            skipTokenLog: true,
            replayCapability: {} as never,
        })).rejects.toThrow('Gemini replay capability is invalid');

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            ...stageAuditOptions(),
            skipTokenLog: true,
            statelessReplay: true,
        } as never)).rejects.toThrow('cannot skip durable token logging');
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });

    it('fails closed around both durable stage audit boundaries', async () => {
        const beforeFailure = vi.fn().mockRejectedValue(new Error('database unavailable'));
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            requestId: stageRequestId,
            onBeforeAttempt: beforeFailure,
            onAttemptTelemetry: vi.fn(),
        })).rejects.toThrow('AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR');
        expect(mocks.generateContent).not.toHaveBeenCalled();

        const onBeforeAttempt = vi.fn().mockResolvedValue(undefined);
        const onAttemptTelemetry = vi.fn().mockRejectedValue(new Error('database unavailable'));
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            requestId: stageRequestId,
            onBeforeAttempt,
            onAttemptTelemetry,
        })).rejects.toThrow('AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR');
        expect(mocks.generateContent).toHaveBeenCalledOnce();
        expect(onBeforeAttempt.mock.invocationCallOrder[0])
            .toBeLessThan(mocks.generateContent.mock.invocationCallOrder[0]);
    });

    it('reports only the stage, audit boundary and allowlisted database reason before dispatch', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(analyzeWithGemini('prompt', undefined, {
                schema: responseSchema,
                stage: 'genderTriage',
                requestId: stageRequestId,
                onBeforeAttempt: vi.fn().mockRejectedValue(new Error(
                    'ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR: private diagnostic (40P01).'
                )),
                onAttemptTelemetry: vi.fn(),
            })).rejects.toThrow('AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR');
            expect(warn).toHaveBeenCalledWith(JSON.stringify({
                event: 'gemini_durable_audit_failed', boundary: 'intent', stage: 'genderTriage',
                reason: 'ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR', databaseCode: '40P01',
            }));
            expect(JSON.stringify(warn.mock.calls)).not.toContain('private diagnostic');
            expect(mocks.generateContent).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it.each([
        'ANALYSIS_V2_AI_CAPACITY_PENDING',
        'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
        'ANALYSIS_V2_AI_QUARANTINE_ACTIVE',
    ])('preserves the pre-SDK admission signal %s without usage telemetry', async code => {
        const onAttemptTelemetry = vi.fn();
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            requestId: stageRequestId,
            onBeforeAttempt: vi.fn().mockRejectedValue(new Error(code)),
            onAttemptTelemetry,
        })).rejects.toThrow(code);
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(onAttemptTelemetry).not.toHaveBeenCalled();
    });

    it('preserves a composed pre-dispatch rejection without touching Gemini or emitting duplicate telemetry', async () => {
        const onAttemptTelemetry = vi.fn();
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            requestId: stageRequestId,
            onBeforeAttempt: vi.fn().mockRejectedValue(new GeminiPreDispatchAdmissionError()),
            onAttemptTelemetry,
        })).rejects.toBeInstanceOf(GeminiPreDispatchAdmissionError);
        expect(mocks.generateContent).not.toHaveBeenCalled();
        expect(onAttemptTelemetry).not.toHaveBeenCalled();
    });

    it('durably emits a stage attempt even when SDK usage metadata is missing', async () => {
        const audit = stageAuditOptions();
        mocks.generateContent.mockResolvedValueOnce(responseWithText(
            JSON.stringify({ value: 'ok' }),
            null
        ));

        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderTriage',
            ...audit,
        })).resolves.toEqual({ value: 'ok' });

        expect(audit.onBeforeAttempt).toHaveBeenCalledOnce();
        expect(audit.onAttemptTelemetry).toHaveBeenCalledWith(
            expect.objectContaining({
                disposition: 'success',
                usageMetadataStatus: 'missing',
                tokenUsage: null,
            }),
            { value: 'ok' }
        );
    });

    it('preserves non-optimized V1 model and generation defaults while adding strict JSON output', async () => {
        vi.stubEnv('VERTEX_AI_COST_OPTIMIZED', 'false');
        vi.stubEnv('VERTEX_AI_MODEL', 'gemini-legacy-override');

        await analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            skipTokenLog: true,
        });

        expect(mocks.generateContent).toHaveBeenCalledWith({
            model: 'gemini-legacy-override',
            contents: expect.any(Array),
            config: {
                responseMimeType: 'application/json',
                responseJsonSchema: expect.objectContaining({
                    type: 'object',
                    additionalProperties: false,
                }),
                httpOptions: { timeout: 210_000 },
            },
        });
    });
});

describe('Gemini response JSON Schema mapping', () => {
    it('keeps strict structure, converts literals, and removes unsupported schema keywords', () => {
        const schema = z.object({
            kind: z.literal('ok'),
            id: z.string().regex(/^[a-z]+$/).min(2).max(12),
        }).strict();

        const mapped = zodToGeminiResponseJsonSchema(schema);

        expect(mapped).toEqual({
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['ok'] },
                id: { type: 'string' },
            },
            required: ['kind', 'id'],
            additionalProperties: false,
        });
        expect(JSON.stringify(mapped)).not.toContain('$schema');
        expect(JSON.stringify(mapped)).not.toContain('pattern');
    });

    it('maps the model wire input for transforms and uses supported tuple prefix items', () => {
        const schema = z.object({
            transformed: z.string().transform(value => value.length),
            lines: z.tuple([z.string(), z.string()]),
        }).strict();

        expect(zodToGeminiResponseJsonSchema(schema)).toEqual({
            type: 'object',
            properties: {
                transformed: { type: 'string' },
                lines: {
                    type: 'array',
                    prefixItems: [{ type: 'string' }, { type: 'string' }],
                },
            },
            required: ['transformed', 'lines'],
            additionalProperties: false,
        });
    });

    it('maps every existing V1 response schema without weakening runtime validation', () => {
        const schemas: ZodType[] = [
            appearanceAnalysisResponseSchema,
            combinedAnalysisResponseSchema,
            exposureAnalysisResponseSchema,
            genderAnalysisResponseSchema,
            intimacyAnalysisResponseSchema,
            photogenicAnalysisResponseSchema,
            deepRiskNarrativeResponseSchema,
            createPrivateNameBatchResponseSchema(['expected-id']),
        ];

        for (const schema of schemas) {
            expect(zodToGeminiResponseJsonSchema(schema)).toEqual(expect.any(Object));
        }
        expect(() => deepRiskNarrativeResponseSchema.parse({ lines: ['invalid', 'invalid'] }))
            .toThrow();
    });

    it('keeps large private-name batch cardinality out of the Vertex response schema', () => {
        const expectedIds = Array.from({ length: 100 }, (_, index) => `account-${index}`);
        const schema = createPrivateNameBatchResponseSchema(expectedIds);
        const mapped = zodToGeminiResponseJsonSchema(schema);

        expect(mapped).not.toHaveProperty('minItems');
        expect(mapped).not.toHaveProperty('maxItems');
        expect(() => schema.parse([])).toThrow('exact input count');
    });
});

describe('analyzeWithGemini process concurrency', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.reserveDevAttempt.mockReset();
        mocks.settleDevAttempt.mockReset().mockResolvedValue(undefined);
        mocks.releaseUnusedDevAttempt.mockReset().mockImplementation(reservation => mocks.settleDevAttempt(reservation, 0));
        mocks.tokenUsageInsert.mockResolvedValue({ error: null });
        vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
        vi.stubEnv('VERTEX_AI_COST_OPTIMIZED', 'false');
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    function deferredGenerations() {
        const releases: Array<() => void> = [];
        let active = 0;
        let maximumActive = 0;
        mocks.generateContent.mockImplementation(() => new Promise(resolve => {
            active++;
            maximumActive = Math.max(maximumActive, active);
            releases.push(() => {
                active--;
                resolve(successfulResponse());
            });
        }));
        return {
            releases,
            maximumActive: () => maximumActive,
        };
    }

    it('serves an earlier signed four-slot SDK waiter before a later five-slot waiter', async () => {
        const env = { NODE_ENV: 'production', K_SERVICE: 'analysis-paid-worker', ANALYSIS_WORKLOAD_ROLE: 'paid',
            ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true', PAID_STANDARD_VERTEX_CAPACITY_MODE: 'expanded128', PAID_STANDARD_PROCESS_FEATURE_SLOTS: '5' };
        for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
        const held = deferredGenerations();
        const job = { requestId: stageRequestId, jobKey: 'track:profile-ai:batch:0', claimToken: 'fixture-claim',
            handlerDeadlineAtMs: performance.now() + 300_000 };
        const start = (prompt: string, limit: string) => withPaidStandardCapacityJob(job, async () => true,
            () => analyzeWithGemini(prompt, undefined, { schema: responseSchema, ...stageAuditOptions(),
                stage: 'featureAnalysis', aiStagePolicyVersion: 'ai-stage-policy-v2.11' }),
            { ...env, PAID_STANDARD_PROCESS_FEATURE_SLOTS: limit });
        const active = Array.from({ length: 4 }, () => start('four', '4'));
        await vi.waitFor(() => expect(held.releases).toHaveLength(4));
        active.push(start('fifth', '5'));
        await vi.waitFor(() => expect(held.releases).toHaveLength(5));
        active.push(start('older-four', '4'));
        await vi.waitFor(() => expect(getGeminiGenerationLimiter().featureMix.expandedInterest).toBe(6));
        active.push(start('later-five', '5'));
        await vi.waitFor(() => expect(getGeminiGenerationLimiter().featureMix.expandedInterest).toBe(7));
        held.releases.shift()!();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(mocks.generateContent).toHaveBeenCalledTimes(5);
        held.releases.shift()!();
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(7));
        expect(mocks.generateContent.mock.calls.slice(5).map(([input]) => input.contents[0].parts[0].text))
            .toEqual(['older-four', 'later-five']);
        held.releases.splice(0).forEach(release => release());
        await Promise.all(active);
        expect(held.maximumActive()).toBe(5);
    });

    it('shares the fourth signed feature permit across policy versions and preserves legacy-only capacity', async () => {
        for (const [key, value] of Object.entries({
            NODE_ENV: 'production', K_SERVICE: 'analysis-paid-worker', ANALYSIS_WORKLOAD_ROLE: 'paid',
            ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true', PAID_STANDARD_VERTEX_CAPACITY_MODE: 'expanded128',
            PAID_STANDARD_PROCESS_FEATURE_SLOTS: '4',
        })) vi.stubEnv(key, value);
        const held = deferredGenerations();
        const active: Promise<unknown>[] = [];
        const job = { requestId: stageRequestId, jobKey: 'track:profile-ai:batch:0', claimToken: 'fixture-claim' };
        const options = { schema: responseSchema, stage: 'featureAnalysis' as const, ...stageAuditOptions() };
        const start = (version: 'ai-stage-policy-v2.6' | 'ai-stage-policy-v2.10' | 'ai-stage-policy-v2.11', signed = false) =>
            withPaidStandardCapacityJob(job, async () => signed, () => analyzeWithGemini('prompt', undefined,
                { ...options, aiStagePolicyVersion: version }));
        const waitForCount = (n: number) => vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(n));
        for (let i = 0; i < 3; i++) active.push(start('ai-stage-policy-v2.11'));
        await waitForCount(3);
        await expect(start('ai-stage-policy-v2.11')).rejects.toThrow('ANALYSIS_V2_AI_CAPACITY_PENDING');
        active.push(start('ai-stage-policy-v2.11', true));
        await waitForCount(4);
        await expect(start('ai-stage-policy-v2.11', true)).rejects.toThrow('ANALYSIS_V2_AI_CAPACITY_PENDING');
        await expect(start('ai-stage-policy-v2.10', true)).rejects.toThrow('ANALYSIS_V2_AI_CAPACITY_PENDING');
        // The older policy waits in FIFO order. A fifth call cannot jump the queue or
        // open a separate per-policy pool while the paid permit is active.
        active.push(start('ai-stage-policy-v2.6'));
        await new Promise<void>(resolve => setImmediate(resolve));
        await waitForCount(4);
        held.releases.shift()!();
        await waitForCount(5);
        expect(held.maximumActive()).toBe(4);
        held.releases.splice(0).forEach(release => release());
        await Promise.all(active);
        active.length = 0;
        for (let i = 0; i < 8; i++) active.push(start('ai-stage-policy-v2.6'));
        await waitForCount(13);
        expect(held.maximumActive()).toBe(8);
        held.releases.splice(0).forEach(release => release());
        await Promise.all(active);
    });

    it('serves a signed feature from a saturated legacy pool before later arrivals without a waiting charge', async () => {
        for (const [key, value] of Object.entries({
            NODE_ENV: 'production', K_SERVICE: 'analysis-paid-worker', ANALYSIS_WORKLOAD_ROLE: 'paid',
            ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true', PAID_STANDARD_VERTEX_CAPACITY_MODE: 'expanded128',
            PAID_STANDARD_PROCESS_FEATURE_SLOTS: '4',
        })) vi.stubEnv(key, value);
        const held = deferredGenerations();
        const budget = new InMemoryVertexAiBudgetStore();
        const reserve = vi.spyOn(budget, 'reserve');
        const audit = stageAuditOptions();
        const job = { requestId: stageRequestId, jobKey: 'track:profile-ai:batch:0', claimToken: 'fixture-claim',
            handlerDeadlineAtMs: performance.now() + 300_000 };
        const legacy = () => analyzeWithGemini('old', undefined, { ...stageAuditOptions(), schema: responseSchema,
            stage: 'featureAnalysis', aiStagePolicyVersion: 'ai-stage-policy-v2.6' });
        const paid = (abortSignal?: AbortSignal, deadline = job.handlerDeadlineAtMs) =>
            withPaidStandardCapacityJob({ ...job, handlerDeadlineAtMs: deadline }, async () => true,
                () => analyzeWithGemini('signed', undefined, { ...audit, schema: responseSchema,
                    stage: 'featureAnalysis', aiStagePolicyVersion: 'ai-stage-policy-v2.11', abortSignal, budgetGuard: budget }));
        const legacyCalls = Array.from({ length: 8 }, legacy);
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(8));
        const aborted = new AbortController();
        const cancelled = expect(paid(aborted.signal)).rejects.toThrow('AI_GENERATION_DEADLINE_EXCEEDED');
        await new Promise<void>(resolve => setImmediate(resolve));
        aborted.abort();
        await cancelled;
        await expect(paid(undefined, performance.now() + 120_000)).rejects.toThrow('ANALYSIS_V2_AI_DEADLINE_TOO_SHORT');
        const signed = paid();
        await new Promise<void>(resolve => setImmediate(resolve));
        legacyCalls.push(...Array.from({ length: 4 }, legacy));
        for (let i = 0; i < 4; i++) {
            held.releases.shift()!();
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(reserve).not.toHaveBeenCalled();
            expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
            expect(mocks.generateContent).toHaveBeenCalledTimes(8);
        }
        held.releases.shift()!();
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(9));
        expect(reserve).toHaveBeenCalledOnce();
        expect(audit.onBeforeAttempt).toHaveBeenCalledOnce();
        expect(mocks.generateContent.mock.calls.at(-1)?.[0].contents[0].parts[0].text).toBe('signed');
        held.releases.splice(0).forEach(release => release());
        await signed;
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(13));
        held.releases.splice(0).forEach(release => release());
        await Promise.all(legacyCalls);
        const state = getGeminiGenerationLimiter().featureMix;
        expect(state.expandedInterest).toBe(0);
        const free = Array.from({ length: 8 }, () => state.slots.tryAcquire());
        expect(free.every(release => typeof release === 'function')).toBe(true);
        free.forEach(release => release?.());
    });

    it('uses the normal feature and shared generation limits for Dev owner-start Standard', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.stubEnv('DEV_LIVE_ANALYSIS_MODE', 'owner_start');
        const approval = { planId: 'standard', expiresAt: null };
        mocks.requireDevApproval.mockReturnValue(approval);
        mocks.reserveDevAttempt.mockResolvedValue({ reservationId: 'synthetic-reservation' });

        const deferred = deferredGenerations();
        const audit = stageAuditOptions();
        const start = (stage: 'featureAnalysis' | 'genderTriage') => analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage,
            aiStagePolicyVersion: 'ai-stage-policy-v2.11',
            ...audit,
        });
        const active: Array<ReturnType<typeof start>> = [];
        const begin = async (stage: 'featureAnalysis' | 'genderTriage') => {
            // Stage each import of the mocked budget module, then hold every SDK call open.
            active.push(start(stage));
            await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(active.length));
        };
        for (let i = 0; i < 3; i++) await begin('featureAnalysis');
        await expect(start('featureAnalysis')).rejects.toThrow('ANALYSIS_V2_AI_CAPACITY_PENDING');
        expect(mocks.reserveDevAttempt).toHaveBeenCalledTimes(3);

        for (let i = 0; i < 5; i++) await begin('genderTriage');
        await expect(start('genderTriage')).rejects.toThrow('ANALYSIS_V2_AI_CAPACITY_PENDING');
        expect(deferred.maximumActive()).toBe(8);
        expect(mocks.reserveDevAttempt).toHaveBeenCalledTimes(8);
        expect(audit.onBeforeAttempt).toHaveBeenCalledTimes(8);
        expect(mocks.settleDevAttempt).not.toHaveBeenCalled();

        deferred.releases.splice(0).forEach(release => release());
        await expect(Promise.all(active)).resolves.toHaveLength(8);
        expect(mocks.settleDevAttempt).toHaveBeenCalledTimes(8);
    });

    it.each([
        ['paid', 'basic', '2026-11-21T06:00:00.000Z', 'owner_start'],
        ['paid', 'basic', '2026-11-21T06:00:00.000Z', undefined],
        ['paid', 'standard', '2026-11-21T06:00:00.000Z', 'owner_start'],
        ['preflight', 'standard', null, 'owner_start'],
    ] as const)('serializes Dev %s %s with expiry %s in mode %s', async (role, planId, expiresAt, mode) => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', role);
        vi.stubEnv('DEV_LIVE_ANALYSIS_MODE', mode);
        mocks.requireDevApproval.mockReturnValue({ planId, expiresAt });
        mocks.reserveDevAttempt.mockResolvedValue({ reservationId: 'synthetic-reservation' });

        const deferred = deferredGenerations();
        const options = {
            schema: responseSchema,
            stage: 'genderTriage' as const,
            aiStagePolicyVersion: 'ai-stage-policy-v2.11' as const,
            ...stageAuditOptions(),
        };
        const first = analyzeWithGemini('prompt', undefined, options);
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(1));
        const second = analyzeWithGemini('prompt', undefined, options);
        await vi.waitFor(() => expect(mocks.requireDevApproval).toHaveBeenCalledTimes(2));
        expect(mocks.reserveDevAttempt).toHaveBeenCalledTimes(1);
        deferred.releases.shift()?.();
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(2));
        deferred.releases.shift()?.();
        await Promise.all([first, second]);
        expect(deferred.maximumActive()).toBe(1);
    });

    it('does not start audit or Vertex work for a parallel Dev Standard reservation that exceeds the cap', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.stubEnv('DEV_LIVE_ANALYSIS_MODE', 'owner_start');
        mocks.requireDevApproval.mockReturnValue({ planId: 'standard', expiresAt: null });

        const limit = 18_000_000;
        const reservationMicros = 153_875;
        // Simulate charges and reservations already committed by other workers.
        let committed = 8_200_000 + 62 * reservationMicros;
        const reservation = { reservationId: 'synthetic-reservation' };
        mocks.reserveDevAttempt.mockImplementation(async () => {
            if (committed + reservationMicros > limit) throw new Error('DEV_LIVE_BUDGET_EXCEEDED');
            committed += reservationMicros;
            return reservation;
        });
        mocks.settleDevAttempt.mockImplementation(async (_reservation: unknown, actual: number) => {
            committed += Math.ceil(actual * 1_000_000) - reservationMicros;
        });

        const deferred = deferredGenerations();
        const audit = stageAuditOptions();
        const options = {
            schema: responseSchema,
            stage: 'featureAnalysis' as const,
            aiStagePolicyVersion: 'ai-stage-policy-v2.11' as const,
            ...audit,
        };
        const first = analyzeWithGemini('prompt', undefined, options);
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(1));
        await expect(analyzeWithGemini('prompt', undefined, options)).rejects.toThrow('DEV_LIVE_BUDGET_EXCEEDED');
        expect(committed).toBeLessThan(limit);
        expect(mocks.generateContent).toHaveBeenCalledTimes(1);
        expect(audit.onBeforeAttempt).toHaveBeenCalledTimes(1);
        expect(mocks.settleDevAttempt).not.toHaveBeenCalled();
        deferred.releases.shift()?.();
        await expect(first).resolves.toEqual({ value: 'ok' });
        expect(mocks.settleDevAttempt).toHaveBeenCalledExactlyOnceWith(reservation, expect.any(Number));
    });

    it('caps all process-shared generations at eight', async () => {
        const deferred = deferredGenerations();
        const calls = Array.from({ length: 12 }, () => analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            skipTokenLog: true,
        }));

        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(8));
        expect(deferred.maximumActive()).toBe(8);
        deferred.releases.splice(0, 8).forEach(release => release());
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(12));
        deferred.releases.splice(0).forEach(release => release());

        await expect(Promise.all(calls)).resolves.toHaveLength(12);
        expect(deferred.maximumActive()).toBe(8);
    });

    it('applies the lower high-risk narrative cap of three', async () => {
        const deferred = deferredGenerations();
        const calls = Array.from({ length: 5 }, () => analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'highRiskNarrative',
            ...stageAuditOptions(),
        }));

        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(3));
        expect(deferred.maximumActive()).toBe(3);
        deferred.releases.splice(0, 3).forEach(release => release());
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(5));
        deferred.releases.splice(0).forEach(release => release());

        await expect(Promise.all(calls)).resolves.toHaveLength(5);
        expect(deferred.maximumActive()).toBe(3);
    });

    it.each([
        ['genderTriage', 4],
        ['featureAnalysis', 4],
        ['privateAccountName', 2],
    ] as const)('enforces the v2.7 %s stage semaphore at %i', async (stage, concurrency) => {
        const deferred = deferredGenerations();
        const options = {
            schema: responseSchema,
            stage,
            aiStagePolicyVersion: 'ai-stage-policy-v2.7' as const,
            ...stageAuditOptions(),
        };
        const calls = Array.from({ length: concurrency + 1 }, () =>
            analyzeWithGemini('prompt', undefined, options)
        );

        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(concurrency));
        expect(deferred.maximumActive()).toBe(concurrency);
        deferred.releases.splice(0, concurrency).forEach(release => release());
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(concurrency + 1));
        deferred.releases.splice(0).forEach(release => release());

        await expect(Promise.all(calls)).resolves.toHaveLength(concurrency + 1);
        expect(deferred.maximumActive()).toBe(concurrency);
    });

    it.each([
        ['genderTriage', 6],
        ['featureAnalysis', 3],
        ['privateAccountName', 2],
    ] as const)(
        'matches the v2.8 scheduler %s cap at %i without hidden queueing',
        async (stage, concurrency) => {
            const deferred = deferredGenerations();
            const options = {
                schema: responseSchema,
                stage,
                aiStagePolicyVersion: 'ai-stage-policy-v2.8' as const,
                ...stageAuditOptions(),
            };
            const active = Array.from({ length: concurrency }, () =>
                analyzeWithGemini('prompt', undefined, options)
            );

            await vi.waitFor(() => (
                expect(mocks.generateContent).toHaveBeenCalledTimes(concurrency)
            ));
            await expect(analyzeWithGemini('prompt', undefined, options))
                .rejects.toThrow('ANALYSIS_V2_AI_CAPACITY_PENDING');
            expect(mocks.generateContent).toHaveBeenCalledTimes(concurrency);
            deferred.releases.splice(0).forEach(release => release());
            await expect(Promise.all(active)).resolves.toHaveLength(concurrency);
            expect(deferred.maximumActive()).toBe(concurrency);
        },
    );

    it('takes both uncontended resolver permits before another local caller can enter', async () => {
        const state = createGeminiGenerationLimiter();
        const holders = Array.from({ length: 7 }, () => state.shared.tryAcquire()!);
        const resolver = acquireResolverGenerationSlots(state, 'ai-stage-policy-v2.11', 1);
        const competing = state.shared.tryAcquire();
        try {
            expect(competing).toBeNull();
        } finally {
            competing?.();
            for (const release of holders) release();
            (await resolver)();
        }
    });

    it('shares one five-second wait across the worker stage and shared slots', async () => {
        vi.useFakeTimers();
        const stage = new AsyncSemaphore(2);
        const shared = new AsyncSemaphore(1);
        const holders = Array.from({ length: 4 }, () => stage.tryAcquire(4)!);
        const releaseShared = shared.tryAcquire()!;
        try {
            const wait = withStandardResolverAdmission(new AbortController().signal, async () => {
                const releaseStage = await acquireResolverPermit(stage, 'worker_stage', 1);
                try {
                    const release = await acquireResolverPermit(shared, 'worker_shared', 1);
                    release();
                } finally {
                    releaseStage();
                }
            });
            const rejected = expect(wait).rejects.toBeInstanceOf(LocalResolverPermitTimeoutError);
            await vi.advanceTimersByTimeAsync(3_000);
            holders.shift()!();
            await vi.advanceTimersByTimeAsync(2_000);
            await rejected;
        } finally {
            releaseShared();
            holders.forEach(release => release());
            vi.useRealTimers();
        }
        expect(stage.tryAcquire()).toEqual(expect.any(Function));
        expect(shared.tryAcquire()).toEqual(expect.any(Function));
    });

    it.each(['ready', 'timeout', 'abort', 'deadline', 'five ready', 'five timeout', 'five abort', 'five deadline', 'hard', 'missing usage', 'later attempt', 'unapproved', 'other operation', 'stateless replay'] as const)(
        'bounds a signed cached-feature resolver before reserve and dispatch (%s)', async scenario => {
            vi.useFakeTimers();
            const policy = 'ai-stage-policy-v2.11' as const;
            const state = getGeminiGenerationLimiter();
            const stage = getStageGenerationSemaphore(state, policy, 'genderResolution');
            const stageHolds = Array.from({ length: 4 }, () => stage.tryAcquire(4)!);
            const sharedHolds = Array.from({ length: 8 }, () => state.shared.tryAcquire()!);
            const controller = new AbortController();
            const audit = stageAuditOptions();
            const budgetGuard = new InMemoryVertexAiBudgetStore();
            const reserve = vi.spyOn(budgetGuard, 'reserve');
            const settle = vi.spyOn(budgetGuard, 'settle');
            const hard = new Error('VERTEX_AI_BUDGET_EXCEEDED:run');
            if (scenario === 'hard') reserve.mockRejectedValueOnce(hard);
            const job = { requestId: stageRequestId, jobKey: 'track:profile-ai:batch:0', claimToken: 'fixture-claim' };
            const five = scenario.startsWith('five ');
            const deadline = scenario === 'deadline' || scenario === 'five deadline';
            const aborted = scenario === 'abort' || scenario === 'five abort';
            const timedOut = scenario === 'timeout' || scenario === 'five timeout';
            const candidate = { ...job, operationKey: 'gender-resolution:local', aiStagePolicyVersion: policy,
                handlerDeadlineAtMs: performance.now() + (deadline ? 234_000 : 300_000) };
            const normal = ['later attempt', 'unapproved', 'other operation', 'stateless replay'].includes(scenario);
            const observations: string[] = [];
            const event = channel('yeosachin.standard.cached-resolver-local');
            const observe = (message: unknown) => { if (typeof message === 'string') observations.push(message); };
            event.subscribe(observe);
            let physicalWaitLeft: number | undefined;
            mocks.generateContent.mockImplementation(async () => {
                physicalWaitLeft = remainingResolverAdmissionWait();
                return scenario === 'missing usage' ? responseWithText('{"value":"ok"}', null) : successfulResponse();
            });
            const run = withPaidStandardCapacityJob(job, async () => scenario !== 'unapproved', () =>
                withStandardResolverAdmission(controller.signal, () => analyzeWithGemini('prompt', undefined, {
                    ...audit, stage: 'genderResolution', aiStagePolicyVersion: policy, schema: responseSchema,
                    budgetGuard, budgetOperationKey: scenario === 'other operation' ? 'different' : candidate.operationKey,
                    ...(scenario === 'stateless replay' ? { replayCapability: issueReplayStatelessCapability() } : {}),
                    abortSignal: controller.signal, startingAttempt: scenario === 'later attempt' ? 2 : 1,
                }), candidate), {
                NODE_ENV: 'production', K_SERVICE: 'analysis-paid-worker', ANALYSIS_WORKLOAD_ROLE: 'paid',
                ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true', PAID_STANDARD_VERTEX_CAPACITY_MODE: 'expanded128',
                PAID_STANDARD_PROCESS_FEATURE_SLOTS: five ? '5' : '4',
            });
            const error = deadline ? 'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT'
                : aborted ? 'AI_GENERATION_DEADLINE_EXCEEDED' : 'ANALYSIS_V2_AI_RESOLVER_CAPACITY_SKIPPED';
            const sends = scenario === 'ready' || scenario === 'five ready' || scenario === 'missing usage';
            const checked = sends ? expect(run).resolves.toEqual({ value: 'ok' }) : scenario === 'hard'
                ? expect(run).rejects.toBe(hard) : expect(run).rejects.toThrow(error);
            try {
                await vi.advanceTimersByTimeAsync(5_000);
                expect(reserve).toHaveBeenCalledTimes(normal ? 1 : 0);
                expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
                expect(mocks.generateContent).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(2_000);
                stageHolds.pop()!();
                await vi.advanceTimersByTimeAsync(1_000);
                if (five && !deadline) {
                    await vi.advanceTimersByTimeAsync(8_000);
                    expect(reserve).not.toHaveBeenCalled();
                    expect(mocks.generateContent).not.toHaveBeenCalled();
                }
                if (aborted) controller.abort();
                if (sends || scenario === 'hard') sharedHolds.pop()!();
                await vi.advanceTimersByTimeAsync(scenario === 'five timeout' ? 14_000 : 7_000);
                await checked;
                const sent = sends ? 1 : 0;
                expect(reserve).toHaveBeenCalledTimes(normal || scenario === 'hard' ? 1 : sent);
                expect(audit.onBeforeAttempt).toHaveBeenCalledTimes(sent);
                expect(audit.onAttemptTelemetry).toHaveBeenCalledTimes(sent);
                expect(mocks.generateContent).toHaveBeenCalledTimes(sent);
                expect(settle).toHaveBeenCalledTimes(sent);
                if (sent) expect(physicalWaitLeft).toBe(0);
                if (scenario === 'missing usage') expect(settle.mock.calls[0][1].actualCostUsd).toBeNull();
                const outcome = aborted ? 'aborted' : timedOut ? 'timeout'
                    : deadline ? 'deadline' : 'after_5s';
                expect(observations).toEqual(normal ? [] : ['entered', outcome]);
            } finally {
                event.unsubscribe(observe);
                controller.abort();
                for (const release of [...stageHolds, ...sharedHolds]) release();
                vi.useRealTimers();
            }
            const free = Array.from({ length: 4 }, () => stage.tryAcquire(4));
            const sharedFree = Array.from({ length: 8 }, () => state.shared.tryAcquire());
            expect([...free, ...sharedFree].every(release => typeof release === 'function')).toBe(true);
            for (const release of [...free, ...sharedFree]) release?.();
        },
    );

    it('cancels a local timeout before durable reservation and settles the same operation once on redelivery', async () => {
        const policy = 'ai-stage-policy-v2.11' as const;
        const stage = getStageGenerationSemaphore(getGeminiGenerationLimiter(), policy, 'genderResolution');
        const holders = Array.from({ length: 4 }, () => stage.tryAcquire(4)!);
        const audit = stageAuditOptions();
        const budgetGuard = new InMemoryVertexAiBudgetStore();
        const reserve = vi.spyOn(budgetGuard, 'reserve');
        const cancel = vi.spyOn(budgetGuard, 'cancel');
        const settle = vi.spyOn(budgetGuard, 'settle');
        const run = () => withStandardResolverAdmission(new AbortController().signal, () => analyzeWithGemini(
            'prompt', undefined, {
                ...audit, stage: 'genderResolution', aiStagePolicyVersion: policy, schema: responseSchema,
                budgetGuard, budgetOperationKey: 'test-local-permit',
            },
        ));
        mocks.generateContent.mockResolvedValue(successfulResponse());
        vi.useFakeTimers();
        try {
            const rejected = expect(run()).rejects.toMatchObject({
                message: 'ANALYSIS_V2_AI_RESOLVER_CAPACITY_SKIPPED', attempt: 1,
            });
            await vi.advanceTimersByTimeAsync(5_000);
            await rejected;
            expect(mocks.generateContent).not.toHaveBeenCalled();
            expect(audit.onBeforeAttempt).not.toHaveBeenCalled();
            expect(audit.onAttemptTelemetry).not.toHaveBeenCalled();
            expect(cancel).toHaveBeenCalledOnce();
            expect(settle).not.toHaveBeenCalled();
            expect(await budgetGuard.snapshot()).toEqual({ run: {}, order: {}, day: {} });

            holders.pop()!();
            await expect(run()).resolves.toEqual({ value: 'ok' });
            expect(reserve.mock.calls.map(([input]) => input.reservationKey)).toEqual([
                `${stageRequestId}:test-local-permit:1`, `${stageRequestId}:test-local-permit:1`,
            ]);
            expect(mocks.generateContent).toHaveBeenCalledOnce();
            expect(audit.onBeforeAttempt).toHaveBeenCalledOnce();
            expect(audit.onAttemptTelemetry).toHaveBeenCalledOnce();
            expect(settle).toHaveBeenCalledOnce();
            expect(settle.mock.calls[0][1].actualCostUsd).toBeGreaterThan(0);
        } finally {
            holders.forEach(release => release());
            vi.useRealTimers();
        }
    });

    it('admits four opted-in resolvers and removes cancelled work before dispatch', async () => {
        const deferred = deferredGenerations();
        const audit = stageAuditOptions();
        const options = {
            schema: responseSchema,
            stage: 'genderResolution' as const,
            aiStagePolicyVersion: 'ai-stage-policy-v2.11' as const,
            ...audit,
        };
        const start = (signal: AbortSignal) => withStandardResolverAdmission(signal, () =>
            analyzeWithGemini('prompt', undefined, options));
        const signal = new AbortController().signal;
        const active = Array.from({ length: 4 }, () => start(signal));
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(4));

        const timeout = new AbortController();
        const cancelled = start(timeout.signal);
        const fifth = start(signal);
        const rejected = expect(cancelled).rejects.toThrow();
        timeout.abort();
        await rejected;
        await expect(analyzeWithGemini('prompt', undefined, options))
            .rejects.toThrow('ANALYSIS_V2_AI_RESOLVER_CAPACITY_SKIPPED');
        expect(audit.onBeforeAttempt).toHaveBeenCalledTimes(4);
        deferred.releases.shift()!();
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(5));
        deferred.releases.splice(0).forEach(release => release());
        await expect(Promise.all([...active, fifth])).resolves.toHaveLength(5);
        expect(audit.onBeforeAttempt).toHaveBeenCalledTimes(5);
        expect(deferred.maximumActive()).toBe(4);
    });

    it('never queues a resolver when either bounded slot is unavailable', async () => {
        const deferred = deferredGenerations();
        const resolverOptions = {
            schema: responseSchema,
            stage: 'genderResolution' as const,
            aiStagePolicyVersion: 'ai-stage-policy-v2.7' as const,
            ...stageAuditOptions(),
        };
        const first = analyzeWithGemini('prompt', undefined, resolverOptions);
        const second = analyzeWithGemini('prompt', undefined, resolverOptions);

        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(2));
        await expect(analyzeWithGemini('prompt', undefined, resolverOptions))
            .rejects.toThrow('ANALYSIS_V2_AI_RESOLVER_CAPACITY_SKIPPED');
        expect(mocks.generateContent).toHaveBeenCalledTimes(2);

        deferred.releases.splice(0).forEach(release => release());
        await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    });

    it('removes an aborted queued B-lite request without consuming a generation permit', async () => {
        const deferred = deferredGenerations();
        const active = Array.from({ length: 8 }, () => analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            skipTokenLog: true,
        }));
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(8));

        const controller = new AbortController();
        const onAttemptTelemetry = vi.fn();
        const queued = analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            analysisType: 'precheckout_blite',
            skipTokenLog: true,
            abortSignal: controller.signal,
            onAttemptTelemetry,
        });
        controller.abort();

        await expect(queued).rejects.toThrow('AI_GENERATION_DEADLINE_EXCEEDED');
        expect(mocks.generateContent).toHaveBeenCalledTimes(8);
        expect(onAttemptTelemetry).not.toHaveBeenCalled();

        deferred.releases.splice(0).forEach(release => release());
        await expect(Promise.all(active)).resolves.toHaveLength(8);

        const followUp = analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            skipTokenLog: true,
        });
        await vi.waitFor(() => expect(mocks.generateContent).toHaveBeenCalledTimes(9));
        deferred.releases.splice(0).forEach(release => release());
        await expect(followUp).resolves.toEqual({ value: 'ok' });
    });

    it('rejects resolver use under the frozen v2.6 policy', async () => {
        await expect(analyzeWithGemini('prompt', undefined, {
            schema: responseSchema,
            stage: 'genderResolution',
            aiStagePolicyVersion: 'ai-stage-policy-v2.6',
            ...stageAuditOptions(),
        })).rejects.toThrow('Unsupported AI stage');
        expect(mocks.generateContent).not.toHaveBeenCalled();
    });
});
