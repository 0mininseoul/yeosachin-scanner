import { DevLiveVertexBudgetReservationPendingError } from '@/lib/services/dev-ui/live-budget-signals';
import { describe, expect, it, vi } from 'vitest';
import { GeminiGenerationRequestRejectedError } from '@/lib/services/ai/gemini-generation-policy';
import { AnalysisV2AiTerminalUnavailableError } from '@/lib/services/analysis/v2-ai-fallback-policy';
import {
    AI_STAGE_POLICY_LATEST_VERSION,
    AI_STAGE_POLICY_V28_VERSION,
    AI_STAGE_POLICY_V29_VERSION,
    AI_STAGE_POLICY_V210_VERSION,
    AI_STAGE_POLICY_V211_VERSION,
    AI_STAGE_POLICY_VERSION,
} from '@/lib/services/ai/stage-policy';
import {
    createFeatureAnalysisResultIdentity,
    createGenderResolutionResultIdentity,
    createGenderTriageMicrobatchAccountId,
    createGenderTriageMicrobatchResultIdentity,
    plannedGenderTriageOperationKey,
    prepareGenderTriagePlanAccount,
    type GenderTriageInput,
} from '@/lib/services/ai/v2-staged-analysis';
import {
    pinProfileGenderPlan, planProfileGender, type PinProfileGenderPlan,
} from '@/lib/services/analysis/v2-profile-gender-plan';
import { AnalysisV2JobFenceError } from '@/lib/services/analysis/v2-job-store';

vi.mock('@/lib/observability/server', () => ({
    operationalLogger: { emit: vi.fn() },
}));
import {
    createDurableAnalysisV2AiStageRuntime,
    type AnalysisV2AiStageRuntimeDependencies,
} from '../../../lib/services/analysis/v2-ai-stage-runtime';
import {
    AnalysisV2AiResultRecoveredCutoffError,
    AnalysisV2AiResultRecoveryPendingError,
} from '../../../lib/services/analysis/v2-ai-result-store';
import {
    ANALYSIS_V2_SCHEDULER_COMMIT_MARGIN_MS,
    type AnalysisV2SchedulerRuntimeOptions,
} from '../../../lib/services/analysis/v2-ai-scheduler-runtime';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: supabase }));

const requestId = '123e4567-e89b-42d3-a456-426614174000';
const claimToken = '223e4567-e89b-42d3-a456-426614174000'; // gitleaks:allow
const fence = {
    requestId,
    claimToken,
    jobKey: 'track:profile-ai:batch:0',
    aiStagePolicyVersion: AI_STAGE_POLICY_VERSION,
};

function cachedAuditFactory(input: {
    gender?: unknown;
    privateNames?: unknown;
}) {
    const beforeAttempt = vi.fn();
    const attemptTelemetry = vi.fn();
    const createAudit: NonNullable<AnalysisV2AiStageRuntimeDependencies['createAudit']> =
        options => ({
            requestId: options.requestId,
            operationKey: options.resultIdentity.operationKey,
            resultIdentity: options.resultIdentity,
            resultSchema: options.resultSchema,
            async prepare() {
                const raw = options.resultIdentity.stage === 'genderTriage'
                    ? input.gender
                    : input.privateNames;
                return {
                    result: options.resultSchema.parse(raw),
                    source: 'request',
                    startingAttempt: 1,
                };
            },
            onBeforeAttempt: beforeAttempt,
            onAttemptTelemetry: attemptTelemetry,
        });
    return { createAudit, beforeAttempt, attemptTelemetry };
}

