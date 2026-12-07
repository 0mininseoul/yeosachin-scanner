import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ analyzeWithGemini: vi.fn() }));

vi.mock('@/lib/services/ai/gemini', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/services/ai/gemini')>(),
    analyzeWithGemini: mocks.analyzeWithGemini,
}));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));
vi.mock('@/lib/observability/server', () => ({ operationalLogger: { emit: vi.fn() } }));

import { storedFemaleResultRowV1Schema } from '@/lib/contracts/analysis-v2';
import {
    AI_GENERATION_RESPONSE_REJECTED_ERROR_PREFIX,
    GeminiGenerationRequestRejectedError,
} from '@/lib/services/ai/gemini-generation-policy';
import { AI_STAGE_POLICY_V211_VERSION } from '@/lib/services/ai/stage-policy';
import {
    createHighRiskNarrativeResultIdentity,
    type HighRiskNarrativeInput,
    type NormalizedAiMediaSelection,
} from '@/lib/services/ai/v2-staged-analysis';
import { createDurableAnalysisV2AiStageRuntime } from '@/lib/services/analysis/v2-ai-stage-runtime';
import {
    AnalysisV2ResultNotReadyError,
    createSupabaseAnalysisV2ResultStore,
    type AnalysisV2ResultSupabaseClient,
} from '@/lib/services/analysis/v2-result-store';

// The four validators a high-risk narrative row passes before an owner reads it: the AI stage
// schemas, the result store, the database checkpoint, and the published row with its read
// contract. The database functions and tables are the production definitions, taken from the
// Dev baseline dump and the migrations applied after it.
const baseline = readFileSync('supabase/dev-ui/production-baseline.sql', 'utf8');
const migration = (version: string) => readFileSync(
    `supabase/migrations/${version}.sql`,
    'utf8',
);

function baselineStatement(start: string): string {
    const at = baseline.indexOf(start);
    if (at < 0 || baseline.indexOf(start, at + 1) >= 0) throw new Error(`Expected one baseline ${start}`);
    if (start.startsWith('CREATE TABLE')) return baseline.slice(at, baseline.indexOf('\n);', at) + 3);
    const quote = /AS (\$[A-Za-z_]*\$)\n/.exec(baseline.slice(at))?.[1];
    if (!quote) throw new Error(`Missing body quote for ${start}`);
    const close = `\n${quote};`;
    return baseline.slice(at, baseline.indexOf(close, at) + close.length);
}

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const CLAIM_TOKEN = '223e4567-e89b-42d3-a456-426614174000';
const JOB_KEY = 'track:narratives:batch:0';
const JOB_INPUT_HASH = 'a'.repeat(64);
const CANDIDATE_ID = 'candidate:1';
const policy = AI_STAGE_POLICY_V211_VERSION;

function media(): NormalizedAiMediaSelection[] {
    const encoded = (value: string) => Buffer.from(value).toString('base64');
    return [
        { selectionId: 'profile:candidate', kind: 'profile', normalizedJpegBase64: encoded('profile') },
        ...Array.from({ length: 4 }, (_, index) => ({
            selectionId: `post:${index + 1}:thumbnail`,
            kind: 'feed' as const,
            normalizedJpegBase64: encoded(`post-${index + 1}`),
            postId: `post-${index + 1}`,
        })),
    ];
}

const observed = (ref: string) => ({ status: 'observed' as const, evidenceRefIds: [ref] });
const notObserved = () => ({ status: 'not_observed' as const, evidenceRefIds: [] as string[] });