describe('durable V2 AI stage runtime', () => {
    it('rejects every cross-version job before creating an audit or calling Gemini', async () => {
        const dependencies = {
            createAudit: vi.fn(),
            runGender: vi.fn(),
            runGenderResolution: vi.fn(),
            runFeatures: vi.fn(),
            runPrivateNames: vi.fn(),
            runPartnerSafety: vi.fn(),
            runNarrative: vi.fn(),
        } satisfies AnalysisV2AiStageRuntimeDependencies;
        const runtime = createDurableAnalysisV2AiStageRuntime(dependencies);
        const staleFence = { ...fence, aiStagePolicyVersion: 'ai-stage-policy-v2.3' };
        const invocations = [
            () => runtime.gender({ media: [] }, staleFence),
            () => runtime.features({} as never, staleFence),
            () => runtime.privateNames([], staleFence),
            () => runtime.partnerSafety({} as never, staleFence),
            () => runtime.narrative({} as never, staleFence),
        ];

        for (const invoke of invocations) {
            await expect(invoke()).rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH');
        }
        expect(() => runtime.startGenderResolution({ media: [] }, staleFence))
            .toThrow('ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH');

        for (const dependency of Object.values(dependencies)) {
            expect(dependency).not.toHaveBeenCalled();
        }
    });

    it('starts a v2.7 resolver and exposes only an audited ready result', async () => {
        const onCutoff = vi.fn().mockResolvedValue(undefined);
        const createAudit = vi.fn(options => ({
            requestId: options.requestId,
            operationKey: options.resultIdentity.operationKey,
            resultIdentity: options.resultIdentity,
            resultSchema: options.resultSchema,
            prepare: vi.fn(),
            onBeforeAttempt: vi.fn(),
            onAttemptTelemetry: vi.fn(),
            cutoff: onCutoff,
        }));
        const runGenderResolution = vi.fn().mockResolvedValue({
            assessment: {
                inferredGender: 'female',
                confidence: 'high',
                ownerConsistency: 'same_person',
                evidenceSelectionIds: ['profile:owner', 'post:owner:thumbnail'],
            },
            analyzedSelectionIds: ['profile:owner', 'post:owner:thumbnail'],
        });
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit,
            runGenderResolution,
        });
        const handle = runtime.startGenderResolution({
            media: [{
                selectionId: 'profile:owner',
                kind: 'profile',
                normalizedJpegBase64: '/9j/2Q==',
            }, {
                selectionId: 'post:owner:thumbnail',
                kind: 'feed',
                normalizedJpegBase64: '/9j/2g==',
                postId: 'owner-post',
            }],
        }, {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
        });

        expect(handle.peek()).toEqual({ status: 'pending' });
        await handle.completion;
        expect(handle.peek()).toMatchObject({
            status: 'ready',
            value: {
                result: {
                    assessment: { inferredGender: 'female' },
                },
                operationKey: expect.stringMatching(/^gender-resolution:[a-f0-9]{64}$/),
                resultHash: expect.stringMatching(/^[a-f0-9]{64}$/),
                source: 'checkpoint',
            },
        });
        expect(runGenderResolution).toHaveBeenCalledWith(
            expect.any(Object),
            expect.any(Object),
            expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
        );
        expect(onCutoff).not.toHaveBeenCalled();
    });

    it('uses the durable resolver admission before its external model boundary', async () => {
        const reserveResolverCapacity = vi.fn(async () => 'capacity_skipped' as const);
        const runGenderResolution = vi.fn();
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit: vi.fn(options => ({
                requestId: options.requestId,
                operationKey: options.resultIdentity.operationKey,
                resultIdentity: options.resultIdentity,
                resultSchema: options.resultSchema,
                prepare: vi.fn(),
                onBeforeAttempt: vi.fn(),
                onAttemptTelemetry: vi.fn(),
            })),
            runGenderResolution,
        });
        const handle = runtime.startGenderResolution({
            media: [{
                selectionId: 'profile:owner',
                kind: 'profile',
                normalizedJpegBase64: '/9j/2Q==',
            }, {
                selectionId: 'post:owner:thumbnail',
                kind: 'feed',
                normalizedJpegBase64: '/9j/2g==',
                postId: 'owner-post',
            }],
        }, {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
            reserveGenderResolutionCapacity: reserveResolverCapacity,
        });

        await handle.completion;
        expect(handle.peek()).toEqual({ status: 'capacity_skipped' });
        expect(reserveResolverCapacity).toHaveBeenCalledWith(
            expect.stringMatching(/^gender-resolution:[a-f0-9]{64}$/),
        );
        expect(runGenderResolution).not.toHaveBeenCalled();
    });

    it('keeps the resolver available for v2.8 instead of coupling it to the old latest label', async () => {
        const createAudit = vi.fn(options => ({
            requestId: options.requestId,
            operationKey: options.resultIdentity.operationKey,
            resultIdentity: options.resultIdentity,
            resultSchema: options.resultSchema,
            prepare: vi.fn(),
            onBeforeAttempt: vi.fn(),
            onAttemptTelemetry: vi.fn(),
            cutoff: vi.fn(),
        }));
        const runGenderResolution = vi.fn().mockResolvedValue({
            assessment: {
                inferredGender: 'unknown',
                confidence: 'low',
                ownerConsistency: 'not_visible',
                evidenceSelectionIds: [],
            },
            analyzedSelectionIds: [],
        });
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit,
            runGenderResolution,
        });
        const handle = runtime.startGenderResolution({ media: [] }, {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_V28_VERSION,
        });
        await handle.completion;
        expect(handle.peek()).toMatchObject({ status: 'ready' });
        expect(runGenderResolution).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ aiStagePolicyVersion: AI_STAGE_POLICY_V28_VERSION }),
        );
    });

    it('cuts off a pending resolver without waiting for the provider promise', async () => {
        const onCutoff = vi.fn().mockResolvedValue(undefined);
        const createAudit = vi.fn(options => ({
            requestId: options.requestId,
            operationKey: options.resultIdentity.operationKey,
            resultIdentity: options.resultIdentity,
            resultSchema: options.resultSchema,
            prepare: vi.fn(),
            onBeforeAttempt: vi.fn(),
            onAttemptTelemetry: vi.fn(),
            cutoff: onCutoff,
        }));
        const runGenderResolution = vi.fn<
            NonNullable<AnalysisV2AiStageRuntimeDependencies['runGenderResolution']>
        >((_input, _audit, options) => (
            new Promise<never>((_resolve, reject) => {
                options?.abortSignal?.addEventListener(
                    'abort',
                    () => reject(new DOMException('aborted', 'AbortError')),
                    { once: true },
                );
            })
        ));
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit,
            runGenderResolution,
        });
        const handle = runtime.startGenderResolution({ media: [] }, {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
        });

        await handle.cutoff();

        expect(handle.peek()).toEqual({ status: 'cutoff' });
        expect(onCutoff).toHaveBeenCalledOnce();
        await handle.completion;
    });

    it.each([
        {
            label: 'never settles',
            cutoff: () => new Promise<void>(() => undefined),
            expectedError: 'ANALYSIS_V2_GENDER_RESOLUTION_CUTOFF_PERSISTENCE_ERROR',
        },
        {
            label: 'rejects',
            cutoff: () => Promise.reject(new Error('temporary cutoff bookkeeping failure')),
            expectedError: 'temporary cutoff bookkeeping failure',
        },
    ])('bounds resolver cutoff bookkeeping when it $label', async scenario => {
        const createAudit = vi.fn(options => ({
            requestId: options.requestId,
            operationKey: options.resultIdentity.operationKey,
            resultIdentity: options.resultIdentity,
            resultSchema: options.resultSchema,
            prepare: vi.fn(),
            onBeforeAttempt: vi.fn(),
            onAttemptTelemetry: vi.fn(),
            cutoff: vi.fn(scenario.cutoff),
        }));
        const runGenderResolution = vi.fn<
            NonNullable<AnalysisV2AiStageRuntimeDependencies['runGenderResolution']>
        >((_input, _audit, options) => (
            new Promise<never>((_resolve, reject) => {
                options?.abortSignal?.addEventListener(
                    'abort',
                    () => reject(new DOMException('aborted', 'AbortError')),
                    { once: true },
                );
            })
        ));
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit,
            runGenderResolution,
        });
        const handle = runtime.startGenderResolution({ media: [] }, {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
        });

        const outcome = await Promise.race([
            handle.cutoff().then(
                () => ({ status: 'resolved' as const }),
                (error: unknown) => ({ status: 'rejected' as const, error }),
            ),
            new Promise<{ status: 'timed_out' }>(resolve => {
                setTimeout(() => resolve({ status: 'timed_out' }), 100);
            }),
        ]);

        expect(outcome.status).toBe('rejected');
        if (outcome.status === 'rejected') {
            expect(outcome.error).toEqual(expect.objectContaining({
                message: scenario.expectedError,
            }));
        }
        expect(handle.peek()).toEqual({ status: 'cutoff' });
        await handle.completion;
    });

    it('leaves the batch commit margin when a Plus cutoff write is uncertain', async () => {
        vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
        try {
            const createAudit = cachedAuditFactory({}).createAudit;
            const pendingWrite = vi.fn(() => new Promise<void>(() => undefined));
            const runtime = createDurableAnalysisV2AiStageRuntime({
                createAudit: options => ({ ...createAudit(options), cutoff: pendingWrite }),
                runGenderResolution: () => new Promise<never>(() => undefined),
            });
            const handle = runtime.startGenderResolution({ media: [] }, {
                ...fence,
                aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
                drainStartedOptionalResolver: true,
                handlerDeadlineAtMs: performance.now() + ANALYSIS_V2_SCHEDULER_COMMIT_MARGIN_MS + 20,
            });
            const cutoff = handle.cutoff('resolver_handler_deadline');
            await vi.advanceTimersByTimeAsync(19);
            expect(handle.peek()).toEqual({ status: 'cutoff' });
            await vi.advanceTimersByTimeAsync(1);
            await cutoff;
            expect(pendingWrite).toHaveBeenCalledOnce();
            expect(handle.peek()).toEqual({ status: 'recovery_pending' });
        } finally {
            vi.useRealTimers();
        }
    });

    it('preserves an immediate resolver cutoff bookkeeping rejection', async () => {
        const persistenceFailure = new Error('DATABASE_FENCE_REJECTED');
        const createAudit = vi.fn(options => ({
            requestId: options.requestId,
            operationKey: options.resultIdentity.operationKey,
            resultIdentity: options.resultIdentity,
            resultSchema: options.resultSchema,
            prepare: vi.fn(),
            onBeforeAttempt: vi.fn(),
            onAttemptTelemetry: vi.fn(),
            cutoff: vi.fn().mockRejectedValue(persistenceFailure),
        }));
        const runGenderResolution = vi.fn<
            NonNullable<AnalysisV2AiStageRuntimeDependencies['runGenderResolution']>
        >((_input, _audit, options) => (
            new Promise<never>((_resolve, reject) => {
                options?.abortSignal?.addEventListener(
                    'abort',
                    () => reject(new DOMException('aborted', 'AbortError')),
                    { once: true },
                );
            })
        ));
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit,
            runGenderResolution,
        });
        const handle = runtime.startGenderResolution({ media: [] }, {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
        });

        await expect(handle.cutoff()).rejects.toBe(persistenceFailure);
        expect(handle.peek()).toEqual({ status: 'cutoff' });
        await handle.completion;
    });

    it.each([
        {
            label: 'reserved attempt awaiting exact recovery',
            error: new AnalysisV2AiResultRecoveryPendingError(),
            status: 'recovery_pending' as const,
            cutoffRejects: true,
        },
        {
            label: 'durably recovered cutoff',
            error: new AnalysisV2AiResultRecoveredCutoffError(),
            status: 'cutoff' as const,
            cutoffRejects: false,
        },
    ])('reconstructs a $label without exposing terminal_unavailable', async scenario => {
        const cutoff = vi.fn().mockRejectedValue(scenario.error);
        const createAudit = vi.fn(options => ({
            requestId: options.requestId,
            operationKey: options.resultIdentity.operationKey,
            resultIdentity: options.resultIdentity,
            resultSchema: options.resultSchema,
            prepare: vi.fn().mockRejectedValue(scenario.error),
            onBeforeAttempt: vi.fn(),
            onAttemptTelemetry: vi.fn(),
            cutoff,
        }));
        const runtime = createDurableAnalysisV2AiStageRuntime({ createAudit });
        const handle = runtime.startGenderResolution({ media: [] }, {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
        });

        await handle.completion;
        expect(handle.peek()).toEqual({ status: scenario.status });
        await expect(handle.cutoff()).resolves.toBeUndefined();
        expect(handle.peek()).not.toEqual({ status: 'terminal_unavailable' });
    });

    it('retains the typed budget rollback when a resolver has yet to dispatch', async () => {
        const error = new DevLiveVertexBudgetReservationPendingError();
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit: cachedAuditFactory({}).createAudit,
            runGenderResolution: vi.fn().mockRejectedValue(error),
        });
        const handle = runtime.startGenderResolution({ media: [] }, {
            ...fence, aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
        });
        await handle.completion;
        await handle.cutoff();
        expect(handle.peek()).toEqual({ status: 'budget_reservation_pending', error });
    });

    it.each(['DEV_LIVE_BUDGET_EXCEEDED', 'DEV_LIVE_BUDGET_UNAVAILABLE'])(
        'preserves %s when the resolver cannot start', async budgetError => {
            const runGenderResolution = vi.fn();
            const runtime = createDurableAnalysisV2AiStageRuntime({
                createAudit: cachedAuditFactory({}).createAudit,
                runGenderResolution,
            });
            const handle = runtime.startGenderResolution({ media: [] }, {
                ...fence,
                aiStagePolicyVersion: AI_STAGE_POLICY_LATEST_VERSION,
                reserveGenderResolutionCapacity: vi.fn().mockRejectedValue(new Error(budgetError)),
            });
            await handle.completion;
            expect(handle.peek()).toEqual({ status: 'terminal_unavailable', budgetError });
            expect(runGenderResolution).not.toHaveBeenCalled();
        },
    );

    it('replays the same cached gender operation without opening another provider attempt', async () => {
        const cached = cachedAuditFactory({
            gender: {
                inferredGender: 'male',
                confidence: 'high',
                ownerConsistency: 'same_person',
                evidenceSelectionIds: ['profile:owner', 'post:owner:thumbnail'],
            },
        });
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit: cached.createAudit,
        });
        const input = {
            media: [{
                selectionId: 'profile:owner',
                kind: 'profile' as const,
                normalizedJpegBase64: '/9j/2Q==',
            }, {
                selectionId: 'post:owner:thumbnail',
                kind: 'feed' as const,
                normalizedJpegBase64: '/9j/2g==',
                postId: 'owner-post',
            }],
        };

        const first = await runtime.gender(input, fence);
        const replay = await runtime.gender(input, fence);

        expect(first.result.routingDecision).toBe('exclude_high_confidence_male');
        expect(replay.operationKey).toBe(first.operationKey);
        expect(replay.resultHash).toBe(first.resultHash);
        expect(cached.beforeAttempt).not.toHaveBeenCalled();
        expect(cached.attemptTelemetry).not.toHaveBeenCalled();
    });

    it('wraps private-name arrays in a durable object envelope without losing rows', async () => {
        const results = [
            { id: 'candidate:one', femaleScore: 0.9, isName: true, confidence: 0.8 },
            { id: 'candidate:two', femaleScore: 0.5, isName: false, confidence: 0 },
        ];
        const cached = cachedAuditFactory({ privateNames: { results } });
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit: cached.createAudit,
        });

        const analyzed = await runtime.privateNames([
            { id: 'candidate:one', username: 'woman.one', fullName: '하나' },
            { id: 'candidate:two', username: 'brand.two', fullName: '브랜드' },
        ], { ...fence, jobKey: 'track:private-names:batch:0' });

        expect(analyzed.results).toEqual(results);
        expect(analyzed.source).toBe('checkpoint');
        expect(analyzed.operationKey).toMatch(/^private-account-name:[a-f0-9]{64}$/);
        expect(analyzed.resultHash).toMatch(/^[a-f0-9]{64}$/);
        expect(cached.beforeAttempt).not.toHaveBeenCalled();
    });

    it('microbatches concurrent v2.8 gender operations behind one durable scheduler', async () => {
        const runGender = vi.fn(async (input: GenderTriageInput) => ({
            assessment: {
                inferredGender: 'unknown' as const,
                confidence: 'low' as const,
                ownerConsistency: 'not_visible' as const,
                evidenceSelectionIds: [],
            },
            routingDecision: 'route_to_feature_analysis' as const,
            routingReason: 'conserve_female_recall' as const,
            analyzedSelectionIds: input.media.map(item => item.selectionId),
        }));
        const schedulerCalls: AnalysisV2SchedulerRuntimeOptions<unknown>[] = [];
        const runScheduler = vi.fn(async (
            options: AnalysisV2SchedulerRuntimeOptions<unknown>,
        ) => {
            schedulerCalls.push(options);
            const completed = await Promise.all(options.tasks.map(async item => ({
                key: item.key,
                stage: item.stage,
                value: await item.run(),
            })));
            return {
                status: 'completed' as const,
                completed,
                remainingKeys: [],
                recoveryPendingKeys: [],
                terminalUnavailableKeys: [],
                continuationDelayMs: 1_000,
            };
        });
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runGender,
            runScheduler: runScheduler as typeof import(
                '../../../lib/services/analysis/v2-ai-scheduler-runtime'
            ).runAnalysisV2FairAiScheduler,
            createSchedulerOperationStore: vi.fn(() => ({
                claim: vi.fn(),
                commitReady: vi.fn(),
            })) as typeof import(
                '../../../lib/services/analysis/v2-ai-scheduler-operation-store'
            ).createAnalysisV2SchedulerOperationStore,
            createAudit: vi.fn(options => ({
                requestId: options.requestId,
                operationKey: options.resultIdentity.operationKey,
                resultIdentity: options.resultIdentity,
                resultSchema: options.resultSchema,
                prepare: vi.fn(),
                onBeforeAttempt: vi.fn(),
                onAttemptTelemetry: vi.fn(),
            })),
        });
        const scheduledFence = {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_V28_VERSION,
            schedulerCapability: 'scheduler-v1' as const,
            handlerDeadlineAtMs: performance.now() + 300_000,
        };
        const media = (suffix: string) => ({
            media: [{
                selectionId: `profile:${suffix}`,
                kind: 'profile' as const,
                normalizedJpegBase64: '/9j/2Q==',
            }],
        });

        const [first, second] = await Promise.all([
            runtime.gender(media('first'), scheduledFence),
            runtime.gender(media('second'), scheduledFence),
        ]);

        expect(schedulerCalls).toHaveLength(1);
        expect(schedulerCalls[0]!.tasks).toHaveLength(2);
        expect(schedulerCalls[0]!.tasks.every(item => (
            typeof item.recover === 'function'
            && typeof item.terminalFallback === 'function'
        ))).toBe(true);
        expect(runGender).toHaveBeenCalledTimes(2);
        expect(first.operationKey).not.toBe(second.operationKey);
    });

    it('rejects only the scheduler plan reported as terminal unavailable', async () => {
        const runScheduler = vi.fn(async (
            options: AnalysisV2SchedulerRuntimeOptions<unknown>,
        ) => ({
            status: 'completed' as const,
            completed: [],
            remainingKeys: [],
            recoveryPendingKeys: [],
            terminalUnavailableKeys: options.tasks.map(task => task.key),
            continuationDelayMs: 1_000,
        }));
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runScheduler: runScheduler as typeof import('../../../lib/services/analysis/v2-ai-scheduler-runtime')
                .runAnalysisV2FairAiScheduler,
            createSchedulerOperationStore: vi.fn(() => ({
                claim: vi.fn(),
                commitReady: vi.fn(),
            })) as typeof import('../../../lib/services/analysis/v2-ai-scheduler-operation-store')
                .createAnalysisV2SchedulerOperationStore,
        });
        const scheduledFence = {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_V28_VERSION,
            schedulerCapability: 'scheduler-v1' as const,
            handlerDeadlineAtMs: performance.now() + 300_000,
        };

        await expect(runtime.gender({
            media: [{
                selectionId: 'profile:terminal',
                kind: 'profile',
                normalizedJpegBase64: '/9j/2Q==',
            }],
        }, scheduledFence)).rejects.toThrow('ANALYSIS_V2_AI_TERMINAL_UNAVAILABLE');
    });

    it.each([
        ['v2.10', AI_STAGE_POLICY_V210_VERSION],
        ['v2.11', AI_STAGE_POLICY_V211_VERSION],
    ] as const)(
        'keeps %s on the v2.9 microbatch scheduler path while binding its own immutable policy',
        async (_label, policyVersion) => {
        const runGenderMicrobatch = vi.fn(async (
            accounts: readonly { accountId: string; input: GenderTriageInput }[],
        ) => accounts.map(account => ({
            accountId: account.accountId,
            result: {
                assessment: {
                    inferredGender: 'unknown' as const,
                    confidence: 'low' as const,
                    ownerConsistency: 'not_visible' as const,
                    evidenceSelectionIds: [],
                },
                routingDecision: 'route_to_feature_analysis' as const,
                routingReason: 'conserve_female_recall' as const,
                analyzedSelectionIds: account.input.media.map(item => item.selectionId),
                v29AccountContext: 'uncertain' as const,
            },
            source: 'checkpoint' as const,
        })));
        const runScheduler = vi.fn(async (options: AnalysisV2SchedulerRuntimeOptions<unknown>) => ({
            status: 'completed' as const,
            completed: await Promise.all(options.tasks.map(async task => ({
                key: task.key,
                stage: task.stage,
                value: await task.run(),
            }))),
            remainingKeys: [],
            recoveryPendingKeys: [],
            terminalUnavailableKeys: [],
            continuationDelayMs: 1_000,
        }));
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runGenderMicrobatch,
            runScheduler: runScheduler as typeof import('../../../lib/services/analysis/v2-ai-scheduler-runtime')
                .runAnalysisV2FairAiScheduler,
            createSchedulerOperationStore: vi.fn(() => ({
                claim: vi.fn(), commitReady: vi.fn(),
            })) as typeof import('../../../lib/services/analysis/v2-ai-scheduler-operation-store')
                .createAnalysisV2SchedulerOperationStore,
            createAudit: vi.fn(options => ({
                requestId: options.requestId,
                operationKey: options.resultIdentity.operationKey,
                resultIdentity: options.resultIdentity,
                resultSchema: options.resultSchema,
                prepare: vi.fn(), onBeforeAttempt: vi.fn(), onAttemptTelemetry: vi.fn(),
            })),
        });
        const scheduledFence = {
            ...fence,
            aiStagePolicyVersion: policyVersion,
            schedulerCapability: 'scheduler-v1' as const,
            handlerDeadlineAtMs: performance.now() + 300_000,
        };
        const input = (suffix: string) => ({ media: [{
            selectionId: `profile:${suffix}`,
            kind: 'profile' as const,
            normalizedJpegBase64: '/9j/2Q==',
        }] });

        await Promise.all([
            runtime.gender(input('first'), scheduledFence),
            runtime.gender(input('second'), scheduledFence),
        ]);

        expect(runScheduler).toHaveBeenCalledOnce();
        expect(runGenderMicrobatch).toHaveBeenCalledOnce();
        const call = runGenderMicrobatch.mock.calls[0] as unknown as [
            Parameters<typeof createGenderTriageMicrobatchResultIdentity>[0],
            { operationKey: string },
            { aiStagePolicyVersion?: string },
        ];
        expect(call[1].operationKey).toBe(
            createGenderTriageMicrobatchResultIdentity(
                call[0],
                policyVersion,
            ).operationKey,
        );
        expect(call[2]).toEqual({
            aiStagePolicyVersion: policyVersion,
        });
    });

    it('uses one audited v2.9 Gemini batch for two concurrent accounts and no individual calls', async () => {
        const runGender = vi.fn();
        const runGenderMicrobatch = vi.fn(async accounts => accounts.map((account: {
            accountId: string;
            input: GenderTriageInput;
        }) => ({
            accountId: account.accountId,
            source: 'checkpoint' as const,
            result: {
                assessment: {
                    inferredGender: 'female' as const,
                    confidence: 'high' as const,
                    ownerConsistency: 'same_person' as const,
                    evidenceSelectionIds: account.input.media.map(item => item.selectionId),
                },
                routingDecision: 'route_to_feature_analysis' as const,
                routingReason: 'conserve_female_recall' as const,
                analyzedSelectionIds: account.input.media.map(item => item.selectionId),
                v29AccountContext: 'personal' as const,
            },
        })));
        const schedulerCalls: AnalysisV2SchedulerRuntimeOptions<unknown>[] = [];
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runGender,
            runGenderMicrobatch: runGenderMicrobatch as never,
            runScheduler: vi.fn(async (options: AnalysisV2SchedulerRuntimeOptions<unknown>) => {
                schedulerCalls.push(options);
                const completed = await Promise.all(options.tasks.map(async item => ({
                    key: item.key,
                    stage: item.stage,
                    value: await item.run(),
                })));
                return {
                    status: 'completed' as const,
                    completed,
                    remainingKeys: [],
                    recoveryPendingKeys: [],
                    terminalUnavailableKeys: [],
                    continuationDelayMs: 1_000,
                };
            }) as never,
            createSchedulerOperationStore: vi.fn(() => ({
                claim: vi.fn(), commitReady: vi.fn(),
            })) as never,
            createAudit: vi.fn(options => ({
                requestId: options.requestId,
                operationKey: options.resultIdentity.operationKey,
                resultIdentity: options.resultIdentity,
                resultSchema: options.resultSchema,
                prepare: vi.fn(),
                onBeforeAttempt: vi.fn(),
                onAttemptTelemetry: vi.fn(),
            })),
        });
        const scheduledFence = {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_V29_VERSION,
            schedulerCapability: 'scheduler-v1' as const,
            handlerDeadlineAtMs: performance.now() + 300_000,
        };
        const media = (suffix: string) => ({ media: [{
            selectionId: `profile:${suffix}`,
            kind: 'profile' as const,
            normalizedJpegBase64: '/9j/2Q==',
        }, {
            selectionId: `post:${suffix}`,
            kind: 'feed' as const,
            normalizedJpegBase64: '/9j/2g==',
            postId: `post:${suffix}`,
        }] });

        const [first, second] = await Promise.all([
            runtime.gender(media('first'), scheduledFence),
            runtime.gender(media('second'), scheduledFence),
        ]);

        expect(runGender).not.toHaveBeenCalled();
        expect(runGenderMicrobatch).toHaveBeenCalledTimes(1);
        expect(runGenderMicrobatch.mock.calls[0]![0]).toHaveLength(2);
        expect(schedulerCalls).toHaveLength(1);
        expect(schedulerCalls[0]!.tasks).toHaveLength(1);
        expect(first.operationKey).toBe(second.operationKey);
        expect(first.resultHash).toMatch(/^[a-f0-9]{64}$/);
    });

    it.each([
        [true, false, 403, AnalysisV2AiTerminalUnavailableError],
        [true, false, 400, GeminiGenerationRequestRejectedError],
        [undefined, false, 403, GeminiGenerationRequestRejectedError],
        [undefined, true, 403, AnalysisV2AiTerminalUnavailableError],
        [undefined, true, 429, GeminiGenerationRequestRejectedError],
    ] as const)('isolates only authorized HTTP 403 feature refusals (%s, %s, %s)', async (
        flag, confirmedPaidRefusal, status, expectedError,
    ) => {
        const runFeatures = vi.fn().mockRejectedValue(new GeminiGenerationRequestRejectedError(status));
        const baseAudit = cachedAuditFactory({}).createAudit;
        const canIsolatePaidFeatureForbidden = vi.fn().mockResolvedValue(confirmedPaidRefusal);
        const validInput = {
            triage: {
                assessment: {
                    inferredGender: 'female', confidence: 'high', ownerConsistency: 'same_person',
                    evidenceSelectionIds: ['profile:fixture'],
                },
                routingDecision: 'route_to_feature_analysis',
                routingReason: 'conserve_female_recall',
                analyzedSelectionIds: ['profile:fixture'],
                v29AccountContext: 'personal',
            },
            bio: null,
            media: [{ selectionId: 'profile:fixture', kind: 'profile', normalizedJpegBase64: '/9j/2Q==' }],
            captions: [],
        } as const;
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runFeatures,
            createAudit: options => ({ ...baseAudit(options), canIsolatePaidFeatureForbidden }),
        });
        await expect(runtime.features({
            ...validInput,
            triage: {
                ...validInput.triage,
                assessment: { ...validInput.triage.assessment, evidenceSelectionIds: ['profile:fixture'] },
                analyzedSelectionIds: ['profile:fixture'],
            },
            media: [...validInput.media],
            captions: [],
        }, {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION,
            paidVertexIncidentRecovery: flag,
        })).rejects.toBeInstanceOf(expectedError);
        expect(runFeatures).toHaveBeenCalledOnce();
        expect(canIsolatePaidFeatureForbidden).toHaveBeenCalledTimes(status === 403 && !flag ? 1 : 0);
    });

    it('binds a pinned LOW feature fence to the LOW identity and leaves unflagged calls unchanged', async () => {
        const input = {
            triage: {
                assessment: {
                    inferredGender: 'female', confidence: 'high', ownerConsistency: 'same_person',
                    evidenceSelectionIds: ['profile:fixture'],
                },
                routingDecision: 'route_to_feature_analysis',
                routingReason: 'conserve_female_recall',
                analyzedSelectionIds: ['profile:fixture'],
            },
            bio: null,
            media: [{ selectionId: 'profile:fixture', kind: 'profile', normalizedJpegBase64: '/9j/2Q==' }],
            captions: [],
        } as const;
        const stop = new Error('stop after capture');
        const runFeatures = vi.fn().mockRejectedValue(stop);
        const baseAudit = cachedAuditFactory({}).createAudit;
        const audits: Parameters<typeof baseAudit>[0][] = [];
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runFeatures,
            createAudit: options => {
                audits.push(options);
                return baseAudit(options);
            },
        });
        const v211Fence = { ...fence, aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION };
        await expect(runtime.features(structuredClone(input) as never, v211Fence)).rejects.toBe(stop);
        await expect(runtime.features(structuredClone(input) as never, {
            ...v211Fence, featureThinkingLevel: 'LOW',
        })).rejects.toBe(stop);

        const high = createFeatureAnalysisResultIdentity(structuredClone(input) as never, AI_STAGE_POLICY_V211_VERSION);
        const low = createFeatureAnalysisResultIdentity(structuredClone(input) as never, AI_STAGE_POLICY_V211_VERSION, {
            featureThinkingLevel: 'LOW',
        });
        expect(audits.map(options => options.resultIdentity)).toEqual([high, low]);
        expect(runFeatures.mock.calls[0]?.[2]).toStrictEqual({ aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION });
        expect(runFeatures.mock.calls[1]?.[2]).toStrictEqual({
            aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION,
            featureThinkingLevel: 'LOW',
        });
    });

    it('binds a pinned subject screen fence to the screened identity', async () => {
        const input = {
            triage: {
                assessment: {
                    inferredGender: 'female', confidence: 'high', ownerConsistency: 'same_person',
                    evidenceSelectionIds: ['profile:fixture'],
                },
                routingDecision: 'route_to_feature_analysis',
                routingReason: 'conserve_female_recall',
                analyzedSelectionIds: ['profile:fixture'],
            },
            bio: null,
            media: [{ selectionId: 'profile:fixture', kind: 'profile', normalizedJpegBase64: '/9j/2Q==' }],
            captions: [],
        } as const;
        const stop = new Error('stop after capture');
        const runFeatures = vi.fn().mockRejectedValue(stop);
        const baseAudit = cachedAuditFactory({}).createAudit;
        const audits: Parameters<typeof baseAudit>[0][] = [];
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runFeatures,
            createAudit: options => {
                audits.push(options);
                return baseAudit(options);
            },
        });
        const v211Fence = { ...fence, aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION };
        await expect(runtime.features(structuredClone(input) as never, {
            ...v211Fence, featureThinkingLevel: 'LOW', featureSubjectScreen: 'nonpersonal-subject-v1',
        })).rejects.toBe(stop);

        const screened = createFeatureAnalysisResultIdentity(structuredClone(input) as never, AI_STAGE_POLICY_V211_VERSION, {
            featureThinkingLevel: 'LOW', featureSubjectScreen: 'nonpersonal-subject-v1',
        });
        expect(audits.map(options => options.resultIdentity)).toEqual([screened]);
        expect(screened.promptVersion).toBe('feature-analysis-v5-subject-v1');
        expect(runFeatures.mock.calls[0]?.[2]).toStrictEqual({
            aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION,
            featureThinkingLevel: 'LOW',
            featureSubjectScreen: 'nonpersonal-subject-v1',
        });
    });

    it('binds a pinned feed media fence to the feed-low identity and call options', async () => {
        const input = {
            triage: {
                assessment: {
                    inferredGender: 'female', confidence: 'high', ownerConsistency: 'same_person',
                    evidenceSelectionIds: ['profile:fixture'],
                },
                routingDecision: 'route_to_feature_analysis',
                routingReason: 'conserve_female_recall',
                analyzedSelectionIds: ['profile:fixture'],
            },
            bio: null,
            media: [{ selectionId: 'profile:fixture', kind: 'profile', normalizedJpegBase64: '/9j/2Q==' }],
            captions: [],
        } as const;
        const stop = new Error('stop after capture');
        const runFeatures = vi.fn().mockRejectedValue(stop);
        const baseAudit = cachedAuditFactory({}).createAudit;
        const audits: Parameters<typeof baseAudit>[0][] = [];
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runFeatures,
            createAudit: options => {
                audits.push(options);
                return baseAudit(options);
            },
        });
        const v211Fence = { ...fence, aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION };
        for (const subject of [false, true]) {
            await expect(runtime.features(structuredClone(input) as never, {
                ...v211Fence, featureThinkingLevel: 'LOW', featureFeedMediaResolution: 'LOW',
                ...(subject ? { featureSubjectScreen: 'nonpersonal-subject-v1' as const } : {}),
            })).rejects.toBe(stop);
        }
        const identity = (subject: boolean) => createFeatureAnalysisResultIdentity(
            structuredClone(input) as never, AI_STAGE_POLICY_V211_VERSION, {
                featureThinkingLevel: 'LOW', featureFeedMediaResolution: 'LOW',
                ...(subject ? { featureSubjectScreen: 'nonpersonal-subject-v1' as const } : {}),
            },
        );
        expect(audits.map(options => options.resultIdentity)).toEqual([identity(false), identity(true)]);
        expect(identity(false).promptVersion).toBe('feature-analysis-v5-feed-low-v1');
        expect(identity(true).promptVersion).toBe('feature-analysis-v5-subject-v1-feed-low-v1');
        expect(runFeatures.mock.calls.map(call => call[2])).toStrictEqual([{
            aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION,
            featureThinkingLevel: 'LOW',
            featureFeedMediaResolution: 'LOW',
        }, {
            aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION,
            featureThinkingLevel: 'LOW',
            featureSubjectScreen: 'nonpersonal-subject-v1',
            featureFeedMediaResolution: 'LOW',
        }]);
        // Without LOW the runtime refuses before any audit or provider work.
        await expect(runtime.features(structuredClone(input) as never, {
            ...v211Fence, featureFeedMediaResolution: 'LOW',
        })).rejects.toThrow('ANALYSIS_V2_FEATURE_FEED_MEDIA_POLICY_INVALID');
        expect(audits).toHaveLength(2);
        expect(runFeatures).toHaveBeenCalledTimes(2);
    });

    it('permits only the pinned paid feature correction as a single provider call', async () => {
        const input = {
            triage: {
                assessment: {
                    inferredGender: 'female' as const, confidence: 'high' as const,
                    ownerConsistency: 'same_person' as const, evidenceSelectionIds: ['profile:fixture'],
                },
                routingDecision: 'route_to_feature_analysis' as const,
                routingReason: 'conserve_female_recall' as const,
                analyzedSelectionIds: ['profile:fixture'],
                v29AccountContext: 'personal' as const,
            },
            bio: null,
            media: [{ selectionId: 'profile:fixture', kind: 'profile' as const, normalizedJpegBase64: '/9j/2Q==' }],
            captions: [],
        };
        const operation = createFeatureAnalysisResultIdentity(input, AI_STAGE_POLICY_V211_VERSION).operationKey;
        const correction = { ...fence, aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION,
            retainedFeatureSingleProviderCall: operation };
        const auditFactory = cachedAuditFactory({}).createAudit;
        const observeAudit = vi.fn();
        const runFeatures = vi.fn().mockRejectedValue(new GeminiGenerationRequestRejectedError(400));
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit: options => {
                observeAudit(options);
                return auditFactory(options);
            },
            runFeatures,
        });

        await expect(runtime.features(input, correction)).rejects.toThrow('PAID_ARCHIVED_PROFILE_FEATURE_CORRECTION_DRIFT');
        await expect(runtime.features({ ...input, bio: 'changed' }, {
            ...correction, paidVertexIncidentRecovery: true,
        })).rejects.toThrow('PAID_ARCHIVED_PROFILE_FEATURE_CORRECTION_DRIFT');
        expect(runFeatures).not.toHaveBeenCalled();

        await expect(runtime.features(input, { ...correction, paidVertexIncidentRecovery: true }))
            .rejects.toBeInstanceOf(GeminiGenerationRequestRejectedError);
        expect(runFeatures).toHaveBeenCalledOnce();
        expect(observeAudit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ singleProviderCall: true }));
    });

    it.each([
        [false, true, 'checkpoint'],
        [false, false, 'checkpoint'],
        [true, true, 'safe_fallback'],
        [true, false, 'safe_fallback'],
    ] as const)('replays only the exact original account operation (retained Basic: %s, available: %s)', async (basic, hasSavedResult, source) => {
        const input: GenderTriageInput = { media: [{
            selectionId: 'profile:recoverable',
            kind: 'profile',
            normalizedJpegBase64: '/9j/2Q==',
        }] };
        const policy = AI_STAGE_POLICY_V211_VERSION;
        const accountId = createGenderTriageMicrobatchAccountId(input, policy);
        const priorKey = `gender-triage:${'f'.repeat(64)}`;
        const runGenderMicrobatch = vi.fn();
        const recoveryFence = {
            ...fence,
            aiStagePolicyVersion: policy,
            schedulerCapability: 'scheduler-v1' as const,
            handlerDeadlineAtMs: performance.now() + 300_000,
            ...(basic ? { retainedBasicProfileHistory: {
                triageOperations: new Map([[accountId, priorKey]]),
                featureOperations: new Set<string>(),
                resolverOperations: new Set<string>(),
            } } : { incidentTriageOperations: new Map([[accountId, priorKey]]) }),
        };
        const result = {
            assessment: {
                inferredGender: 'female', confidence: 'high', ownerConsistency: 'same_person',
                evidenceSelectionIds: [input.media[0]!.selectionId],
            },
            routingDecision: 'route_to_feature_analysis',
            routingReason: 'conserve_female_recall',
            analyzedSelectionIds: [input.media[0]!.selectionId],
            v29AccountContext: 'personal',
        };
        const runScheduler = vi.fn(async (options: AnalysisV2SchedulerRuntimeOptions<unknown>) => {
            expect(options.tasks.map(task => task.key)).toEqual([priorKey]);
            const task = options.tasks[0]!;
            const value = hasSavedResult ? {
                operationKey: priorKey,
                results: [{ accountId, result, source }],
            } : await task.run();
            return {
                status: 'completed' as const,
                completed: [{ key: task.key, stage: task.stage, value }],
                remainingKeys: [],
                recoveryPendingKeys: [],
                terminalUnavailableKeys: [],
                continuationDelayMs: 1_000,
            };
        });
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runGenderMicrobatch,
            runScheduler: runScheduler as never,
            createSchedulerOperationStore: vi.fn(() => ({ claim: vi.fn(), commitReady: vi.fn() })) as never,
        });
        const output = runtime.gender(input, recoveryFence);
        if (hasSavedResult) {
            await expect(output).resolves.toMatchObject({ result, operationKey: priorKey, source });
        } else {
            await expect(output).rejects.toThrow('PAID_VERTEX_INCIDENT_TRIAGE_SOURCE_UNAVAILABLE');
        }
        expect(runGenderMicrobatch).not.toHaveBeenCalled();
    });

    it.each([false, true])('holds unmatched model identities before creating an attempt (partial recovery: %s)', async retainedOnly => {
        const createAudit = vi.fn();
        const runFeatures = vi.fn();
        const runGenderResolution = vi.fn();
        const runtime = createDurableAnalysisV2AiStageRuntime({ createAudit, runFeatures, runGenderResolution });
        const recoveryFence = {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_V211_VERSION,
            schedulerCapability: 'scheduler-v1' as const,
            retainedBasicProfileHistory: {
                triageOperations: new Map<string, string>(),
                featureOperations: new Set<string>(),
                resolverOperations: new Set<string>(),
                ...(retainedOnly ? { retainedOnly: true as const } : {}),
            },
        };
        const media: GenderTriageInput['media'] = [{
            selectionId: 'profile:retained', kind: 'profile', normalizedJpegBase64: '/9j/2Q==',
        }];
        await expect(runtime.gender({ media }, recoveryFence)).rejects.toThrow('PAID_BASIC_1145_PROFILE_HISTORY_DRIFT');
        await expect(runtime.features({
            triage: {
                assessment: { inferredGender: 'female', confidence: 'high', ownerConsistency: 'same_person', evidenceSelectionIds: ['profile:retained'] },
                routingDecision: 'route_to_feature_analysis', routingReason: 'conserve_female_recall',
                analyzedSelectionIds: ['profile:retained'],
            }, bio: null, media, captions: [],
        }, recoveryFence)).rejects.toThrow(retainedOnly
            ? 'ANALYSIS_V2_AI_TERMINAL_UNAVAILABLE' : 'PAID_BASIC_1145_PROFILE_HISTORY_DRIFT');
        const resolver = runtime.startGenderResolution({ media }, recoveryFence);
        await resolver.completion;
        expect(resolver.peek()).toEqual({ status: 'terminal_unavailable' });
        expect(createAudit).not.toHaveBeenCalled();
        expect(runFeatures).not.toHaveBeenCalled();
        expect(runGenderResolution).not.toHaveBeenCalled();
    });

    it('never admits a previously charged Standard resolver when its verified replay is missing or drifts', async () => {
        const media: GenderTriageInput['media'] = [{
            selectionId: 'profile:fixture',
            kind: 'profile',
            normalizedJpegBase64: '/9j/2Q==',
        }];
        const policy = AI_STAGE_POLICY_V211_VERSION;
        const operationKey = createGenderResolutionResultIdentity({ media }, policy).operationKey;
        const createAudit = vi.fn();
        const runGenderResolution = vi.fn();
        const runtime = createDurableAnalysisV2AiStageRuntime({ createAudit, runGenderResolution });
        const recoveryFence = { ...fence, aiStagePolicyVersion: policy };
        expect(() => runtime.startGenderResolution({ media }, {
            ...recoveryFence, retainedProfileResolver: {
                operationKey: 'gender-resolution:' + 'a'.repeat(64), hasResult: false,
            },
        })).toThrow('PAID_STANDARD_0109_RESOLVER_KEY_DRIFT');

        const missing = runtime.startGenderResolution({ media }, {
            ...recoveryFence, retainedProfileResolver: { operationKey, hasResult: false },
        });
        await missing.completion;
        expect(missing.peek()).toEqual({ status: 'terminal_unavailable' });
        expect(createAudit).not.toHaveBeenCalled();
        expect(runGenderResolution).not.toHaveBeenCalled();
    });

    it('leaves protected Standard resolver keys unavailable without opening an audit', async () => {
        const media: GenderTriageInput['media'] = [{
            selectionId: 'profile:fixture', kind: 'profile', normalizedJpegBase64: '/9j/2Q==',
        }];
        const policy = AI_STAGE_POLICY_V211_VERSION;
        const operationKey = createGenderResolutionResultIdentity({ media }, policy).operationKey;
        const createAudit = vi.fn();
        const runGenderResolution = vi.fn();
        const runtime = createDurableAnalysisV2AiStageRuntime({ createAudit, runGenderResolution });
        const resolver = runtime.startGenderResolution({ media }, {
            ...fence,
            aiStagePolicyVersion: policy,
            retainedStandard0956UnavailableResolvers: [operationKey, 'gender-resolution:' + 'a'.repeat(64)],
        });

        await resolver.completion;
        expect(resolver.operationKey).toBe(operationKey);
        expect(resolver.peek()).toEqual({ status: 'terminal_unavailable' });
        expect(createAudit).not.toHaveBeenCalled();
        expect(runGenderResolution).not.toHaveBeenCalled();
    });

    it('uses the exact checkpoint body without reserving a new Standard resolver call', async () => {
        const media: GenderTriageInput['media'] = [{
            selectionId: 'profile:fixture',
            kind: 'profile',
            normalizedJpegBase64: '/9j/2Q==',
        }];
        const policy = AI_STAGE_POLICY_V211_VERSION;
        const operationKey = createGenderResolutionResultIdentity({ media }, policy).operationKey;
        const onBeforeAttempt = vi.fn();
        const onAttemptTelemetry = vi.fn();
        const createAudit = vi.fn(options => ({
            ...options,
            requestId: fence.requestId,
            operationKey,
            prepare: vi.fn().mockResolvedValue({
                result: {
                    inferredGender: 'female', confidence: 'medium', ownerConsistency: 'same_person',
                    evidenceSelectionIds: ['resolver-media:1'],
                },
                source: 'request',
                startingAttempt: 1,
            }),
            onBeforeAttempt,
            onAttemptTelemetry,
        }));
        const runtime = createDurableAnalysisV2AiStageRuntime({ createAudit });
        const retained = runtime.startGenderResolution({ media }, {
            ...fence, aiStagePolicyVersion: policy, retainedProfileResolver: { operationKey, hasResult: true },
        });
        await retained.completion;
        expect(retained.peek()).toMatchObject({
            status: 'ready',
            value: { operationKey, result: { assessment: {
                inferredGender: 'female', evidenceSelectionIds: ['profile:fixture'],
            } } },
        });
        expect(onBeforeAttempt).not.toHaveBeenCalled();
        expect(onAttemptTelemetry).not.toHaveBeenCalled();
    });

    it('fails closed before generation when a purported retained Standard resolver result cannot be read', async () => {
        const media: GenderTriageInput['media'] = [{
            selectionId: 'profile:fixture',
            kind: 'profile',
            normalizedJpegBase64: '/9j/2Q==',
        }];
        const policy = AI_STAGE_POLICY_V211_VERSION;
        const operationKey = createGenderResolutionResultIdentity({ media }, policy).operationKey;
        const prepare = vi.fn().mockResolvedValue({ result: null, source: null, startingAttempt: 1 });
        const runGenderResolution = vi.fn();
        const runtime = createDurableAnalysisV2AiStageRuntime({
            createAudit: vi.fn().mockReturnValue({ prepare }), runGenderResolution,
        });
        const retained = runtime.startGenderResolution({ media }, {
            ...fence, aiStagePolicyVersion: policy, retainedProfileResolver: { operationKey, hasResult: true },
        });
        await retained.completion;
        expect(retained.peek()).toMatchObject({
            status: 'blocking_error', error: { message: 'PAID_STANDARD_0109_RESOLVER_RESULT_UNAVAILABLE' },
        });
        expect(prepare).toHaveBeenCalledOnce();
        expect(runGenderResolution).not.toHaveBeenCalled();
    });

    it('coalesces duplicate v2.9 gender members before the one durable batch operation', async () => {
        const runGenderMicrobatch = vi.fn(async accounts => accounts.map((account: {
            accountId: string;
            input: GenderTriageInput;
        }) => ({
            accountId: account.accountId,
            source: 'checkpoint' as const,
            result: {
                assessment: {
                    inferredGender: 'female' as const,
                    confidence: 'high' as const,
                    ownerConsistency: 'same_person' as const,
                    evidenceSelectionIds: account.input.media.map(item => item.selectionId),
                },
                routingDecision: 'route_to_feature_analysis' as const,
                routingReason: 'conserve_female_recall' as const,
                analyzedSelectionIds: account.input.media.map(item => item.selectionId),
                v29AccountContext: 'personal' as const,
            },
        })));
        const schedulerCalls: AnalysisV2SchedulerRuntimeOptions<unknown>[] = [];
        const runtime = createDurableAnalysisV2AiStageRuntime({
            runGenderMicrobatch: runGenderMicrobatch as never,
            runScheduler: vi.fn(async (options: AnalysisV2SchedulerRuntimeOptions<unknown>) => {
                schedulerCalls.push(options);
                const completed = await Promise.all(options.tasks.map(async item => ({
                    key: item.key,
                    stage: item.stage,
                    value: await item.run(),
                })));
                return {
                    status: 'completed' as const,
                    completed,
                    remainingKeys: [],
                    recoveryPendingKeys: [],
                    terminalUnavailableKeys: [],
                    continuationDelayMs: 1_000,
                };
            }) as never,
            createSchedulerOperationStore: vi.fn(() => ({
                claim: vi.fn(), commitReady: vi.fn(),
            })) as never,
            createAudit: vi.fn(options => ({
                requestId: options.requestId,
                operationKey: options.resultIdentity.operationKey,
                resultIdentity: options.resultIdentity,
                resultSchema: options.resultSchema,
                prepare: vi.fn(),
                onBeforeAttempt: vi.fn(),
                onAttemptTelemetry: vi.fn(),
            })),
        });
        const scheduledFence = {
            ...fence,
            aiStagePolicyVersion: AI_STAGE_POLICY_V29_VERSION,
            schedulerCapability: 'scheduler-v1' as const,
            handlerDeadlineAtMs: performance.now() + 300_000,
        };
        const duplicateInput: GenderTriageInput = { media: [{
            selectionId: 'profile:duplicate',
            kind: 'profile',
            normalizedJpegBase64: '/9j/2Q==',
        }] };

        const [first, second] = await Promise.all([
            runtime.gender(duplicateInput, scheduledFence),
            runtime.gender(duplicateInput, scheduledFence),
        ]);

        expect(runGenderMicrobatch).toHaveBeenCalledTimes(1);
        expect(runGenderMicrobatch.mock.calls[0]![0]).toHaveLength(1);
        expect(schedulerCalls).toHaveLength(1);
        expect(schedulerCalls[0]!.tasks).toHaveLength(1);
        expect(first.operationKey).toBe(second.operationKey);
        expect(first.resultHash).toBe(second.resultHash);
    });
});