function narrativeInput(variant: 'comment and likes' | 'likes only' | 'digits in names'): HighRiskNarrativeInput {
    const comment = variant === 'comment and likes';
    return {
        forbiddenIdentifiers: {
            targetUsername: variant === 'digits in names' ? 'target_92' : 'target.user',
            candidateUsername: variant === 'digits in names' ? 'mj.0427' : 'candidate.user',
        },
        publicSubjects: {
            targetFullName: '김준호',
            candidateFullName: variant === 'digits in names' ? '민지 0427' : '박민지',
        },
        appearance: { isReliable: false },
        bio: '여행 계정',
        media: media(),
        captions: [],
        interactions: {
            candidateToTargetLike: observed('like:candidate-to-target'),
            targetToCandidateLike: variant === 'likes only' ? notObserved() : observed('like:target-to-candidate'),
            candidateToTargetComment: comment ? observed('comment:1') : notObserved(),
            targetToCandidateComment: { status: 'not_collected', evidenceRefIds: [] },
            candidateToTargetTag: notObserved(),
            targetToCandidateTag: notObserved(),
            candidateToTargetMention: notObserved(),
            targetToCandidateMention: notObserved(),
            comments: comment ? [{
                evidenceRefId: 'comment:1',
                targetPostEvidenceRefId: 'target-post:1',
                text: '반가워 또 보자',
            }] : [],
            coverage: { status: 'partial', evidenceRefId: 'coverage:target-interactions' },
        },
    };
}

const responseRejected = () => new Error(`${AI_GENERATION_RESPONSE_REJECTED_ERROR_PREFIX} finish reason MAX_TOKENS.`);

// Each scenario lists the provider outcome of each call and the receipt the audit ledger keeps
// for the call that ended in the template copy.
const scenarios = [
    { name: 'a 403 on the first call', calls: [() => new GeminiGenerationRequestRejectedError(403)],
        receipt: { status: 'rejected', finishReason: 'REQUEST_HTTP_403' }, feedback: false },
    { name: 'a content 400 on the first call', calls: [() => new GeminiGenerationRequestRejectedError(400, true)],
        receipt: { status: 'rejected', finishReason: 'REQUEST_HTTP_4XX_CONTENT' }, feedback: false },
    { name: 'a rejected summary, then a 403 on its regeneration',
        calls: [responseRejected, () => new GeminiGenerationRequestRejectedError(403)],
        receipt: { status: 'rejected', finishReason: 'REQUEST_HTTP_403' }, feedback: true },
    { name: 'a rejected summary, then a rejected regeneration', calls: [responseRejected, responseRejected],
        receipt: { status: 'response_rejected', finishReason: 'MAX_TOKENS' }, feedback: true },
] as const;

let db: PGlite;

async function rpcResult<T>(run: () => Promise<T>) {
    try {
        return { data: await run(), error: null };
    } catch (error) {
        return { data: null, error: { code: 'P0001', message: (error as Error).message } };
    }
}

const client: AnalysisV2ResultSupabaseClient = {
    rpc: (name, params) => rpcResult(async () => {
        expect(name).toBe('checkpoint_analysis_v2_narratives');
        const { rows } = await db.query<{ value: unknown }>(
            'SELECT public.checkpoint_analysis_v2_narratives($1, $2, $3, $4, $5::JSONB) AS value',
            [params.p_request_id, params.p_job_key, params.p_claim_token, params.p_job_input_hash,
                JSON.stringify(params.p_rows)],
        );
        return rows[0]?.value;
    }),
};