describe('persisted v2.11 profile gender membership', () => {
    const policy = AI_STAGE_POLICY_V211_VERSION;
    const planFence = { ...fence, inputHash: '4'.repeat(64) };
    const input = (suffix: string, hasProfileImage = true): GenderTriageInput => ({
        media: [
            { selectionId: `profile:${suffix}`, kind: 'profile', normalizedJpegBase64: '/9j/2Q==' },
            { selectionId: `feed:${suffix}`, kind: 'feed', postId: `post:${suffix}`, normalizedJpegBase64: '/9j/2g==' },
        ],
        accountProfile: { fullName: suffix, bio: 'fixture', hasProfileImage },
    });
    const rawKey = (inputs: readonly GenderTriageInput[]) => createGenderTriageMicrobatchResultIdentity(
        inputs.map(input => ({ input, accountId: createGenderTriageMicrobatchAccountId(input, policy) })), policy,
    ).operationKey;

    it('returns stale claims to the existing worker fence handling', async () => {
        supabase.rpc.mockResolvedValueOnce({
            data: null, error: { message: 'ANALYSIS_V2_PROFILE_GENDER_PLAN_FENCE_MISMATCH' },
        });
        await expect(pinProfileGenderPlan(planFence, [])).rejects.toBeInstanceOf(AnalysisV2JobFenceError);
    });

    it('pins empty and singleton input and refuses a new candidate after a singleton is sealed', async () => {
        const a = prepareGenderTriagePlanAccount(input('a'), policy);
        const b = prepareGenderTriagePlanAccount(input('b'), policy);
        const fresh: PinProfileGenderPlan = async (_fence, groups) => ({ kind: 'pinned', groups: [...groups] });
        expect(await planProfileGender([], planFence, fresh)).toEqual([]);
        const singleton = await planProfileGender([a,a], planFence, fresh);
        expect(singleton).toEqual([{ accountIds: [a.accountId], operationKey: rawKey([input('a')]) }]);
        await expect(planProfileGender([a,b], planFence, async () => ({ kind: 'pinned', groups: [...singleton] })))
            .rejects.toThrow('PLAN_DRIFT');
    });

    it('reproduces the pre-change singleton and pair operation keys from compact evidence', () => {
        vi.stubEnv('CONCIERGE_BATCH_NAME_GENDER_ASSERTIVE', 'false');
        try {
            const inputs = [input('first'), input('second', false)];
            const members = inputs.map(value => prepareGenderTriagePlanAccount(value, policy));
            // Captured from the pre-change prompt + media identity, including projected attachment ordinals.
            expect(rawKey(inputs)).toBe('gender-triage:5df887986a185e919e325fe8b0a979bcb15ff6a309d15589f94f253855bd9e7b');
            expect(rawKey(inputs.slice(1))).toBe('gender-triage:ea11f3a567337d2c528082dfb9a1f0f2fecad8a98c806b05380ac3b2223828d1');
            expect(plannedGenderTriageOperationKey(members.toReversed(), policy)).toBe(rawKey(inputs));
            expect(plannedGenderTriageOperationKey(members.slice(1), policy)).toBe(rawKey(inputs.slice(1)));
            expect(JSON.stringify(members)).not.toContain('/9j/');
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('adopts exact legacy ready members and opaque cross-pair claims before assigning untouched candidates', async () => {
        const accounts = Array.from({length: 6}, (_, i) => prepareGenderTriagePlanAccount(input(String(i)), policy))
            .sort((a,b) => a.accountId.localeCompare(b.accountId));
        const historical = [[accounts[0]!], [accounts[1]!,accounts[4]!]].map(rows => ({
            accountIds: rows.map(row => row.accountId), operationKey: plannedGenderTriageOperationKey(rows, policy),
        }));
        const pin = vi.fn<PinProfileGenderPlan>()
            .mockResolvedValueOnce({kind:'history',groups:[historical[0]!,{...historical[1]!, accountIds:null}]})
            .mockImplementation(async (_fence, groups) => ({kind:'pinned', groups:[...groups]}));
        const plan = await planProfileGender(accounts, planFence, pin);
        expect(plan).toEqual(expect.arrayContaining(historical));
        expect(plan.flatMap(row => row.accountIds).sort()).toEqual(accounts.map(row => row.accountId).sort());
        expect(pin).toHaveBeenCalledTimes(2);
    });

    it('blocks missing input and historical overlaps without pinning another operation', async () => {
        const a = prepareGenderTriagePlanAccount(input('a'), policy);
        const b = prepareGenderTriagePlanAccount(input('b'), policy);
        const old = (rows: typeof a[]) => ({ operationKey: plannedGenderTriageOperationKey(rows, policy), accountIds: null });
        for (const history of [[old([a,b])], [old([a]),old([a,b])]]) {
            const pin = vi.fn<PinProfileGenderPlan>().mockResolvedValue({kind:'history',groups:history});
            await expect(planProfileGender(history.length === 1 ? [a] : [a,b], planFence, pin)).rejects.toThrow('PLAN_DRIFT');
            expect(pin).toHaveBeenCalledOnce();
        }
    });
});