describe('a v2.11 narrative template fallback passes every validator on its way to the owner', () => {
    beforeAll(async () => {
        db = await PGlite.create({ extensions: { pgcrypto } });
        await db.exec(`
            CREATE SCHEMA extensions;
            CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
            CREATE TABLE public.analysis_pipeline_jobs (
                request_id UUID, job_key TEXT, track TEXT, kind TEXT, batch INTEGER
            );
            CREATE TABLE public.analysis_v2_candidate_score_rows (
                request_id UUID, candidate_id TEXT, risk_band TEXT, featured_rank SMALLINT
            );
            CREATE TABLE public.analysis_v2_ai_result_checkpoints (
                request_id UUID, job_key TEXT, operation_key TEXT, stage TEXT, result_hash TEXT
            );
            CREATE TABLE public.analysis_v2_ai_attempts (
                request_id UUID NOT NULL, job_key TEXT NOT NULL, operation_key TEXT NOT NULL,
                attempt SMALLINT NOT NULL, status TEXT NOT NULL, model_name TEXT NOT NULL DEFAULT 'gemini-test',
                location TEXT NOT NULL DEFAULT 'global', stage TEXT NOT NULL, thinking_level TEXT,
                media_count SMALLINT NOT NULL DEFAULT 5, media_resolution TEXT,
                prompt_version TEXT NOT NULL DEFAULT 'test-v1', schema_version SMALLINT NOT NULL DEFAULT 1,
                max_output_tokens INTEGER NOT NULL DEFAULT 512, retry_count SMALLINT NOT NULL DEFAULT 0,
                terminalized_at TIMESTAMP WITH TIME ZONE, usage_metadata_status TEXT, finish_reason TEXT,
                PRIMARY KEY (request_id, operation_key, attempt)
            );
            -- The claim fence is checked by its own tests; here it returns the narrative job.
            CREATE FUNCTION public.analysis_v2_assert_result_job_fence(
                p_request_id UUID, p_job_key TEXT, p_claim_token UUID, p_job_input_hash TEXT
            ) RETURNS public.analysis_pipeline_jobs LANGUAGE sql AS $$
                SELECT job.* FROM public.analysis_pipeline_jobs AS job
                WHERE job.request_id = p_request_id AND job.job_key = p_job_key
            $$;
        `);
        for (const statement of [
            'CREATE FUNCTION public.analysis_v2_result_valid_public_copy(',
            'CREATE FUNCTION public.analysis_v2_result_valid_image_path(',
            'CREATE FUNCTION public.analysis_v2_result_staging_hash(',
            'CREATE FUNCTION public.analysis_v2_result_checkpoint_json(',
            'CREATE FUNCTION public.analysis_v2_ai_fallback_evidence_matches(',
            'CREATE TABLE public.analysis_v2_narrative_manifests (',
            'CREATE TABLE public.analysis_v2_narrative_rows (',
            'CREATE TABLE public.analysis_v2_female_results (',
            'CREATE FUNCTION public.checkpoint_analysis_v2_narratives(',
        ]) {
            await db.exec(baselineStatement(statement));
        }
        await db.exec(migration('20261203020500_allow_confirmed_paid_ai_request_rejection_fallback'));
        await db.exec(migration('20261208100000_settle_narrative_and_content_request_rejections'));
    }, 30_000);

    afterAll(async () => {
        await db.close();
    });

    beforeEach(async () => {
        vi.clearAllMocks();
        await db.exec(`
            TRUNCATE public.analysis_pipeline_jobs, public.analysis_v2_candidate_score_rows,
                public.analysis_v2_ai_attempts, public.analysis_v2_narrative_manifests,
                public.analysis_v2_narrative_rows, public.analysis_v2_female_results;
        `);
        await db.query(
            `INSERT INTO public.analysis_pipeline_jobs VALUES ($1, $2, 'narratives', 'ai', 0)`,
            [REQUEST_ID, JOB_KEY],
        );
        await db.query(
            `INSERT INTO public.analysis_v2_candidate_score_rows VALUES ($1, $2, 'high_risk', 1)`,
            [REQUEST_ID, CANDIDATE_ID],
        );
    });

    async function runStage(input: HighRiskNarrativeInput, calls: readonly (() => Error)[]) {
        for (const call of calls) mocks.analyzeWithGemini.mockRejectedValueOnce(call());
        const createAudit = vi.fn(options => ({
            requestId: options.requestId,
            operationKey: options.resultIdentity.operationKey,
            resultIdentity: options.resultIdentity,
            resultSchema: options.resultSchema,
            prepare: async () => ({ result: null, source: null, startingAttempt: 1 }),
            onBeforeAttempt: vi.fn(),
            onAttemptTelemetry: vi.fn(),
        }));
        const runtime = createDurableAnalysisV2AiStageRuntime({ createAudit });
        return runtime.narrative(input, {
            requestId: REQUEST_ID, claimToken: CLAIM_TOKEN, jobKey: JOB_KEY, aiStagePolicyVersion: policy,
        });
    }

    async function recordReceipt(operationKey: string, receipt: { status: string; finishReason: string }) {
        await db.query(
            `INSERT INTO public.analysis_v2_ai_attempts (
                request_id, job_key, operation_key, attempt, status, stage,
                terminalized_at, usage_metadata_status, finish_reason
             ) VALUES ($1, $2, $3, 1, $4, 'highRiskNarrative', now(), $5, $6)`,
            [REQUEST_ID, JOB_KEY, operationKey, receipt.status,
                receipt.status === 'rejected' ? 'missing' : 'present', receipt.finishReason],
        );
    }

    async function checkpoint(input: HighRiskNarrativeInput, stage: Awaited<ReturnType<typeof runStage>>) {
        return createSupabaseAnalysisV2ResultStore(client).checkpointNarratives({
            requestId: REQUEST_ID,
            jobKey: JOB_KEY,
            claimToken: CLAIM_TOKEN,
            jobInputHash: JOB_INPUT_HASH,
            rows: [{
                candidateId: CANDIDATE_ID,
                lines: stage.result.lines,
                source: stage.source as 'safe_fallback',
                operationKey: stage.operationKey,
                aiResultHash: stage.resultHash,
            }],
            v211SubjectsByCandidate: new Map([[CANDIDATE_ID, {
                ...input.forbiddenIdentifiers,
                ...input.publicSubjects,
            }]]),
        });
    }

    it.each(scenarios.flatMap(scenario => (['comment and likes', 'likes only', 'digits in names'] as const)
        .map(variant => [`${scenario.name} (${variant})`, scenario, variant] as const)))(
        '%s',
        async (_label, scenario, variant) => {
            const input = narrativeInput(variant);
            // 1. AI stage: the template passes the stage's response and result schemas.
            const stage = await runStage(input, scenario.calls);
            const expected = createHighRiskNarrativeResultIdentity(input, policy, {
                interactionSummary: true, interactionSummaryVersion: 'v3',
                ...(scenario.feedback ? { rejectionFeedback: true } : {}),
            });
            expect(stage).toMatchObject({ source: 'safe_fallback', resultHash: null, operationKey: expected.operationKey });
            expect(stage.result.source).toBe('safe_fallback');
            expect(mocks.analyzeWithGemini).toHaveBeenCalledTimes(scenario.calls.length);

            // 3 before 2: without the durable receipt the database refuses the fallback row.
            await expect(checkpoint(input, stage)).rejects.toBeInstanceOf(AnalysisV2ResultNotReadyError);
            await recordReceipt(stage.operationKey, scenario.receipt);

            // 2 and 3. The result store accepts the row and the production checkpoint stores it.
            await expect(checkpoint(input, stage)).resolves.toMatchObject({ itemCount: 1, rowCount: 1 });
            const stored = await db.query<{ line_one: string; line_two: string; source: string }>(
                'SELECT line_one, line_two, source FROM public.analysis_v2_narrative_rows',
            );
            expect(stored.rows).toEqual([{ line_one: stage.result.lines[0], line_two: stage.result.lines[1], source: 'safe_fallback' }]);

            // 4. Publication: finalization copies the lines into the owner's result row under its
            // own copy constraint, and both read contracts accept the published row.
            await db.query(
                `INSERT INTO public.analysis_v2_female_results (
                    request_id, candidate_id, sort_ordinal, instagram_id, full_name, profile_image_url,
                    bio, display_score, risk_band, featured_rank, recent_mutual_rank, analysis_depth,
                    one_line_overview, narrative_line_one, narrative_line_two
                 )
                 SELECT request_id, candidate_id, 1, 'candidate.public', NULL, NULL, NULL, 8.4,
                    'high_risk', 1, NULL, 'narrative', '사진과 여행 기록이 많은 공개 계정이에요.',
                    line_one, line_two
                 FROM public.analysis_v2_narrative_rows`,
            );
            const published = await db.query<{ line_one: string; line_two: string }>(
                `SELECT narrative_line_one AS line_one, narrative_line_two AS line_two
                 FROM public.analysis_v2_female_results`,
            );
            const row = {
                instagramId: 'candidate.public',
                fullName: null,
                profileImage: null,
                bio: null,
                displayScore: 8.4,
                riskBand: 'high_risk' as const,
                featuredRank: 1,
                recentMutualRank: null,
                analysisDepth: 'narrative' as const,
                oneLineOverview: '사진과 여행 기록이 많은 공개 계정이에요.',
                highRiskNarrative: [published.rows[0].line_one, published.rows[0].line_two],
            };
            // The owner result route reads published rows through this stored-row contract.
            expect(storedFemaleResultRowV1Schema.safeParse(row).success).toBe(true);
        },
    );
});
