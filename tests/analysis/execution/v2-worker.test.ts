import { VertexAiBudgetCapacityPendingError } from '@/lib/services/ai/vertex-ai-cost-policy';
import { DevLiveVertexBudgetReservationPendingError } from '@/lib/services/dev-ui/live-budget-signals';
import { VertexDispatchWindow } from '@/lib/services/ai/vertex-dispatch-window';
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AI_STAGE_POLICY_LATEST_VERSION } from '@/lib/services/ai/stage-policy';
import {
    ANALYSIS_V2_BOOTSTRAP_JOB_KEY,
    ANALYSIS_V2_RELATIONSHIPS_JOB_KEY,
    ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY,
    analysisV2JobInputHash,
} from '../../../lib/services/analysis/v2-coordinator';
import {
    ANALYSIS_V2_CANDIDATE_SCREENING_JOB_KEY,
    ANALYSIS_V2_FINALIZE_JOB_KEY,
    ANALYSIS_V2_NARRATIVE_JOB_KEY,
    ANALYSIS_V2_PRIMARY_JOIN_JOB_KEY,
    ANALYSIS_V2_REVERSE_LIKES_JOB_KEY,
    buildAnalysisV2DagPlan,
    type AnalysisV2DagRelationshipManifest,
    type AnalysisV2DagState,
} from '../../../lib/services/analysis/v2-dag-planner';
import type { AnalysisV2DagStateStore } from '../../../lib/services/analysis/v2-dag-state-store';
import type { AnalysisV2ProgressReporter } from '../../../lib/services/analysis/v2-progress-reporter';
import { createAnalysisV2ProgressHeartbeat } from '../../../lib/services/analysis/v2-progress-heartbeat';
import type {
    AnalysisV2JobStore,
    ClaimedAnalysisV2Job,
} from '../../../lib/services/analysis/v2-job-store';
import {
    AnalysisV2JobFenceError,
    AnalysisV2JobLeaseBusyError,
} from '../../../lib/services/analysis/v2-job-store';
import { AnalysisV2AiResultRecoveryPendingError } from '../../../lib/services/analysis/v2-ai-result-store';
import {
    AnalysisV2SchedulerContinuationError,
    PROFILE_CONSUMER_READ_TIMEOUT,
} from '../../../lib/services/analysis/v2-ai-scheduler-continuation';
import { createAnalysisV2ProfileBatchReadModel } from '../../../lib/services/analysis/v2-ai-scoring-runtime-deps';
import {
    ANALYSIS_V2_FINALIZER_MAX_ATTEMPTS,
    ANALYSIS_V2_JOB_MAX_ATTEMPTS,
    ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT,
    AnalysisV2JobExecutionError,
    classifyAnalysisV2JobFailure,
    shouldRetryUnclassifiedAnalysisV2Failure,
    executeAnalysisV2DagJob,
    executeAnalysisV2FoundationJob,
    finalizeAnalysisV2TerminalFailure,
    processAnalysisV2TaskDelivery as processAnalysisV2TaskDeliveryImpl,
    type AnalysisV2StageExecutorRegistry,
} from '../../../lib/services/analysis/v2-worker';

const { dispatchFenceRpc } = vi.hoisted(() => ({ dispatchFenceRpc: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: dispatchFenceRpc } }));

const requestId = '123e4567-e89b-42d3-a456-426614174000';
const reservationToken = '223e4567-e89b-42d3-a456-426614174000'; // gitleaks:allow -- UUID fixture
const claimToken = '323e4567-e89b-42d3-a456-426614174000'; // gitleaks:allow -- UUID fixture
const delivery = {
    requestId,
    jobKey: ANALYSIS_V2_BOOTSTRAP_JOB_KEY,
    generation: 1,
    reservationToken,
};
const bootstrapClaim: ClaimedAnalysisV2Job = {
    ...delivery,
    track: 'coordinator',
    kind: 'bootstrap',
    batch: null,
    inputHash: analysisV2JobInputHash(requestId, ANALYSIS_V2_BOOTSTRAP_JOB_KEY),
    claimToken,
    attemptCount: 1,
};

const processAnalysisV2TaskDelivery: typeof processAnalysisV2TaskDeliveryImpl = (
    taskDelivery,
    dependencies = {}
) => processAnalysisV2TaskDeliveryImpl(taskDelivery, {
    terminalFailureIntentLoader: async () => null,
    ...dependencies,
});

function digest(label: string): string {
    return createHash('sha256').update(label, 'utf8').digest('hex');
}

function baseState(): AnalysisV2DagState {
    return {
        schemaVersion: 2,
        requestSnapshotHash: digest('request'),
        planId: 'basic',
        planSnapshotHash: digest('plan'),
        girlfriendExclusion: {
            decisionHash: digest('girlfriend-exclusion'),
            excludedCount: 1,
        },
    };
}

function relationshipManifest(): AnalysisV2DagRelationshipManifest {
    return {
        revision: 1,
        resultHash: digest('relationships'),
        detectedMutualCount: 32,
        publicCount: 31,
        privateCount: 1,
        detailedSelectedPublicCount: 31,
        notScreenedPublicCount: 0,
        profileBatches: [
            { batch: 0, itemCount: 30, inputHash: digest('profile-topology:0') },
            { batch: 1, itemCount: 1, inputHash: digest('profile-topology:1') },
        ],
        privateNameBatches: [
            { batch: 0, itemCount: 1, inputHash: digest('private-topology:0') },
        ],
    };
}

function emptyRelationshipManifest(): AnalysisV2DagRelationshipManifest {
    return {
        revision: 1,
        resultHash: digest('empty-relationships-for-stage-start'),
        detectedMutualCount: 0,
        publicCount: 0,
        privateCount: 0,
        detailedSelectedPublicCount: 0,
        notScreenedPublicCount: 0,
        profileBatches: [],
        privateNameBatches: [],
    };
}

function claimFor(
    state: AnalysisV2DagState,
    jobKey: string,
    overrides: Partial<ClaimedAnalysisV2Job> = {}
): ClaimedAnalysisV2Job {
    const job = buildAnalysisV2DagPlan(requestId, state).jobs
        .find(candidate => candidate.jobKey === jobKey);
    if (!job) throw new Error(`Missing planned job ${jobKey}`);
    return {
        requestId,
        jobKey: job.jobKey,
        track: job.track,
        kind: job.kind,
        batch: job.batch,
        inputHash: job.inputHash,
        generation: 1,
        reservationToken,
        claimToken,
        attemptCount: 1,
        ...overrides,
    };
}

function store(
    claimed: ClaimedAnalysisV2Job = bootstrapClaim,
    overrides: Partial<AnalysisV2JobStore> = {}
): AnalysisV2JobStore {
    return {
        reserveDispatch: vi.fn(),
        rearmDispatch: vi.fn(),
        deferRecovery: vi.fn(),
        markDispatched: vi.fn(),
        claim: vi.fn(async () => claimed),
        deferTerminalCleanup: vi.fn(async () => ({
            released: true,
            status: 'pending' as const,
            attemptCount: claimed.attemptCount,
            requestStatus: 'processing',
        })),
        deferAiCapacity: vi.fn(async () => ({
            released: true,
            status: 'pending' as const,
            attemptCount: claimed.attemptCount - 1,
            requestStatus: 'processing',
        })),
        continueScheduler: vi.fn(async () => ({
            requestId: claimed.requestId,
            jobKey: claimed.jobKey,
            reserved: true,
            generation: claimed.generation + 1,
            reservationToken,
            status: 'pending' as const,
            dispatchState: 'reserved' as const,
            taskName: null,
            attemptCount: claimed.attemptCount - 1,
            requestStatus: 'processing',
        })),
        releaseClaim: vi.fn(async (_claim, failure) => ({
            released: true,
            status: failure?.retryable === false ? 'failed' as const : 'pending' as const,
            attemptCount: 1,
            requestStatus: failure?.retryable === false ? 'failed' : 'processing',
        })),
        completeAndFanout: vi.fn(async () => []),
        listDispatchable: vi.fn(),
        ...overrides,
    };
}

function stateStore(
    state: AnalysisV2DagState | null = baseState(),
    overrides: Partial<AnalysisV2DagStateStore> = {}
): AnalysisV2DagStateStore {
    return {
        initializeScope: vi.fn(async () => {
            if (!state) throw new Error('missing fixture state');
            return state;
        }),
        checkpointManifest: vi.fn(async () => {
            if (!state) throw new Error('missing fixture state');
            return state;
        }),
        load: vi.fn(async () => state),
        ...overrides,
    };
}

function progressReporter(): AnalysisV2ProgressReporter {
    return {
        initialize: vi.fn(async () => null),
        report: vi.fn(async () => null),
    };
}

describe('analysis V2 progress failure isolation', () => {
    it('keeps a paid task successful when bootstrap progress persistence drifts', async () => {
        const jobStore = store(bootstrapClaim);
        const progress = progressReporter();
        progress.initialize = vi.fn(async () => {
            throw new Error(
                'ANALYSIS_V2_PROGRESS_PERSISTENCE_ERROR: checkpoint response drift.'
            );
        });
        const terminalFailureFinalizer = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            stateStore: stateStore(baseState()),
            progressReporter: progress,
            terminalFailureFinalizer,
        })).resolves.toMatchObject({ status: 'completed' });

        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
        expect(jobStore.completeAndFanout).toHaveBeenCalledOnce();
    });

    it('keeps bootstrap successful when initialize transport fails', async () => {
        const jobStore = store(bootstrapClaim);
        const progress = progressReporter();
        progress.initialize = vi.fn(async () => {
            throw new TypeError('fetch failed: ECONNREFUSED');
        });

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            stateStore: stateStore(baseState()),
            progressReporter: progress,
        })).resolves.toMatchObject({ status: 'completed' });

        expect(jobStore.completeAndFanout).toHaveBeenCalledOnce();
    });

    it('keeps a true progress fence fatal so a stale claim cannot advance', async () => {
        const progress = progressReporter();
        progress.initialize = vi.fn(async () => {
            throw new Error('ANALYSIS_V2_PROGRESS_FENCE_MISMATCH');
        });

        await expect(executeAnalysisV2DagJob(bootstrapClaim, {
            stateStore: stateStore(baseState()),
            progressReporter: progress,
        })).rejects.toThrow('ANALYSIS_V2_PROGRESS_FENCE_MISMATCH');
    });

    it('keeps a stage successful when report transport fails before and after execution', async () => {
        const initial = baseState();
        const relationshipClaim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY);
        const completed = { ...initial, relationships: relationshipManifest() };
        let current = initial;
        const dagStore = stateStore(initial, {
            load: vi.fn(async () => current),
            checkpointManifest: vi.fn(async () => {
                current = completed;
                return current;
            }),
        });
        const progress = progressReporter();
        progress.report = vi.fn(async () => {
            throw new TypeError('fetch failed: ECONNREFUSED');
        });
        const executor = vi.fn(async () => ({
            checkpoint: {
                kind: 'relationships' as const,
                manifest: relationshipManifest(),
            },
        }));

        await expect(executeAnalysisV2DagJob(relationshipClaim, {
            stateStore: dagStore,
            executors: { relationships: executor },
            progressReporter: progress,
        })).resolves.toEqual(expect.any(Array));

        expect(executor).toHaveBeenCalledOnce();
        expect(progress.report).toHaveBeenCalledTimes(2);
    });
});

describe('analysis V2 durable DAG worker', () => {
    it('passes the route-selected durable lease to the exact claim', async () => {
        const legacyStore = store(bootstrapClaim);
        await processAnalysisV2TaskDelivery(delivery, {
            store: legacyStore,
            jobLeaseSeconds: 360,
            handler: async () => [],
        });
        expect(legacyStore.claim).toHaveBeenCalledWith(delivery, 360, ANALYSIS_V2_JOB_MAX_ATTEMPTS);

        const currentStore = store(bootstrapClaim);
        await processAnalysisV2TaskDelivery(delivery, {
            store: currentStore,
            jobLeaseSeconds: 600,
            handler: async () => [],
        });
        expect(currentStore.claim).toHaveBeenCalledWith(delivery, 600, ANALYSIS_V2_JOB_MAX_ATTEMPTS);
    });

    it('passes the immutable AI stage policy to the screening executor', async () => {
        const screeningState: AnalysisV2DagState = {
            ...baseState(),
            relationships: {
                revision: 1,
                resultHash: digest('empty-relationships'),
                detectedMutualCount: 0,
                publicCount: 0,
                privateCount: 0,
                detailedSelectedPublicCount: 0,
                notScreenedPublicCount: 0,
                profileBatches: [],
                privateNameBatches: [],
            },
            targetEvidence: {
                revision: 1,
                resultHash: digest('empty-target-evidence'),
                interactorCount: 0,
            },
            primaryJoin: {
                revision: 1,
                resultHash: digest('empty-primary-join'),
                verifiedFemaleCount: 0,
            },
        };
        const screeningClaim = claimFor(
            screeningState,
            ANALYSIS_V2_CANDIDATE_SCREENING_JOB_KEY
        );
        const executor = vi.fn(async context => {
            expect(context.aiStagePolicyVersion).toBe(AI_STAGE_POLICY_LATEST_VERSION);
            expect(context.riskPolicyVersion).toBe('risk-policy-v2.5');
            throw new Error('SCREENING_EXECUTOR_REACHED');
        });

        await expect(executeAnalysisV2DagJob(screeningClaim, {
            stateStore: stateStore(screeningState),
            executors: { screening: executor },
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => AI_STAGE_POLICY_LATEST_VERSION),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.5'),
            },
        })).rejects.toThrow('SCREENING_EXECUTOR_REACHED');

        expect(executor).toHaveBeenCalledOnce();
    });

    it('lets the primary join read the pinned paid gender rule without loading the AI policy', async () => {
        const joinState: AnalysisV2DagState = {
            ...baseState(),
            relationships: {
                revision: 1,
                resultHash: digest('empty-relationships'),
                detectedMutualCount: 0,
                publicCount: 0,
                privateCount: 0,
                detailedSelectedPublicCount: 0,
                notScreenedPublicCount: 0,
                profileBatches: [],
                privateNameBatches: [],
            },
            targetEvidence: {
                revision: 1,
                resultHash: digest('empty-target-evidence'),
                interactorCount: 0,
            },
        };
        const loadAiStagePolicyVersion = vi.fn(async () => AI_STAGE_POLICY_LATEST_VERSION);
        const loadAiRuntimePolicy = vi.fn(async () => ({
            snapshot: { aiStage: AI_STAGE_POLICY_LATEST_VERSION },
            followupOutputHeadroom: false,
            paidGenderRuleV2: true as const,
        }));
        const executor = vi.fn(async context => {
            expect(context.aiStagePolicyVersion).toBeNull();
            expect(loadAiRuntimePolicy).not.toHaveBeenCalled();
            await expect(context.loadPaidGenderRuleV2()).resolves.toBe(true);
            throw new Error('PRIMARY_JOIN_EXECUTOR_REACHED');
        });

        await expect(executeAnalysisV2DagJob(claimFor(joinState, ANALYSIS_V2_PRIMARY_JOIN_JOB_KEY), {
            stateStore: stateStore(joinState),
            executors: { primary_join: executor },
            aiPolicyStore: {
                loadAiStagePolicyVersion,
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.5'),
                loadAiRuntimePolicy,
            },
        })).rejects.toThrow('PRIMARY_JOIN_EXECUTOR_REACHED');

        expect(executor).toHaveBeenCalledOnce();
        expect(loadAiRuntimePolicy).toHaveBeenCalledWith(requestId);
        expect(loadAiStagePolicyVersion).not.toHaveBeenCalled();
    });

    it('blocks a cross-version AI stage before invoking its executor', async () => {
        const relationshipState: AnalysisV2DagState = {
            ...baseState(),
            relationships: relationshipManifest(),
        };
        const fetchJob = buildAnalysisV2DagPlan(requestId, relationshipState).jobs
            .find(job => job.jobKey === 'track:profiles:batch:0');
        if (!fetchJob) throw new Error('Missing profile fetch fixture job');
        const initial: AnalysisV2DagState = {
            ...relationshipState,
            profileFetchBatches: [{
                batch: 0,
                itemCount: relationshipState.relationships!.profileBatches[0]!.itemCount,
                producerInputHash: fetchJob.inputHash,
                revision: 1,
                resultHash: digest('profile-fetch-result:0'),
            }],
        };
        const profileAiClaim = claimFor(initial, 'track:profile-ai:batch:0');
        const executor = vi.fn();
        const loadAiStagePolicyVersion = vi.fn(async () => 'ai-stage-policy-v2.3');

        await expect(executeAnalysisV2DagJob(profileAiClaim, {
            stateStore: stateStore(initial),
            executors: { profile_ai: executor },
            aiPolicyStore: {
                loadAiStagePolicyVersion,
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.4'),
            },
        })).rejects.toMatchObject({
            code: 'ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH',
            disposition: 'permanent',
        });

        expect(loadAiStagePolicyVersion).toHaveBeenCalledWith(requestId);
        expect(executor).not.toHaveBeenCalled();
    });

    it.each([
        ['ai-stage-policy-v2.11', 'ai-scheduler-v1', true],
        ['ai-stage-policy-v2.12', 'ai-scheduler-v1', false],
        ['ai-stage-policy-v2.11', undefined, false],
    ] as const)('passes the pinned LOW feature level only on v2.11 scheduler-v1 (%s, %s)', async (
        aiStage, scheduler, accepted,
    ) => {
        const relationshipState: AnalysisV2DagState = {
            ...baseState(), relationships: relationshipManifest(),
        };
        const fetchJob = buildAnalysisV2DagPlan(requestId, relationshipState).jobs
            .find(job => job.jobKey === 'track:profiles:batch:0');
        if (!fetchJob) throw new Error('Missing profile fetch fixture job');
        const initial: AnalysisV2DagState = {
            ...relationshipState,
            profileFetchBatches: [{
                batch: 0,
                itemCount: relationshipState.relationships!.profileBatches[0]!.itemCount,
                producerInputHash: fetchJob.inputHash,
                revision: 1,
                resultHash: digest('profile-fetch-result:0'),
            }],
        };
        const executor = vi.fn(async context => {
            expect(context.featureThinkingLevel).toBe('LOW');
            throw new Error('PROFILE_AI_EXECUTOR_REACHED');
        });
        const execution = executeAnalysisV2DagJob(claimFor(initial, 'track:profile-ai:batch:0'), {
            stateStore: stateStore(initial),
            executors: { profile_ai: executor },
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => aiStage),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.5'),
                loadAiRuntimePolicy: vi.fn(async () => ({
                    snapshot: {
                        pipeline: 'v2', risk: 'risk-policy-v2.5', aiStage,
                        ...(scheduler ? { scheduler } : {}),
                    },
                    followupOutputHeadroom: false,
                    featureThinkingLevel: 'LOW' as const,
                })),
            },
        });
        if (accepted) {
            await expect(execution).rejects.toThrow('PROFILE_AI_EXECUTOR_REACHED');
            expect(executor).toHaveBeenCalledOnce();
        } else {
            await expect(execution).rejects.toMatchObject({
                code: 'ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH',
                disposition: 'permanent',
            });
            expect(executor).not.toHaveBeenCalled();
        }
    });

    it.each([
        ['ai-stage-policy-v2.11', 'ai-scheduler-v1', true, 'featureSubjectScreen'],
        ['ai-stage-policy-v2.12', 'ai-scheduler-v1', false, 'featureSubjectScreen'],
        ['ai-stage-policy-v2.11', undefined, false, 'featureSubjectScreen'],
        ['ai-stage-policy-v2.11', 'ai-scheduler-v1', true, 'profileTextGenderRule'],
        ['ai-stage-policy-v2.12', 'ai-scheduler-v1', false, 'profileTextGenderRule'],
        ['ai-stage-policy-v2.11', undefined, false, 'profileTextGenderRule'],
    ] as const)('passes a pinned profile marker only on v2.11 scheduler-v1 (%s, %s, accepted %s, %s)', async (
        aiStage, scheduler, accepted, marker,
    ) => {
        const pins = marker === 'featureSubjectScreen'
            ? { featureSubjectScreen: 'nonpersonal-subject-v1' as const }
            : { profileTextGenderRule: 'korean-name-pet-text-v1' as const };
        const relationshipState: AnalysisV2DagState = {
            ...baseState(), relationships: relationshipManifest(),
        };
        const fetchJob = buildAnalysisV2DagPlan(requestId, relationshipState).jobs
            .find(job => job.jobKey === 'track:profiles:batch:0');
        if (!fetchJob) throw new Error('Missing profile fetch fixture job');
        const initial: AnalysisV2DagState = {
            ...relationshipState,
            profileFetchBatches: [{
                batch: 0,
                itemCount: relationshipState.relationships!.profileBatches[0]!.itemCount,
                producerInputHash: fetchJob.inputHash,
                revision: 1,
                resultHash: digest('profile-fetch-result:0'),
            }],
        };
        const executor = vi.fn(async context => {
            expect(context).toMatchObject(pins);
            throw new Error('PROFILE_AI_EXECUTOR_REACHED');
        });
        const execution = executeAnalysisV2DagJob(claimFor(initial, 'track:profile-ai:batch:0'), {
            stateStore: stateStore(initial),
            executors: { profile_ai: executor },
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => aiStage),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.5'),
                loadAiRuntimePolicy: vi.fn(async () => ({
                    snapshot: {
                        pipeline: 'v2', risk: 'risk-policy-v2.5', aiStage,
                        ...(scheduler ? { scheduler } : {}),
                    },
                    followupOutputHeadroom: false,
                    ...pins,
                })),
            },
        });
        if (accepted) {
            await expect(execution).rejects.toThrow('PROFILE_AI_EXECUTOR_REACHED');
            expect(executor).toHaveBeenCalledOnce();
        } else {
            await expect(execution).rejects.toMatchObject({
                code: 'ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH',
                disposition: 'permanent',
            });
            expect(executor).not.toHaveBeenCalled();
        }
    });

    it.each([
        ['ai-stage-policy-v2.11', 'ai-scheduler-v1', 'LOW', true],
        ['ai-stage-policy-v2.11', 'ai-scheduler-v1', undefined, false],
        ['ai-stage-policy-v2.12', 'ai-scheduler-v1', 'LOW', false],
        ['ai-stage-policy-v2.11', undefined, 'LOW', false],
    ] as const)('passes the pinned feed media marker only on v2.11 scheduler-v1 with LOW (%s, %s, %s)', async (
        aiStage, scheduler, thinking, accepted,
    ) => {
        const relationshipState: AnalysisV2DagState = {
            ...baseState(), relationships: relationshipManifest(),
        };
        const fetchJob = buildAnalysisV2DagPlan(requestId, relationshipState).jobs
            .find(job => job.jobKey === 'track:profiles:batch:0');
        if (!fetchJob) throw new Error('Missing profile fetch fixture job');
        const initial: AnalysisV2DagState = {
            ...relationshipState,
            profileFetchBatches: [{
                batch: 0,
                itemCount: relationshipState.relationships!.profileBatches[0]!.itemCount,
                producerInputHash: fetchJob.inputHash,
                revision: 1,
                resultHash: digest('profile-fetch-result:0'),
            }],
        };
        const executor = vi.fn(async context => {
            expect(context.featureFeedMediaResolution).toBe('LOW');
            expect(context.featureThinkingLevel).toBe('LOW');
            throw new Error('PROFILE_AI_EXECUTOR_REACHED');
        });
        const execution = executeAnalysisV2DagJob(claimFor(initial, 'track:profile-ai:batch:0'), {
            stateStore: stateStore(initial),
            executors: { profile_ai: executor },
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => aiStage),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.5'),
                loadAiRuntimePolicy: vi.fn(async () => ({
                    snapshot: {
                        pipeline: 'v2', risk: 'risk-policy-v2.5', aiStage,
                        ...(scheduler ? { scheduler } : {}),
                    },
                    followupOutputHeadroom: false,
                    ...(thinking ? { featureThinkingLevel: thinking } : {}),
                    featureFeedMediaResolution: 'LOW' as const,
                })),
            },
        });
        if (accepted) {
            await expect(execution).rejects.toThrow('PROFILE_AI_EXECUTOR_REACHED');
            expect(executor).toHaveBeenCalledOnce();
        } else {
            await expect(execution).rejects.toMatchObject({
                code: 'ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH',
                disposition: 'permanent',
            });
            expect(executor).not.toHaveBeenCalled();
        }
    });

    it('passes scheduler capability only from the exact immutable request snapshot', async () => {
        const relationshipState: AnalysisV2DagState = {
            ...baseState(), relationships: relationshipManifest(),
        };
        const fetchJob = buildAnalysisV2DagPlan(requestId, relationshipState).jobs
            .find(job => job.jobKey === 'track:profiles:batch:0');
        if (!fetchJob) throw new Error('Missing profile fetch fixture job');
        const initial: AnalysisV2DagState = {
            ...relationshipState,
            profileFetchBatches: [{
                batch: 0,
                itemCount: relationshipState.relationships!.profileBatches[0]!.itemCount,
                producerInputHash: fetchJob.inputHash,
                revision: 1,
                resultHash: digest('profile-fetch-result:0'),
            }],
        };
        const claim = claimFor(initial, 'track:profile-ai:batch:0');
        const persisted: AnalysisV2DagState = {
            ...initial,
            profileAiBatches: [{
                batch: 0,
                itemCount: 30,
                producerInputHash: claim.inputHash,
                revision: 1,
                resultHash: digest('profile-ai-result:0'),
            }],
        };
        const executor = vi.fn(async () => ({
            checkpoint: {
                kind: 'profile_ai_batch' as const,
                manifest: persisted.profileAiBatches![0]!,
            },
        }));
        const loadPolicyVersionsSnapshot = vi.fn(async () => ({
            pipeline: 'v2', risk: 'risk-policy-v2.4',
            aiStage: AI_STAGE_POLICY_LATEST_VERSION,
            scheduler: 'ai-scheduler-v1',
        }));

        await expect(executeAnalysisV2DagJob(claim, {
            stateStore: stateStore(initial, {
                checkpointManifest: vi.fn(async () => persisted),
                load: vi.fn()
                    .mockResolvedValueOnce(initial)
                    .mockResolvedValue(persisted),
            }),
            executors: { profile_ai: executor },
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => AI_STAGE_POLICY_LATEST_VERSION),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.4'),
                loadPolicyVersionsSnapshot,
            },
        })).resolves.toEqual(expect.any(Array));
        expect(loadPolicyVersionsSnapshot).toHaveBeenCalledWith(requestId);
        expect(executor).toHaveBeenCalledWith(expect.objectContaining({
            schedulerCapability: 'scheduler-v1',
        }));

        const malformedExecutor = vi.fn();
        await expect(executeAnalysisV2DagJob(claim, {
            stateStore: stateStore(initial),
            executors: { profile_ai: malformedExecutor },
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => AI_STAGE_POLICY_LATEST_VERSION),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.4'),
                loadPolicyVersionsSnapshot: vi.fn(async () => ({
                    pipeline: 'v2',
                    risk: 'risk-policy-v2.4',
                    aiStage: AI_STAGE_POLICY_LATEST_VERSION,
                    scheduler: 'ai-scheduler-v2',
                })),
            },
        })).rejects.toMatchObject({
            code: 'ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH',
            disposition: 'permanent',
        });
        expect(malformedExecutor).not.toHaveBeenCalled();
    });

    it('confirms provider cleanup before invoking the request failure RPC', async () => {
        const order: string[] = [];
        const prepareProviderRuns = vi.fn(async input => {
            order.push('provider');
            expect(input).toEqual({
                requestId,
                jobKey: bootstrapClaim.jobKey,
                claimToken,
                jobInputHash: bootstrapClaim.inputHash,
                errorCode: 'JOB_ATTEMPTS_EXHAUSTED',
            });
            return {
                scanned: 1,
                settled: 1,
                failed: 0,
                unconfirmedStarts: 0,
                hasMore: false,
            };
        });
        const failRequest = vi.fn(async () => {
            order.push('request');
        });

        await finalizeAnalysisV2TerminalFailure(
            bootstrapClaim,
            'JOB_ATTEMPTS_EXHAUSTED',
            { prepareProviderRuns, failRequest }
        );
        expect(order).toEqual(['provider', 'request']);
    });

    it('never invokes request failure when provider cleanup is unresolved', async () => {
        const failRequest = vi.fn();
        await expect(finalizeAnalysisV2TerminalFailure(
            bootstrapClaim,
            'JOB_ATTEMPTS_EXHAUSTED',
            {
                prepareProviderRuns: async () => {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED');
                },
                failRequest,
            }
        )).rejects.toThrow('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED');
        expect(failRequest).not.toHaveBeenCalled();
    });

    it('resumes the original persisted terminal failure without rerunning a job or changing its code', async () => {
        const handler = vi.fn();
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const terminalFailureIntentLoader = vi.fn(async () => 'ORIGINAL_PROVIDER_FAILURE');

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: store({ ...bootstrapClaim, attemptCount: 7 }),
            handler,
            terminalFailureIntentLoader,
            terminalFailureFinalizer,
            terminalMediaCleanup: vi.fn(async () => undefined),
        })).resolves.toEqual({
            status: 'failed',
            errorCode: 'ORIGINAL_PROVIDER_FAILURE',
        });
        expect(handler).not.toHaveBeenCalled();
        expect(terminalFailureFinalizer).toHaveBeenCalledWith(
            expect.objectContaining({ claimToken }),
            'ORIGINAL_PROVIDER_FAILURE'
        );
        expect(terminalFailureFinalizer).not.toHaveBeenCalledWith(
            expect.anything(),
            'JOB_ATTEMPTS_EXHAUSTED'
        );
    });

    it('takes over a live crashed failure owner through the intent-owned recovery fence', async () => {
        const recoveredClaim = {
            ...bootstrapClaim,
            claimToken: '423e4567-e89b-42d3-a456-426614174000',
        };
        const jobStore = store(bootstrapClaim, {
            claim: vi.fn(async () => { throw new AnalysisV2JobLeaseBusyError(); }),
            takeoverTerminalFailure: vi.fn(async () => recoveredClaim),
        });
        const terminalFailureFinalizer = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: vi.fn(),
            terminalFailureIntentLoader: vi.fn(async () => 'ORIGINAL_PROVIDER_FAILURE'),
            terminalFailureFinalizer,
            terminalMediaCleanup: vi.fn(async () => undefined),
        })).resolves.toEqual({
            status: 'failed',
            errorCode: 'ORIGINAL_PROVIDER_FAILURE',
        });
        expect(jobStore.takeoverTerminalFailure).toHaveBeenCalledWith(
            delivery,
            undefined,
        );
        expect(terminalFailureFinalizer).toHaveBeenCalledWith(
            recoveredClaim,
            'ORIGINAL_PROVIDER_FAILURE',
        );
    });

    it('defers a new permanent failure while provider cleanup is still pending', async () => {
        const jobStore = store(bootstrapClaim);
        const terminalMediaCleanup = vi.fn(async () => undefined);
        const terminalFailureFinalizer = vi.fn(async () => {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED');
        });

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw new Error('SCRAPING_PROVIDER_QUOTA_ERROR');
            },
            terminalFailureFinalizer,
            terminalMediaCleanup,
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED',
        });
        expect(terminalFailureFinalizer).toHaveBeenCalledWith(
            bootstrapClaim,
            'SCRAPING_PROVIDER_QUOTA_ERROR'
        );
        expect(jobStore.deferTerminalCleanup).toHaveBeenCalledWith(bootstrapClaim);
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(terminalMediaCleanup).not.toHaveBeenCalled();
    });

    it('defers a sibling whose concurrent terminal failure loses the cleanup-intent race', async () => {
        const jobStore = store(bootstrapClaim);
        const terminalMediaCleanup = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw new Error('SCRAPING_PROVIDER_QUOTA_ERROR');
            },
            terminalFailureFinalizer: async () => {
                throw new Error('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_INTENT_CONFLICT');
            },
            terminalMediaCleanup,
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED',
        });
        expect(jobStore.deferTerminalCleanup).toHaveBeenCalledWith(bootstrapClaim);
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(terminalMediaCleanup).not.toHaveBeenCalled();
    });

    it('defers a persisted terminal failure while provider cleanup is still pending', async () => {
        const jobStore = store(bootstrapClaim);
        const handler = vi.fn();
        const terminalMediaCleanup = vi.fn(async () => undefined);
        const terminalFailureFinalizer = vi.fn(async () => {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED');
        });

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler,
            terminalFailureIntentLoader: async () => 'ORIGINAL_PROVIDER_FAILURE',
            terminalFailureFinalizer,
            terminalMediaCleanup,
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED',
        });
        expect(handler).not.toHaveBeenCalled();
        expect(terminalFailureFinalizer).toHaveBeenCalledWith(
            bootstrapClaim,
            'ORIGINAL_PROVIDER_FAILURE'
        );
        expect(jobStore.deferTerminalCleanup).toHaveBeenCalledWith(bootstrapClaim);
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(terminalMediaCleanup).not.toHaveBeenCalled();
    });

    it('defers the claim when loading a sibling terminal intent requires provider cleanup', async () => {
        const jobStore = store(bootstrapClaim);
        const handler = vi.fn();
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const terminalMediaCleanup = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler,
            terminalFailureIntentLoader: async () => {
                throw new Error('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED');
            },
            terminalFailureFinalizer,
            terminalMediaCleanup,
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED',
        });
        expect(jobStore.deferTerminalCleanup).toHaveBeenCalledWith(bootstrapClaim);
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(handler).not.toHaveBeenCalled();
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
        expect(terminalMediaCleanup).not.toHaveBeenCalled();
    });

    it('fails closed when loading a terminal failure intent throws an unrelated error', async () => {
        const jobStore = store(bootstrapClaim);
        const handler = vi.fn();

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler,
            terminalFailureIntentLoader: async () => {
                throw new Error('unexpected intent load failure');
            },
        })).rejects.toThrow('unexpected intent load failure');
        expect(jobStore.deferTerminalCleanup).not.toHaveBeenCalled();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(handler).not.toHaveBeenCalled();
    });

    it('fails closed when terminal failure finalization throws an unrelated error', async () => {
        const jobStore = store(bootstrapClaim);
        const terminalMediaCleanup = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw new Error('SCRAPING_PROVIDER_QUOTA_ERROR');
            },
            terminalFailureFinalizer: async () => {
                throw new Error('unexpected finalizer failure');
            },
            terminalMediaCleanup,
        })).rejects.toThrow('unexpected finalizer failure');
        expect(jobStore.deferTerminalCleanup).not.toHaveBeenCalled();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(terminalMediaCleanup).not.toHaveBeenCalled();
    });

    it('defers cleanup without consuming another handler attempt on the final attempt', async () => {
        const finalAttemptClaim = {
            ...bootstrapClaim,
            attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
        };
        const jobStore = store(finalAttemptClaim);
        const terminalMediaCleanup = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw new Error('SCRAPING_PROVIDER_QUOTA_ERROR');
            },
            terminalFailureFinalizer: async () => {
                throw new Error('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED');
            },
            terminalMediaCleanup,
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED',
        });
        expect(jobStore.deferTerminalCleanup).toHaveBeenCalledWith(finalAttemptClaim);
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(terminalMediaCleanup).not.toHaveBeenCalled();
    });

    it.each([
        'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED: detail',
        'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_NOT_READY',
    ])('fails closed on a near-match provider cleanup error: %s', async errorMessage => {
        const jobStore = store(bootstrapClaim);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw new Error('SCRAPING_PROVIDER_QUOTA_ERROR');
            },
            terminalFailureFinalizer: async () => {
                throw new Error(errorMessage);
            },
        })).rejects.toThrow(errorMessage);
        expect(jobStore.deferTerminalCleanup).not.toHaveBeenCalled();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
    });

    it('initializes bootstrap under its live claim and fans out canonical root jobs', async () => {
        const dagStore = stateStore();
        const progress = progressReporter();
        const jobStore = store(bootstrapClaim, {
            completeAndFanout: vi.fn(async () => [
                { requestId, jobKey: ANALYSIS_V2_RELATIONSHIPS_JOB_KEY },
                { requestId, jobKey: ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY },
            ]),
        });
        const dispatch = vi.fn()
            .mockResolvedValueOnce('enqueued')
            .mockRejectedValueOnce(new Error('queue unavailable'));

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            stateStore: dagStore,
            progressReporter: progress,
            dispatch,
        })).resolves.toEqual({
            status: 'completed',
            successorCount: 2,
            pendingRecoveryCount: 1,
        });
        expect(dagStore.initializeScope).toHaveBeenCalledWith({
            requestId,
            jobKey: ANALYSIS_V2_BOOTSTRAP_JOB_KEY,
            inputHash: bootstrapClaim.inputHash,
            claimToken,
        });
        expect(progress.initialize).toHaveBeenCalledWith({
            claim: bootstrapClaim,
            state: baseState(),
        });
        expect(jobStore.completeAndFanout).toHaveBeenCalledWith(
            bootstrapClaim,
            expect.arrayContaining([
                expect.objectContaining({ jobKey: ANALYSIS_V2_RELATIONSHIPS_JOB_KEY }),
                expect.objectContaining({ jobKey: ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY }),
            ])
        );
        const successors = vi.mocked(jobStore.completeAndFanout).mock.calls[0][1];
        expect(successors[0].inputHash).not.toBe(
            analysisV2JobInputHash(requestId, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY)
        );
        expect(dispatch).toHaveBeenCalledTimes(2);
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
    });

    it('does not run or fan out an already-terminal delivery', async () => {
        const jobStore = store(bootstrapClaim, { claim: vi.fn(async () => null) });
        const handler = vi.fn();
        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler,
        })).resolves.toEqual({ status: 'already_terminal' });
        expect(handler).not.toHaveBeenCalled();
        expect(jobStore.completeAndFanout).not.toHaveBeenCalled();
    });

    it('rejects a corrupted bootstrap input before initializing durable scope', async () => {
        const dagStore = stateStore();
        await expect(executeAnalysisV2FoundationJob({
            ...bootstrapClaim,
            inputHash: '0'.repeat(64),
        }, { stateStore: dagStore })).rejects.toMatchObject({
            code: 'ANALYSIS_V2_JOB_INPUT_MISMATCH',
            retryable: false,
        });
        expect(dagStore.initializeScope).not.toHaveBeenCalled();
    });

    it('fails a non-bootstrap job when its canonical scope is missing', async () => {
        const initial = baseState();
        const relationshipClaim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY);
        const jobStore = store(relationshipClaim);
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const terminalMediaCleanup = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: relationshipClaim.jobKey,
        }, {
            store: jobStore,
            stateStore: stateStore(null),
            terminalFailureFinalizer,
            terminalMediaCleanup,
        })).resolves.toEqual({
            status: 'failed',
            errorCode: 'ANALYSIS_V2_DAG_SCOPE_MISSING',
        });
        expect(terminalFailureFinalizer).toHaveBeenCalledWith(
            relationshipClaim,
            'ANALYSIS_V2_DAG_SCOPE_MISSING'
        );
        expect(terminalMediaCleanup).toHaveBeenCalledOnce();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
    });

    it('retries a known dynamic job whose producer checkpoint is not ready', async () => {
        const notReadyClaim: ClaimedAnalysisV2Job = {
            ...bootstrapClaim,
            jobKey: 'track:profiles:batch:0',
            track: 'profiles',
            kind: 'profile_fetch',
            batch: 0,
            inputHash: digest('not-ready-profile'),
        };
        const jobStore = store(notReadyClaim);

        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: notReadyClaim.jobKey,
        }, {
            store: jobStore,
            stateStore: stateStore(),
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_JOB_DEPENDENCY_NOT_READY',
        });
        expect(jobStore.releaseClaim).toHaveBeenCalledWith(
            notReadyClaim,
            expect.objectContaining({ retryable: true })
        );
    });

    it('rejects exact input and durable job-definition drift before stage execution', async () => {
        const initial = baseState();
        const canonical = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY);
        const executor = vi.fn();
        const executors = { relationships: executor } as AnalysisV2StageExecutorRegistry;
        const terminalFailureFinalizer = vi.fn(async () => undefined);

        for (const drifted of [
            { ...canonical, inputHash: digest('drifted-input') },
            { ...canonical, track: 'target_evidence' },
        ]) {
            const jobStore = store(drifted);
            await expect(processAnalysisV2TaskDelivery({
                ...delivery,
                jobKey: drifted.jobKey,
            }, {
                store: jobStore,
                stateStore: stateStore(initial),
                executors,
                terminalFailureFinalizer,
            })).resolves.toMatchObject({ status: 'failed' });
        }
        expect(executor).not.toHaveBeenCalled();
        expect(terminalFailureFinalizer).toHaveBeenCalledTimes(2);
    });

    it('persists a stage checkpoint, reloads state, and derives dynamic batch fanout', async () => {
        const initial = baseState();
        const manifest = relationshipManifest();
        const completed: AnalysisV2DagState = { ...initial, relationships: manifest };
        const relationshipClaim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY);
        let current = initial;
        const dagStore = stateStore(initial, {
            load: vi.fn(async () => current),
            checkpointManifest: vi.fn(async () => {
                current = completed;
                return current;
            }),
        });
        const executor = vi.fn(async () => ({
            checkpoint: { kind: 'relationships' as const, manifest },
        }));
        const progress = progressReporter();
        const jobStore = store(relationshipClaim);

        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: relationshipClaim.jobKey,
        }, {
            store: jobStore,
            stateStore: dagStore,
            executors: { relationships: executor },
            progressReporter: progress,
        })).resolves.toEqual({
            status: 'completed',
            successorCount: 0,
            pendingRecoveryCount: 0,
        });
        expect(executor).toHaveBeenCalledWith(expect.objectContaining({
            stage: 'relationships',
            claim: relationshipClaim,
            state: initial,
        }));
        expect(dagStore.checkpointManifest).toHaveBeenCalledWith(
            relationshipClaim,
            { kind: 'relationships', manifest }
        );
        expect(dagStore.load).toHaveBeenCalledTimes(2);
        expect(progress.report).toHaveBeenCalledWith({
            claim: relationshipClaim,
            state: completed,
            stage: 'relationships',
        });
        const fanout = vi.mocked(jobStore.completeAndFanout).mock.calls[0][1];
        expect(fanout.map(job => job.jobKey)).toEqual([
            'track:profiles:batch:0',
            'track:profiles:batch:1',
            'track:private-names:batch:0',
        ]);
        expect(fanout.every(job => job.requiredJobKeys?.includes(relationshipClaim.jobKey)))
            .toBe(true);
    });

    it('reports a concrete stage before an unresolved target-evidence executor', async () => {
        const initial: AnalysisV2DagState = {
            ...baseState(),
            relationships: relationshipManifest(),
        };
        const targetClaim = claimFor(initial, ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY);
        const targetManifest = {
            revision: 1,
            resultHash: digest('target-evidence-before-resolution'),
            interactorCount: 2,
        };
        const completed: AnalysisV2DagState = {
            ...initial,
            targetEvidence: targetManifest,
        };
        let current = initial;
        const dagStore = stateStore(initial, {
            load: vi.fn(async () => current),
            checkpointManifest: vi.fn(async () => {
                current = completed;
                return current;
            }),
        });
        const result = {
            checkpoint: {
                kind: 'target_evidence' as const,
                manifest: targetManifest,
            },
        };
        let resolveExecutor: ((value: typeof result) => void) | undefined;
        const executor: NonNullable<AnalysisV2StageExecutorRegistry['target_evidence']> =
            vi.fn(() => new Promise<typeof result>(resolve => {
                resolveExecutor = resolve;
            }));
        const progress = progressReporter();

        const running = executeAnalysisV2DagJob(targetClaim, {
            stateStore: dagStore,
            executors: { target_evidence: executor },
            progressReporter: progress,
        });
        await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
        expect(progress.report).toHaveBeenCalledExactlyOnceWith({
            claim: targetClaim,
            state: initial,
            stage: 'target_evidence',
            includeStageEvent: false,
        });
        expect(vi.mocked(progress.report).mock.invocationCallOrder[0])
            .toBeLessThan(vi.mocked(executor).mock.invocationCallOrder[0]!);

        resolveExecutor?.(result);
        await expect(running).resolves.toEqual(expect.any(Array));
        expect(executor).toHaveBeenCalledOnce();
        expect(progress.report).toHaveBeenCalledTimes(2);
    });

    it('reports a concrete stage before an unresolved reverse-likes executor', async () => {
        const initial: AnalysisV2DagState = {
            ...baseState(),
            relationships: emptyRelationshipManifest(),
            targetEvidence: {
                revision: 1,
                resultHash: digest('target-evidence-for-reverse-start'),
                interactorCount: 0,
            },
            primaryJoin: {
                revision: 1,
                resultHash: digest('primary-join-for-reverse-start'),
                verifiedFemaleCount: 0,
            },
            screening: {
                revision: 1,
                resultHash: digest('screening-for-reverse-start'),
                verifiedFemaleCount: 0,
                shortlistCount: 0,
                shortlistHash: digest('shortlist-for-reverse-start'),
            },
        };
        const reverseClaim = claimFor(initial, ANALYSIS_V2_REVERSE_LIKES_JOB_KEY);
        const reverseManifest = {
            revision: 1,
            resultHash: digest('reverse-likes-before-resolution'),
            shortlistCount: 0,
        };
        const completed: AnalysisV2DagState = {
            ...initial,
            reverseLikes: reverseManifest,
        };
        let current = initial;
        const dagStore = stateStore(initial, {
            load: vi.fn(async () => current),
            checkpointManifest: vi.fn(async () => {
                current = completed;
                return current;
            }),
        });
        const result = {
            checkpoint: {
                kind: 'reverse_likes' as const,
                manifest: reverseManifest,
            },
        };
        let resolveExecutor: ((value: typeof result) => void) | undefined;
        const executor: NonNullable<AnalysisV2StageExecutorRegistry['reverse_likes']> =
            vi.fn(() => new Promise<typeof result>(resolve => {
                resolveExecutor = resolve;
            }));
        const progress = progressReporter();

        const running = executeAnalysisV2DagJob(reverseClaim, {
            stateStore: dagStore,
            executors: { reverse_likes: executor },
            progressReporter: progress,
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => AI_STAGE_POLICY_LATEST_VERSION),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.4'),
            },
        });
        await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
        expect(progress.report).toHaveBeenCalledExactlyOnceWith({
            claim: reverseClaim,
            state: initial,
            stage: 'reverse_likes',
            includeStageEvent: false,
        });
        expect(vi.mocked(progress.report).mock.invocationCallOrder[0])
            .toBeLessThan(vi.mocked(executor).mock.invocationCallOrder[0]!);

        resolveExecutor?.(result);
        await expect(running).resolves.toEqual(expect.any(Array));
        expect(executor).toHaveBeenCalledOnce();
        expect(progress.report).toHaveBeenCalledTimes(2);
    });

    it('reports a concrete stage before an unresolved narrative executor', async () => {
        const initial: AnalysisV2DagState = {
            ...baseState(),
            relationships: emptyRelationshipManifest(),
            targetEvidence: {
                revision: 1,
                resultHash: digest('target-evidence-for-narrative-start'),
                interactorCount: 0,
            },
            primaryJoin: {
                revision: 1,
                resultHash: digest('primary-join-for-narrative-start'),
                verifiedFemaleCount: 0,
            },
            screening: {
                revision: 1,
                resultHash: digest('screening-for-narrative-start'),
                verifiedFemaleCount: 0,
                shortlistCount: 0,
                shortlistHash: digest('shortlist-for-narrative-start'),
            },
            reverseLikes: {
                revision: 1,
                resultHash: digest('reverse-likes-for-narrative-start'),
                shortlistCount: 0,
            },
            partnerSafety: {
                revision: 1,
                resultHash: digest('partner-safety-for-narrative-start'),
                shortlistCount: 0,
            },
            finalScore: {
                revision: 1,
                resultHash: digest('final-score-for-narrative-start'),
                featuredHighRiskCount: 0,
                narrativeCount: 0,
                narrativeBatchHash: digest('narrative-batch-for-narrative-start'),
            },
        };
        const narrativeClaim = claimFor(initial, ANALYSIS_V2_NARRATIVE_JOB_KEY);
        const narrativeManifest = {
            revision: 1,
            resultHash: digest('narrative-before-resolution'),
            narrativeCount: 0,
        };
        const completed: AnalysisV2DagState = {
            ...initial,
            narrative: narrativeManifest,
        };
        let current = initial;
        const dagStore = stateStore(initial, {
            load: vi.fn(async () => current),
            checkpointManifest: vi.fn(async () => {
                current = completed;
                return current;
            }),
        });
        const result = {
            checkpoint: {
                kind: 'narrative' as const,
                manifest: narrativeManifest,
            },
        };
        let resolveExecutor: ((value: typeof result) => void) | undefined;
        const executor: NonNullable<AnalysisV2StageExecutorRegistry['narrative']> =
            vi.fn(() => new Promise<typeof result>(resolve => {
                resolveExecutor = resolve;
            }));
        const progress = progressReporter();

        const running = executeAnalysisV2DagJob(narrativeClaim, {
            stateStore: dagStore,
            executors: { narrative: executor },
            progressReporter: progress,
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => AI_STAGE_POLICY_LATEST_VERSION),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.4'),
            },
        });
        await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
        expect(progress.report).toHaveBeenCalledExactlyOnceWith({
            claim: narrativeClaim,
            state: initial,
            stage: 'narrative',
            includeStageEvent: false,
        });
        expect(vi.mocked(progress.report).mock.invocationCallOrder[0])
            .toBeLessThan(vi.mocked(executor).mock.invocationCallOrder[0]!);

        resolveExecutor?.(result);
        await expect(running).resolves.toEqual(expect.any(Array));
        expect(executor).toHaveBeenCalledOnce();
        expect(progress.report).toHaveBeenCalledTimes(2);
    });

    it('wires an exact profile-start callback to the fenced progress heartbeat', async () => {
        const initial: AnalysisV2DagState = {
            ...baseState(),
            relationships: relationshipManifest(),
        };
        const profileClaim = claimFor(initial, 'track:profiles:batch:0');
        const profileManifest = {
            batch: 0,
            itemCount: 30,
            producerInputHash: profileClaim.inputHash,
            revision: 1,
            resultHash: digest('profile-fetch-result'),
        };
        const completed: AnalysisV2DagState = {
            ...initial,
            profileFetchBatches: [profileManifest],
        };
        let current = initial;
        const dagStore = stateStore(initial, {
            load: vi.fn(async () => current),
            checkpointManifest: vi.fn(async () => {
                current = completed;
                return current;
            }),
        });
        const progress = progressReporter();
        progress.heartbeat = vi.fn(async () => true);
        const executor: NonNullable<AnalysisV2StageExecutorRegistry['profile_fetch']> =
            vi.fn(async (context) => {
                await context.reportActiveProfile?.('Candidate.One');
                await context.reportActiveProfile?.('Candidate.Two');
                return {
                    checkpoint: {
                        kind: 'profile_fetch_batch' as const,
                        manifest: profileManifest,
                    },
                };
            });

        await executeAnalysisV2FoundationJob(profileClaim, {
            stateStore: dagStore,
            executors: { profile_fetch: executor },
            progressReporter: progress,
        });

        expect(progress.heartbeat).toHaveBeenNthCalledWith(1, expect.objectContaining({
            claim: profileClaim,
            stage: 'profile_fetch',
            username: 'Candidate.One',
            startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
            totalCount: 30,
        }));
        expect(progress.heartbeat).toHaveBeenNthCalledWith(2, expect.objectContaining({
            claim: profileClaim,
            stage: 'profile_fetch',
            username: 'Candidate.Two',
            startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
            totalCount: 30,
        }));
        const calls = vi.mocked(progress.heartbeat!).mock.calls;
        expect(calls[0]![0]).toEqual({
            claim: profileClaim,
            stage: 'profile_fetch',
            username: 'Candidate.One',
            startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
            totalCount: 30,
            currentOrdinal: 0,
            callPhase: 'fetching',
        });
        expect(Object.hasOwn(calls[0]![0], 'preview')).toBe(false);
        expect(Date.parse(calls[1]![0].startedAt)).toBeGreaterThan(
            Date.parse(calls[0]![0].startedAt)
        );
        expect(progress.report).toHaveBeenCalledTimes(2);
        expect(progress.report).toHaveBeenNthCalledWith(1, {
            claim: profileClaim,
            state: initial,
            stage: 'profile_fetch',
            includeStageEvent: false,
        });
        expect(vi.mocked(dagStore.checkpointManifest).mock.invocationCallOrder[0])
            .toBeLessThan(vi.mocked(progress.report).mock.invocationCallOrder[1]!);
    });

    it('coalesces a 60-signal profile batch to three writes and flushes the newest preview before checkpointing', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
        try {
            const initial: AnalysisV2DagState = { ...baseState(), relationships: relationshipManifest() };
            const claim = claimFor(initial, 'track:profiles:batch:0');
            const manifest = {
                batch: 0,
                itemCount: 30,
                producerInputHash: claim.inputHash,
                revision: 1,
                resultHash: digest('coalesced-profile-heartbeat'),
            };
            const completed = { ...initial, profileFetchBatches: [manifest] };
            let state = initial;
            const dagStore = stateStore(initial, {
                load: vi.fn(async () => state),
                checkpointManifest: vi.fn(async () => {
                    state = completed;
                    return state;
                }),
            });
            const progress = progressReporter();
            const heartbeat = vi.fn<NonNullable<AnalysisV2ProgressReporter['heartbeat']>>().mockResolvedValue(true);
            progress.heartbeat = heartbeat;
            const executor: NonNullable<AnalysisV2StageExecutorRegistry['profile_fetch']> = async context => {
                const report = (ordinal: number, callPhase: 'fetching' | 'persisting') =>
                    context.reportActiveProfile!(
                        `candidate.${ordinal}`,
                        callPhase === 'persisting' ? { feedImageUrls: [`https://example.test/${ordinal}.jpg`] } : undefined,
                        { currentOrdinal: ordinal, totalCount: 30, callPhase },
                    );
                for (let ordinal = 1; ordinal <= 20; ordinal++) {
                    await report(ordinal, 'fetching');
                    await report(ordinal, 'persisting');
                }
                expect(heartbeat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                    username: 'candidate.1', currentOrdinal: 1, callPhase: 'fetching',
                }));
                await vi.advanceTimersByTimeAsync(999);
                expect(heartbeat).toHaveBeenCalledOnce();
                await vi.advanceTimersByTimeAsync(1);
                expect(heartbeat).toHaveBeenNthCalledWith(2, expect.objectContaining({
                    username: 'candidate.20', currentOrdinal: 20, callPhase: 'persisting',
                    preview: { feedImageUrls: ['https://example.test/20.jpg'] },
                }));

                // Same preview and out-of-order lower ordinals do not refresh the projected timestamp.
                await report(20, 'persisting');
                await report(19, 'persisting');
                await vi.advanceTimersByTimeAsync(100);
                for (let ordinal = 21; ordinal <= 30; ordinal++) {
                    await report(ordinal, 'fetching');
                    await report(ordinal, 'persisting');
                }
                expect(heartbeat).toHaveBeenCalledTimes(2);
                return { checkpoint: { kind: 'profile_fetch_batch', manifest } };
            };

            await executeAnalysisV2DagJob(claim, {
                stateStore: dagStore,
                executors: { profile_fetch: executor },
                progressReporter: progress,
            });
            expect(heartbeat).toHaveBeenCalledTimes(3);
            expect(heartbeat).toHaveBeenNthCalledWith(3, expect.objectContaining({
                username: 'candidate.30', currentOrdinal: 30, callPhase: 'persisting',
                preview: { feedImageUrls: ['https://example.test/30.jpg'] },
            }));
            expect(heartbeat.mock.invocationCallOrder[2])
                .toBeLessThan(vi.mocked(dagStore.checkpointManifest).mock.invocationCallOrder[0]!);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(heartbeat).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
        }
    });

    it('serializes writes and drops the buffered preview after a failed stage', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
        try {
            let releaseFirstWrite!: (written: boolean) => void;
            const persist = vi.fn()
                .mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseFirstWrite = resolve; }))
                .mockResolvedValue(true);
            const heartbeat = createAnalysisV2ProgressHeartbeat(persist);
            const first = heartbeat.report({ username: 'one', currentOrdinal: 1, callPhase: 'analyzing' });
            await heartbeat.report({ username: 'two', currentOrdinal: 2, callPhase: 'analyzing' });
            await vi.advanceTimersByTimeAsync(2_000);
            expect(persist).toHaveBeenCalledOnce();
            heartbeat.discard();
            releaseFirstWrite(true);
            await first;
            await vi.advanceTimersByTimeAsync(2_000);
            expect(persist).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it('surfaces a fenced trailing heartbeat on flush without an extra write', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
        try {
            const error = new Error('ANALYSIS_V2_PROGRESS_FENCE_MISMATCH');
            const persist = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(error);
            const heartbeat = createAnalysisV2ProgressHeartbeat(persist);
            await heartbeat.report({ username: 'one', currentOrdinal: 1, callPhase: 'analyzing' });
            await heartbeat.report({ username: 'two', currentOrdinal: 2, callPhase: 'analyzing' });
            await vi.advanceTimersByTimeAsync(1_000);
            await expect(heartbeat.flush()).rejects.toBe(error);
            expect(persist).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('accepts one profile-AI preview callback without adding a heartbeat', async () => {
        const relationshipState: AnalysisV2DagState = {
            ...baseState(), relationships: relationshipManifest(),
        };
        const profileFetchJob = buildAnalysisV2DagPlan(requestId, relationshipState).jobs
            .find(job => job.jobKey === 'track:profiles:batch:0');
        if (!profileFetchJob) throw new Error('Missing profile fetch fixture job');
        const initial: AnalysisV2DagState = {
            ...relationshipState,
            profileFetchBatches: [{
                batch: 0, itemCount: 30, producerInputHash: profileFetchJob.inputHash,
                revision: 1, resultHash: digest('profile-fetch-preview'),
            }],
        };
        const profileAiClaim = claimFor(initial, 'track:profile-ai:batch:0');
        const profileAiManifest = {
            batch: 0, itemCount: 30, producerInputHash: profileAiClaim.inputHash,
            revision: 1, resultHash: digest('profile-ai-preview'),
        };
        const persisted: AnalysisV2DagState = {
            ...initial, profileAiBatches: [profileAiManifest],
        };
        const progress = progressReporter();
        progress.heartbeat = vi.fn(async () => true);
        const executor: NonNullable<AnalysisV2StageExecutorRegistry['profile_ai']> =
            vi.fn(async context => {
                await context.reportActiveProfile?.('Candidate.One', {
                    profilePicUrl: 'https://cdn.example/candidate.jpg',
                    feedImageUrls: ['https://cdn.example/post.jpg'],
                });
                return {
                    checkpoint: { kind: 'profile_ai_batch' as const, manifest: profileAiManifest },
                };
            });

        await executeAnalysisV2DagJob(profileAiClaim, {
            stateStore: stateStore(initial, {
                checkpointManifest: vi.fn(async () => persisted),
                load: vi.fn()
                    .mockResolvedValueOnce(initial)
                    .mockResolvedValue(persisted),
            }),
            executors: { profile_ai: executor },
            progressReporter: progress,
            aiPolicyStore: {
                loadAiStagePolicyVersion: vi.fn(async () => AI_STAGE_POLICY_LATEST_VERSION),
                loadRiskPolicyVersion: vi.fn(async () => 'risk-policy-v2.4'),
            },
        });

        expect(executor).toHaveBeenCalledOnce();
        expect(progress.heartbeat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            claim: profileAiClaim,
            stage: 'profile_ai',
            username: 'Candidate.One',
            totalCount: 30,
            preview: {
                profilePicUrl: 'https://cdn.example/candidate.jpg',
                feedImageUrls: ['https://cdn.example/post.jpg'],
            },
        }));
    });

    it('does not advance canonical progress when durable manifest persistence fails', async () => {
        const initial: AnalysisV2DagState = {
            ...baseState(),
            relationships: relationshipManifest(),
        };
        const profileClaim = claimFor(initial, 'track:profiles:batch:0');
        const profileManifest = {
            batch: 0,
            itemCount: 30,
            producerInputHash: profileClaim.inputHash,
            revision: 1,
            resultHash: digest('profile-fetch-result-persistence-failure'),
        };
        const dagStore = stateStore(initial, {
            checkpointManifest: vi.fn(async () => {
                throw new Error('MANIFEST_PERSISTENCE_FAILED');
            }),
        });
        const progress = progressReporter();
        progress.heartbeat = vi.fn(async () => true);
        const executor: NonNullable<AnalysisV2StageExecutorRegistry['profile_fetch']> =
            vi.fn(async context => {
                await context.reportActiveProfile?.('Candidate.One');
                return {
                    checkpoint: {
                        kind: 'profile_fetch_batch' as const,
                        manifest: profileManifest,
                    },
                };
            });

        await expect(executeAnalysisV2FoundationJob(profileClaim, {
            stateStore: dagStore,
            executors: { profile_fetch: executor },
            progressReporter: progress,
        })).rejects.toThrow('MANIFEST_PERSISTENCE_FAILED');

        expect(progress.heartbeat).toHaveBeenCalledOnce();
        expect(progress.report).toHaveBeenCalledExactlyOnceWith({
            claim: profileClaim,
            state: initial,
            stage: 'profile_fetch',
            includeStageEvent: false,
        });
    });

    it('replays a persisted checkpoint without repeating provider work after completion failure', async () => {
        const initial = baseState();
        const manifest = relationshipManifest();
        const completed: AnalysisV2DagState = { ...initial, relationships: manifest };
        const relationshipClaim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY);
        let current = initial;
        const dagStore = stateStore(initial, {
            load: vi.fn(async () => current),
            checkpointManifest: vi.fn(async () => {
                current = completed;
                return current;
            }),
        });
        const executor = vi.fn(async () => ({
            checkpoint: { kind: 'relationships' as const, manifest },
        }));
        const completeAndFanout = vi.fn()
            .mockRejectedValueOnce(new Error('completion RPC unavailable'))
            .mockResolvedValueOnce([]);
        const jobStore = store(relationshipClaim, { completeAndFanout });
        const input = {
            store: jobStore,
            stateStore: dagStore,
            executors: { relationships: executor },
        };
        const relationshipDelivery = { ...delivery, jobKey: relationshipClaim.jobKey };

        await expect(processAnalysisV2TaskDelivery(relationshipDelivery, input))
            .rejects.toThrow('completion RPC unavailable');
        await expect(processAnalysisV2TaskDelivery(relationshipDelivery, input))
            .resolves.toMatchObject({ status: 'completed' });

        expect(executor).toHaveBeenCalledOnce();
        expect(dagStore.checkpointManifest).toHaveBeenCalledOnce();
        expect(completeAndFanout).toHaveBeenCalledTimes(2);
        expect(completeAndFanout).toHaveBeenLastCalledWith(
            relationshipClaim,
            expect.arrayContaining([
                expect.objectContaining({ jobKey: 'track:profiles:batch:0' }),
            ])
        );
    });

    it('fails closed when a concrete stage has no registered executor', async () => {
        const initial = baseState();
        const relationshipClaim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY);
        const jobStore = store(relationshipClaim);
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const terminalMediaCleanup = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: relationshipClaim.jobKey,
        }, {
            store: jobStore,
            stateStore: stateStore(initial),
            terminalFailureFinalizer,
            terminalMediaCleanup,
        })).resolves.toEqual({
            status: 'failed',
            errorCode: 'ANALYSIS_V2_JOB_HANDLER_UNAVAILABLE',
        });
        expect(terminalFailureFinalizer).toHaveBeenCalledOnce();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(jobStore.completeAndFanout).not.toHaveBeenCalled();
    });

    it('classifies deterministic, transient, and fence executor failures explicitly', () => {
        for (const message of [
            'ANALYSIS_V2_STAGE_INVALID_JSON',
            'ANALYSIS_V2_REVERSE_LIKE_BUDGET_EXCEEDED',
            'ANALYSIS_V2_PROFILE_AI_BATCH_DRIFT',
            'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE',
            'ANALYSIS_V2_REVERSE_LIKE_RESULT_LIMIT_EXCEEDED',
            'ANALYSIS_V2_AI_SCORING_STAGE_CONFLICT',
            'ANALYSIS_V2_RESULT_VALIDATION_ERROR: invalid result.',
            'ANALYSIS_V2_AI_RESULT_PERSISTENCE_ERROR: invalid cache response.',
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid load response.',
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: fresh Apify checkpoint failed (23514).',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: metadata mismatch.',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: bundle selection mismatch.',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: existing content mismatch.',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (403).',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (409).',
            'DEV_STANDARD_ARCHIVE_UNAVAILABLE',
        ]) {
            expect(classifyAnalysisV2JobFailure(new Error(message))).toMatchObject({
                disposition: 'permanent',
                retryable: false,
            });
        }
        for (const message of [
            'ANALYSIS_V2_PROFILE_CONSUMER_NOT_READY',
            'ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR: reserve failed (08006).',
            'ANALYSIS_V2_AI_SCORING_STAGE_PERSISTENCE_ERROR: rpc failed (08006).',
            'ANALYSIS_V2_MEDIA_PREPARATION_TRANSIENT',
            'AI_RATE_LIMIT_ERROR: provider rejected before generation.',
            'AI_GENERATION_RESPONSE_REJECTED_ERROR: generated response failed strict validation.',
            'fetch failed: ECONNRESET',
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: primary checkpoint failed (08006).',
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: fallback checkpoint failed (PGRST000).',
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: checkpoint load failed (57014).',
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: fresh Apify checkpoint failed (57014).',
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: fresh Apify retry admission failed (57014).',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object write failed (429).',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (408).',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (500).',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (503).',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (599).',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (unknown).',
            'DEV_STANDARD_ARCHIVE_STORAGE_RETRY',
        ]) {
            expect(classifyAnalysisV2JobFailure(new Error(message))).toMatchObject({
                disposition: 'transient',
                retryable: true,
            });
        }
        expect(classifyAnalysisV2JobFailure(
            new Error('ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR: reserve failed (08006).')
        )).toMatchObject({
            code: 'ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR',
            disposition: 'transient',
            retryable: true,
        });
        for (const code of [
            'ANALYSIS_V2_PROFILE_AI_CHECKPOINT_COUNT_DRIFT',
            'ANALYSIS_V2_PRIVATE_NAME_CHECKPOINT_COUNT_DRIFT',
            'ANALYSIS_V2_SCREENING_CHECKPOINT_COUNT_DRIFT',
            'ANALYSIS_V2_REVERSE_LIKES_CHECKPOINT_COUNT_DRIFT',
            'ANALYSIS_V2_PARTNER_SAFETY_CHECKPOINT_COUNT_DRIFT',
            'ANALYSIS_V2_FINAL_SCORE_CHECKPOINT_COUNT_DRIFT',
            'ANALYSIS_V2_NARRATIVE_CHECKPOINT_COUNT_DRIFT',
            'INVALID_CAROUSEL_METADATA',
            'CAROUSEL_COMPLETENESS_MISMATCH',
            'RISK_POLICY_ERROR',
        ]) {
            expect(classifyAnalysisV2JobFailure(new Error(code))).toMatchObject({
                code,
                disposition: 'permanent',
                retryable: false,
            });
        }
        expect(classifyAnalysisV2JobFailure(
            new Error('ANALYSIS_V2_AI_SCORING_STAGE_FENCE_MISMATCH')
        )).toMatchObject({ disposition: 'fence', retryable: false });
        expect(classifyAnalysisV2JobFailure(
            new Error('schema rejected https://private.example/user.name')
        )).toMatchObject({
            code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            disposition: 'permanent',
        });
        expect(classifyAnalysisV2JobFailure(
            new Error(`${'A'.repeat(65)}: oversized provider prefix`)
        )).toMatchObject({
            code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            disposition: 'permanent',
            retryable: false,
        });
        expect(classifyAnalysisV2JobFailure(
            new Error('APIFY_TOKEN_PROVIDER_SECRET_ERROR: provider-secret')
        )).toMatchObject({
            code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            disposition: 'permanent',
            retryable: false,
        });
        expect(new AnalysisV2JobExecutionError(
            'APIFY_TOKEN_PROVIDER_SECRET_ERROR',
            true
        )).toMatchObject({
            code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            disposition: 'permanent',
            retryable: false,
        });
        expect(new AnalysisV2JobExecutionError('A'.repeat(65), true)).toMatchObject({
            code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            disposition: 'permanent',
            retryable: false,
        });
    });

    it('terminalizes a deterministic executor error after one call', async () => {
        const handler = vi.fn(async () => {
            throw new Error('ANALYSIS_V2_RUNTIME_DEPENDENCY_VALIDATION_ERROR: invalid input.');
        });
        const jobStore = store(bootstrapClaim);
        const terminalFailureFinalizer = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler,
            terminalFailureFinalizer,
            terminalMediaCleanup: vi.fn(async () => undefined),
        })).resolves.toEqual({
            status: 'failed',
            errorCode: 'ANALYSIS_V2_RUNTIME_DEPENDENCY_VALIDATION_ERROR',
        });
        expect(handler).toHaveBeenCalledOnce();
        expect(terminalFailureFinalizer).toHaveBeenCalledOnce();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
    });

    it('logs the original executor boundary before terminal cleanup throws in Dev', async () => {
        vi.stubEnv('DEPLOYMENT_ROLE', 'dev');
        const initial = baseState();
        const claim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY, {
            attemptCount: ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT + 1,
        });
        const jobStore = store(claim);
        const write = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const cleanupError = new Error('temporary cleanup failure');
        const terminalFailureFinalizer = vi.fn(async () => {
            expect(write).toHaveBeenCalledOnce();
            throw cleanupError;
        });
        try {
            await expect(processAnalysisV2TaskDelivery({ ...delivery, jobKey: claim.jobKey }, {
                store: jobStore,
                stateStore: stateStore(initial),
                executors: {
                    relationships: async () => {
                        const error = new TypeError('secret-fixture-marker\n'
                            + '    at spoof (/private/.next/server/chunks/111.js:1:111)');
                        error.stack = `${error.name}: ${error.message}\n`
                            + '    at execute (/private/customer-dir/.next/server/chunks/311.js:4:789)';
                        throw error;
                    },
                },
                terminalFailureFinalizer,
            })).rejects.toBe(cleanupError);
            const [json] = write.mock.calls[0]!;
            expect(json).not.toContain('secret-fixture-marker');
            expect(json).not.toContain('customer-dir');
            expect(json).not.toContain('111.js');
            expect(JSON.parse(json)).toMatchObject({
                event: 'analysis_v2.worker_executor_failed',
                job_key: claim.jobKey,
                attempt: ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT + 1,
                phase: 'stage_execute',
                disposition: 'permanent',
                error_name: 'TypeError',
                error_code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
                failure_category: 'unclassified',
                error_site: '.next/server/chunks/311.js:4:789',
            });
        } finally {
            write.mockRestore();
            vi.unstubAllEnvs();
        }
    });

    it('records a failed dependency rejection as a type and SQLSTATE only', async () => {
        const write = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            for (const code of ['P0001', '12345']) {
                write.mockClear();
                await expect(processAnalysisV2TaskDelivery(delivery, {
                    store: store({
                        ...bootstrapClaim,
                        attemptCount: ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT + 1,
                    }),
                    handler: async () => { throw { code, detail: 'private-fixture' }; },
                    terminalFailureFinalizer: async () => undefined,
                    terminalMediaCleanup: async () => undefined,
                })).resolves.toEqual({ status: 'failed', errorCode: 'ANALYSIS_V2_JOB_HANDLER_FAILED' });
                const [json] = write.mock.calls[0]!;
                expect(json).not.toContain('private-fixture');
                const event = JSON.parse(json);
                expect(event.error_name).toBe('NonErrorRejection');
                expect(event.database_code).toBe(code === 'P0001' ? code : undefined);
            }
        } finally {
            write.mockRestore();
        }
    });

    it('names the site and first schema issue of a permanent failure without values', async () => {
        const write = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const deliver = (error: unknown) => processAnalysisV2TaskDelivery(delivery, {
            store: store(bootstrapClaim),
            handler: async () => { throw error; },
            terminalFailureFinalizer: async () => undefined,
            terminalMediaCleanup: async () => undefined,
        });
        try {
            const stable = new Error('SCRAPING_INCOMPLETE_ERROR: private-fixture-marker');
            stable.stack = `${stable.name}: ${stable.message}\n`
                + '    at collect (/srv/customer-dir/.next/server/chunks/3817.js:103:32733)';
            await expect(deliver(stable)).resolves.toMatchObject({ status: 'failed' });
            const [stableJson] = write.mock.calls.at(-1)!;
            expect(stableJson).not.toContain('private-fixture-marker');
            expect(stableJson).not.toContain('customer-dir');
            expect(JSON.parse(stableJson)).toMatchObject({
                disposition: 'permanent',
                error_code: 'SCRAPING_INCOMPLETE_ERROR',
                error_site: '.next/server/chunks/3817.js:103:32733',
            });

            const schema = z.object({
                rows: z.array(z.object({
                    subjects: z.record(z.string(), z.array(z.string()).min(1)),
                })),
            });
            const schemaError = schema.safeParse({
                rows: [{ subjects: { 'private.marker_1': [] } }],
            }).error;
            await expect(deliver(schemaError)).resolves.toEqual({
                status: 'failed',
                errorCode: 'ANALYSIS_V2_STAGE_SCHEMA_VALIDATION_ERROR',
            });
            const [schemaJson] = write.mock.calls.at(-1)!;
            expect(schemaJson).not.toContain('private.marker');
            expect(JSON.parse(schemaJson)).toMatchObject({
                error_name: 'ZodError',
                schema_issue_code: 'too_small',
                schema_issue_path: 'rows.*.subjects.?',
            });
        } finally {
            write.mockRestore();
        }
    });

    it('records an evidence read timeout when the execution will retry', async () => {
        const write = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(processAnalysisV2TaskDelivery(delivery, {
                store: store(bootstrapClaim),
                handler: async () => {
                    throw new Error('ANALYSIS_V2_EVIDENCE_PERSISTENCE_ERROR: relationship staging load failed (57014).');
                },
            })).resolves.toEqual({ status: 'retry', errorCode: 'ANALYSIS_V2_EVIDENCE_PERSISTENCE_ERROR' });
            expect(JSON.parse(write.mock.calls[0]![0])).toMatchObject({
                severity: 'warn', retryable: true, database_code: '57014',
            });
        } finally {
            write.mockRestore();
        }
    });

    it('keeps the trusted DB or Vertex cause at the last worker attempt without logging raw details', async () => {
        const write = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        // A rejected delivery can fail before validating its key against the DAG.
        const claim = {
            ...bootstrapClaim,
            jobKey: 'track:profile-ai:batch:private-marker',
            attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
        };
        try {
            for (const [error, expected] of [
                [new Error('ANALYSIS_V2_AI_RESULT_PERSISTENCE_ERROR: terminalize failed (57014).'), { database_code: '57014' }],
                [new Error('AI_RATE_LIMIT_ERROR: secret-fixture-marker'), { status: 429, provider: 'gemini' }],
            ] as const) {
                await expect(processAnalysisV2TaskDelivery({ ...delivery, jobKey: claim.jobKey }, {
                    store: store(claim),
                    handler: async () => { throw error; },
                    terminalFailureFinalizer: async () => undefined,
                    terminalMediaCleanup: async () => undefined,
                })).resolves.toEqual({ status: 'failed', errorCode: 'JOB_ATTEMPTS_EXHAUSTED' });
                const [json] = write.mock.calls.at(-1)!;
                expect(json).not.toContain('secret-fixture-marker');
                expect(JSON.parse(json)).not.toHaveProperty('job_key');
                expect(JSON.parse(json)).toMatchObject({
                    event: 'analysis_v2.worker_executor_failed',
                    phase: 'handler',
                    attempt: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
                    disposition: 'transient',
                    ...expected,
                });
            }
        } finally {
            write.mockRestore();
        }
    });

    it('acknowledges a lost stage fence without terminalizing through a stale claim', async () => {
        const jobStore = store(bootstrapClaim);
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const terminalMediaCleanup = vi.fn(async () => undefined);

        const fence = await processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw new Error('ANALYSIS_V2_AI_SCORING_STAGE_FENCE_MISMATCH');
            },
            terminalFailureFinalizer,
            terminalMediaCleanup,
        }).catch((error: unknown) => error);
        expect(fence).toBeInstanceOf(AnalysisV2JobFenceError);
        expect((fence as AnalysisV2JobFenceError).sourceCode).toBe('ANALYSIS_V2_AI_SCORING_STAGE_FENCE_MISMATCH');
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
        expect(terminalMediaCleanup).not.toHaveBeenCalled();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
    });

    it('retries only transient failures and terminalizes the seventh call', async () => {
        const handler = vi.fn(async () => {
            throw new Error('ANALYSIS_V2_MEDIA_PREPARATION_TRANSIENT');
        });
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const outcomes: Awaited<ReturnType<typeof processAnalysisV2TaskDelivery>>[] = [];
        for (let attemptCount = 1; attemptCount <= ANALYSIS_V2_JOB_MAX_ATTEMPTS; attemptCount++) {
            const claimed = { ...bootstrapClaim, attemptCount };
            outcomes.push(await processAnalysisV2TaskDelivery(delivery, {
                store: store(claimed),
                handler,
                terminalFailureFinalizer,
                terminalMediaCleanup: vi.fn(async () => undefined),
            }));
        }

        expect(handler).toHaveBeenCalledTimes(ANALYSIS_V2_JOB_MAX_ATTEMPTS);
        expect(outcomes.slice(0, -1)).toEqual(Array.from(
            { length: ANALYSIS_V2_JOB_MAX_ATTEMPTS - 1 },
            () => ({ status: 'retry', errorCode: 'ANALYSIS_V2_MEDIA_PREPARATION_TRANSIENT' })
        ));
        expect(outcomes.at(-1)).toEqual({
            status: 'failed',
            errorCode: 'JOB_ATTEMPTS_EXHAUSTED',
        });
        expect(terminalFailureFinalizer).toHaveBeenCalledOnce();
    });

    it.each([
        ['ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR', 'object read failed (503).'],
        ['ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR', 'fresh Apify retry admission failed (57014).'],
    ])('keeps %s retryable within the fenced job budget', async (failureCode, detail) => {
        const handler = vi.fn(async () => {
            throw new Error(`${failureCode}: ${detail}`);
        });
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const terminalMediaCleanup = vi.fn(async () => undefined);
        const releasedClaims: ClaimedAnalysisV2Job[] = [];
        const outcomes: Awaited<ReturnType<typeof processAnalysisV2TaskDelivery>>[] = [];

        for (let attemptCount = 1; attemptCount <= ANALYSIS_V2_JOB_MAX_ATTEMPTS; attemptCount++) {
            const claimed = { ...bootstrapClaim, attemptCount };
            const jobStore = store(claimed, {
                releaseClaim: vi.fn(async (claim: ClaimedAnalysisV2Job) => {
                    releasedClaims.push(claim);
                    return {
                        released: true,
                        status: 'pending' as const,
                        attemptCount: claim.attemptCount,
                        requestStatus: 'processing' as const,
                    };
                }),
            });
            outcomes.push(await processAnalysisV2TaskDelivery(delivery, {
                store: jobStore,
                handler,
                terminalFailureFinalizer,
                terminalMediaCleanup,
            }));
        }

        expect(outcomes.slice(0, -1)).toEqual(Array.from(
            { length: ANALYSIS_V2_JOB_MAX_ATTEMPTS - 1 },
            () => ({ status: 'retry', errorCode: failureCode })
        ));
        expect(outcomes.at(-1)).toEqual({
            status: 'failed',
            errorCode: 'JOB_ATTEMPTS_EXHAUSTED',
        });
        expect(releasedClaims.map(claim => claim.attemptCount)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(terminalFailureFinalizer).toHaveBeenCalledWith(
            expect.objectContaining({ attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS }),
            'JOB_ATTEMPTS_EXHAUSTED'
        );
        expect(terminalMediaCleanup).toHaveBeenCalledOnce();
    });

    it('keeps a dependency-complete finalizer retryable beyond the generic limit', async () => {
        const finalizerClaim: ClaimedAnalysisV2Job = {
            ...bootstrapClaim,
            jobKey: ANALYSIS_V2_FINALIZE_JOB_KEY,
            kind: 'finalizer',
            attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
        };
        const jobStore = store(finalizerClaim);

        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: ANALYSIS_V2_FINALIZE_JOB_KEY,
        }, {
            store: jobStore,
            handler: async () => {
                throw new Error('ANALYSIS_V2_RESULT_NOT_READY');
            },
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_RESULT_NOT_READY',
        });
        expect(jobStore.claim).toHaveBeenCalledWith(
            expect.objectContaining({ jobKey: ANALYSIS_V2_FINALIZE_JOB_KEY }),
            undefined,
            ANALYSIS_V2_FINALIZER_MAX_ATTEMPTS,
        );
        expect(jobStore.releaseClaim).toHaveBeenCalledWith(
            finalizerClaim,
            {
                errorCode: 'ANALYSIS_V2_RESULT_NOT_READY',
                retryable: true,
                maxAttempts: ANALYSIS_V2_FINALIZER_MAX_ATTEMPTS,
            }
        );
    });

    it.each([
        'ANALYSIS_V2_AI_CAPACITY_PENDING',
        'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
        'ANALYSIS_V2_AI_QUARANTINE_ACTIVE',
        'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
    ] as const)('defers %s without consuming the job failure budget', async code => {
        const claimed = {
            ...bootstrapClaim,
            attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
        };
        const jobStore = store(claimed);
        const terminalFailureFinalizer = vi.fn();

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw new Error(code);
            },
            terminalFailureFinalizer,
        })).resolves.toEqual({
            status: 'retry',
            errorCode: code,
        });
        expect(jobStore.deferAiCapacity).toHaveBeenCalledWith(claimed, code);
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
    });

    it('atomically continues scheduler admission without returning a Cloud Tasks retry', async () => {
        const claimed = { ...bootstrapClaim, attemptCount: 3 };
        const jobStore = store(claimed);
        const dispatchReservedContinuation = vi.fn().mockRejectedValue(
            new Error('queue temporarily unavailable')
        );

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw new AnalysisV2SchedulerContinuationError(
                    'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT'
                );
            },
            dispatchReservedContinuation,
        })).resolves.toEqual({
            status: 'continuation',
            errorCode: 'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
            pendingRecoveryCount: 1,
        });
        expect(jobStore.continueScheduler).toHaveBeenCalledWith(
            claimed,
            'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
            1,
        );
        expect(dispatchReservedContinuation).toHaveBeenCalledOnce();
        expect(jobStore.deferAiCapacity).not.toHaveBeenCalled();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
    });

    it.each([
        ['57014', 'canceling statement due to statement timeout'],
        ['55P03', 'canceling statement due to lock timeout'],
    ])('continues the same job after two confirmed Vertex wire fence rollbacks (%s)', async (code, message) => {
        dispatchFenceRpc.mockReset().mockResolvedValue({ data: null, error: { code, message } });
        const claimed = { ...bootstrapClaim, attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS };
        const jobStore = store(claimed);
        const prepareAttempt = vi.fn();
        const markSent = vi.fn();
        const terminalFailureFinalizer = vi.fn();
        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            terminalFailureFinalizer,
            analysisLifecycleEventEmitter: vi.fn(),
            dispatchReservedContinuation: vi.fn().mockResolvedValue('enqueued'),
            handler: async () => {
                const window = new VertexDispatchWindow(10_000, prepareAttempt);
                await window.prepareFetch();
                markSent();
                return [];
            },
        })).resolves.toEqual({
            status: 'continuation', errorCode: 'ANALYSIS_V2_AI_CAPACITY_PENDING', pendingRecoveryCount: 0,
        });
        expect(dispatchFenceRpc).toHaveBeenCalledTimes(2);
        expect(dispatchFenceRpc.mock.calls[0]).toEqual(dispatchFenceRpc.mock.calls[1]);
        expect(jobStore.continueScheduler).toHaveBeenCalledWith(claimed, 'ANALYSIS_V2_AI_CAPACITY_PENDING', 5);
        expect(prepareAttempt).not.toHaveBeenCalled();
        expect(markSent).not.toHaveBeenCalled();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
    });

    it.each([
        { error: new AnalysisV2SchedulerContinuationError('ANALYSIS_V2_AI_CAPACITY_PENDING', 37), delay: 37 },
        { error: new DevLiveVertexBudgetReservationPendingError(), delay: 5 },
        { error: new VertexAiBudgetCapacityPendingError(300), delay: 300 },
    ])('enqueues a delayed continuation for $error.name', async ({ error, delay }) => {
        const claimed = { ...bootstrapClaim, attemptCount: 3 };
        const jobStore = store(claimed);
        const dispatchReservedContinuation = vi.fn().mockResolvedValue('enqueued');

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => {
                throw error;
            },
            dispatchReservedContinuation,
        })).resolves.toEqual({
            status: 'continuation',
            errorCode: 'ANALYSIS_V2_AI_CAPACITY_PENDING',
            pendingRecoveryCount: 0,
        });
        expect(dispatchReservedContinuation).toHaveBeenCalledWith(
            expect.any(Object),
            delay,
        );
        expect(jobStore.continueScheduler).toHaveBeenCalledWith(
            claimed,
            'ANALYSIS_V2_AI_CAPACITY_PENDING',
            delay,
        );
    });

    it('resumes the same profile checkpoint after read timeouts even on the last job attempt', async () => {
        const producerInputHash = digest('existing-profile-checkpoint');
        const capturedAt = '2026-11-23T03:00:00.000Z';
        const username = 'synthetic.profile';
        const producerJobKey = 'track:profiles:batch:0';
        const checkpoint = {
            requestId,
            jobKey: producerJobKey,
            requestedUsernames: [username],
            frozenUnresolvedUsernames: [],
            primaryResults: [{
                outcome: {
                    requestedUsername: username, source: 'apify', status: 'success', failureCategory: null,
                    httpStatus: null, requestCount: 1, latencyMs: 25, capturedAt,
                },
                profile: { username, followersCount: 7, followingCount: 9, postsCount: 0, isPrivate: false, isVerified: false },
            }],
            fallbackResults: [],
            primaryCapturedAt: capturedAt,
            fallbackCapturedAt: null,
        };
        const timeout = {
            data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' },
        };
        const rpc = vi.fn()
            .mockResolvedValueOnce(timeout)
            .mockResolvedValueOnce(timeout)
            .mockResolvedValueOnce({ data: checkpoint, error: null });
        const reader = createAnalysisV2ProfileBatchReadModel({ rpc });
        const original: ClaimedAnalysisV2Job = {
            ...bootstrapClaim, jobKey: 'track:profile-ai:batch:0', track: 'profile_ai', kind: 'ai',
            inputHash: digest('profile-ai-input'), batch: 0, attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
        };
        let next = original;
        const jobStore = store(original, {
            claim: vi.fn(async task => {
                if (task.generation !== next.generation || task.reservationToken !== next.reservationToken) {
                    throw new AnalysisV2JobFenceError();
                }
                return next;
            }),
            continueScheduler: vi.fn(async (claim, code, delay) => {
                const reserved = await store(claim).continueScheduler(claim, code, delay);
                const reservationToken = randomUUID();
                next = { ...claim, generation: reserved.generation, reservationToken, claimToken: randomUUID() };
                return { ...reserved, reservationToken };
            }),
        });
        const runAi = vi.fn();
        const terminalFailureFinalizer = vi.fn();
        const dispatchReservedContinuation = vi.fn();
        const handler = vi.fn(async (claim: ClaimedAnalysisV2Job) => {
            const batch = await reader.loadExactBatch({
                requestId,
                consumerJobKey: claim.jobKey,
                consumerClaimToken: claim.claimToken,
                consumerInputHash: claim.inputHash,
                producerJobKey,
                batch: 0,
                expectedProducerInputHash: producerInputHash,
                expectedItemCount: 1,
            });
            await runAi(batch);
            return [];
        });
        const dependencies = { store: jobStore, handler, terminalFailureFinalizer, dispatchReservedContinuation };

        for (let g = 1; g <= 2; g++) {
            const current = next;
            await expect(processAnalysisV2TaskDelivery(current, dependencies)).resolves.toEqual({
                status: 'continuation', errorCode: PROFILE_CONSUMER_READ_TIMEOUT, pendingRecoveryCount: 0,
            });
            await expect(processAnalysisV2TaskDelivery(current, dependencies))
                .rejects.toBeInstanceOf(AnalysisV2JobFenceError);
        }
        expect(runAi).not.toHaveBeenCalled();
        expect(dispatchReservedContinuation).toHaveBeenCalledTimes(2);
        expect(dispatchReservedContinuation).toHaveBeenLastCalledWith(
            expect.objectContaining({ generation: 3, attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS - 1 }), 5,
        );

        await expect(processAnalysisV2TaskDelivery(next, dependencies))
            .resolves.toMatchObject({ status: 'completed' });
        expect(rpc).toHaveBeenCalledTimes(3);
        expect(rpc.mock.calls[2]).toEqual([
            rpc.mock.calls[0][0],
            { ...rpc.mock.calls[0][1], p_consumer_claim_token: next.claimToken },
        ]);
        expect(next.claimToken).not.toBe(original.claimToken);
        expect(runAi).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestedUsernames: [username] }));
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(jobStore.completeAndFanout).toHaveBeenCalledOnce();
    });

    it('defers a resolver recovery race and resumes after durable recovery settles it', async () => {
        const claimed = {
            ...bootstrapClaim,
            attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
        };
        const jobStore = store(claimed);
        const handler = vi.fn()
            .mockRejectedValueOnce(new AnalysisV2AiResultRecoveryPendingError())
            .mockResolvedValueOnce([]);
        const terminalFailureFinalizer = vi.fn();

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler,
            terminalFailureFinalizer,
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
        });
        expect(jobStore.deferAiCapacity).toHaveBeenCalledWith(
            claimed,
            'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING'
        );
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler,
            terminalFailureFinalizer,
        })).resolves.toEqual({
            status: 'completed',
            successorCount: 0,
            pendingRecoveryCount: 0,
        });
        expect(jobStore.completeAndFanout).toHaveBeenCalledWith(claimed, []);
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
    });

    it('classifies transient checkpoint persistence and explicit provider failures as retryable', async () => {
        const initial = baseState();
        const manifest = relationshipManifest();
        const relationshipClaim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY);
        const persistenceStore = stateStore(initial, {
            checkpointManifest: vi.fn(async () => {
                throw new Error('ANALYSIS_V2_DAG_STATE_PERSISTENCE_ERROR: unavailable.');
            }),
        });
        const executor = vi.fn(async () => ({
            checkpoint: { kind: 'relationships' as const, manifest },
        }));

        const persistenceJobStore = store(relationshipClaim);
        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: relationshipClaim.jobKey,
        }, {
            store: persistenceJobStore,
            stateStore: persistenceStore,
            executors: { relationships: executor },
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_DAG_STATE_PERSISTENCE_ERROR',
        });

        const providerJobStore = store(relationshipClaim);
        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: relationshipClaim.jobKey,
        }, {
            store: providerJobStore,
            stateStore: stateStore(initial),
            executors: {
                relationships: async () => {
                    throw new AnalysisV2JobExecutionError('PROVIDER_RATE_LIMITED', true);
                },
            },
        })).resolves.toEqual({
            status: 'retry',
            errorCode: 'PROVIDER_RATE_LIMITED',
        });
        expect(providerJobStore.releaseClaim).toHaveBeenCalledWith(
            relationshipClaim,
            {
                errorCode: 'PROVIDER_RATE_LIMITED',
                retryable: true,
                maxAttempts: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
            }
        );
    });

    it.each([
        'SCRAPING_RUN_PENDING_ERROR: retry the persisted Actor run.',
        'SCRAPING_DATASET_TRANSIENT_ERROR: retry the persisted Actor dataset.',
    ])('classifies resumable paid-provider lifecycle errors as transient: %s', async message => {
        const initial = baseState();
        const relationshipClaim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY);
        const jobStore = store(relationshipClaim);

        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: relationshipClaim.jobKey,
        }, {
            store: jobStore,
            stateStore: stateStore(initial),
            executors: {
                relationships: async () => {
                    throw new Error(message);
                },
            },
        })).resolves.toMatchObject({
            status: 'retry',
            errorCode: message.split(':', 1)[0],
        });
        expect(jobStore.releaseClaim).toHaveBeenCalledOnce();
    });

    it('releases the target-evidence claim after an adoption lookup statement timeout', async () => {
        const initial = { ...baseState(), relationships: relationshipManifest() };
        const targetClaim = claimFor(initial, ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY);
        const jobStore = store(targetClaim);
        const terminalFailureFinalizer = vi.fn();
        const code = 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_STATEMENT_TIMEOUT';

        await expect(processAnalysisV2TaskDelivery({ ...delivery, jobKey: targetClaim.jobKey }, {
            store: jobStore,
            stateStore: stateStore(initial),
            executors: {
                target_evidence: async () => {
                    throw new Error(`${code}: resolve failed (57014).`);
                },
            },
            terminalFailureFinalizer,
        })).resolves.toMatchObject({ status: 'retry', errorCode: code });
        expect(jobStore.releaseClaim).toHaveBeenCalledWith(targetClaim, {
            errorCode: code, retryable: true, maxAttempts: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
        });
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
        const nonTimeoutCode = 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_PERSISTENCE_ERROR';
        expect(classifyAnalysisV2JobFailure(new Error(`${nonTimeoutCode}: resolve failed (57014).`)))
            .toMatchObject({ code: nonTimeoutCode, disposition: 'permanent', retryable: false });
    });

    it('does not retry ambiguous starts or truly terminal Actor failures', () => {
        expect(classifyAnalysisV2JobFailure(
            new Error('SCRAPING_AMBIGUOUS_START_ERROR: start response was not confirmed.')
        )).toMatchObject({ disposition: 'permanent', retryable: false });
        expect(classifyAnalysisV2JobFailure(
            new Error('SCRAPING_ERROR: Apify actor failed (status=FAILED).')
        )).toMatchObject({ disposition: 'permanent', retryable: false });
        expect(classifyAnalysisV2JobFailure(
            new Error('SCRAPING_ERROR: Apify actor failed (status=ABORTED).')
        )).toMatchObject({ disposition: 'permanent', retryable: false });
        expect(classifyAnalysisV2JobFailure(
            new Error('SCRAPING_ERROR: Apify actor failed (status=TIMED-OUT).')
        )).toMatchObject({ disposition: 'permanent', retryable: false });
        expect(classifyAnalysisV2JobFailure(
            new Error('SCRAPING_PROVIDER_QUOTA_ERROR')
        )).toMatchObject({
            code: 'SCRAPING_PROVIDER_QUOTA_ERROR',
            disposition: 'permanent',
            retryable: false,
        });
    });

    it('atomically terminalizes a retryable failure on the final attempt', async () => {
        const initial = baseState();
        const relationshipClaim = claimFor(initial, ANALYSIS_V2_RELATIONSHIPS_JOB_KEY, {
            attemptCount: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
        });
        const jobStore = store(relationshipClaim);
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const terminalMediaCleanup = vi.fn(async () => {
            throw new Error('temporary cleanup failure');
        });

        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: relationshipClaim.jobKey,
        }, {
            store: jobStore,
            handler: async () => {
                throw new AnalysisV2JobExecutionError('PROVIDER_RATE_LIMITED', true);
            },
            terminalFailureFinalizer,
            terminalMediaCleanup,
        })).resolves.toEqual({
            status: 'failed',
            errorCode: 'JOB_ATTEMPTS_EXHAUSTED',
        });
        expect(terminalFailureFinalizer).toHaveBeenCalledWith(
            relationshipClaim,
            'JOB_ATTEMPTS_EXHAUSTED'
        );
        expect(terminalMediaCleanup).toHaveBeenCalledOnce();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
    });

    it('completes an idempotent finalizer with no DAG checkpoint or successor', async () => {
        const completeState: AnalysisV2DagState = {
            ...baseState(),
            relationships: {
                revision: 1,
                resultHash: digest('empty-relationships'),
                detectedMutualCount: 0,
                publicCount: 0,
                privateCount: 0,
                detailedSelectedPublicCount: 0,
                notScreenedPublicCount: 0,
                profileBatches: [],
                privateNameBatches: [],
            },
            targetEvidence: {
                revision: 1,
                resultHash: digest('empty-target-evidence'),
                interactorCount: 0,
            },
            primaryJoin: {
                revision: 1,
                resultHash: digest('empty-primary-join'),
                verifiedFemaleCount: 0,
            },
            screening: {
                revision: 1,
                resultHash: digest('empty-screening'),
                verifiedFemaleCount: 0,
                shortlistCount: 0,
                shortlistHash: digest('empty-shortlist'),
            },
            reverseLikes: {
                revision: 1,
                resultHash: digest('empty-reverse-likes'),
                shortlistCount: 0,
            },
            partnerSafety: {
                revision: 1,
                resultHash: digest('empty-partner-safety'),
                shortlistCount: 0,
            },
            finalScore: {
                revision: 1,
                resultHash: digest('empty-final-score'),
                featuredHighRiskCount: 0,
                narrativeCount: 0,
                narrativeBatchHash: digest('empty-narrative-batch'),
            },
            narrative: {
                revision: 1,
                resultHash: digest('empty-narrative'),
                narrativeCount: 0,
            },
        };
        const finalizerClaim = claimFor(completeState, ANALYSIS_V2_FINALIZE_JOB_KEY);
        const dagStore = stateStore(completeState);
        const finalizer = vi.fn(async () => ({ checkpoint: null }));
        const jobStore = store(finalizerClaim);

        await expect(processAnalysisV2TaskDelivery({
            ...delivery,
            jobKey: finalizerClaim.jobKey,
        }, {
            store: jobStore,
            stateStore: dagStore,
            executors: { finalize: finalizer },
        })).resolves.toEqual({
            status: 'completed',
            successorCount: 0,
            pendingRecoveryCount: 0,
        });
        expect(finalizer).toHaveBeenCalledOnce();
        expect(dagStore.checkpointManifest).not.toHaveBeenCalled();
        expect(jobStore.completeAndFanout).toHaveBeenCalledWith(finalizerClaim, []);
    });

    it('sends a paid coverage rejection to terminal handling without fanout', async () => {
        const errorCode = 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE';
        const jobStore = store(bootstrapClaim);
        const terminalFailureFinalizer = vi.fn(async () => undefined);

        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => { throw new Error(errorCode); },
            terminalFailureFinalizer,
            terminalMediaCleanup: vi.fn(async () => undefined),
        })).resolves.toEqual({ status: 'failed', errorCode });
        expect(terminalFailureFinalizer).toHaveBeenCalledWith(bootstrapClaim, errorCode);
        expect(jobStore.completeAndFanout).not.toHaveBeenCalled();
    });

    it('retries an opaque handler error twice, then fails it with the generic code', async () => {
        const handler = vi.fn(async () => {
            throw new Error('provider detail private-fixture-marker');
        });
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const stores: AnalysisV2JobStore[] = [];
        const outcomes: Awaited<ReturnType<typeof processAnalysisV2TaskDelivery>>[] = [];
        try {
            for (let attemptCount = 1; attemptCount <= ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT + 1; attemptCount++) {
                const jobStore = store({ ...bootstrapClaim, attemptCount });
                stores.push(jobStore);
                outcomes.push(await processAnalysisV2TaskDelivery(delivery, {
                    store: jobStore,
                    handler,
                    terminalFailureFinalizer,
                    terminalMediaCleanup: vi.fn(async () => undefined),
                }));
            }
            expect(outcomes).toEqual([
                { status: 'retry', errorCode: 'ANALYSIS_V2_JOB_HANDLER_FAILED' },
                { status: 'retry', errorCode: 'ANALYSIS_V2_JOB_HANDLER_FAILED' },
                { status: 'failed', errorCode: 'ANALYSIS_V2_JOB_HANDLER_FAILED' },
            ]);
            expect(handler).toHaveBeenCalledTimes(3);
            for (const jobStore of stores.slice(0, 2)) {
                expect(jobStore.releaseClaim).toHaveBeenCalledWith(expect.anything(), {
                    errorCode: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
                    retryable: true,
                    maxAttempts: ANALYSIS_V2_JOB_MAX_ATTEMPTS,
                });
            }
            expect(stores[2]!.releaseClaim).not.toHaveBeenCalled();
            expect(terminalFailureFinalizer).toHaveBeenCalledOnce();
            expect(terminalFailureFinalizer).toHaveBeenCalledWith(
                expect.objectContaining({ attemptCount: 3 }),
                'ANALYSIS_V2_JOB_HANDLER_FAILED'
            );
            expect(warn).toHaveBeenCalledTimes(2);
            for (const [json] of [...warn.mock.calls, ...error.mock.calls]) {
                expect(json).not.toContain('private-fixture-marker');
            }
            expect(JSON.parse(warn.mock.calls[0]![0])).toMatchObject({
                event: 'analysis_v2.worker_executor_failed',
                severity: 'warn',
                attempt: 1,
                disposition: 'permanent',
                retryable: true,
                error_code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
                failure_category: 'unclassified',
            });
            expect(JSON.parse(error.mock.calls.at(-1)![0])).toMatchObject({
                severity: 'error',
                attempt: 3,
                retryable: false,
                failure_category: 'unclassified',
            });
        } finally {
            warn.mockRestore();
            error.mockRestore();
        }
    });

    it('bounds unclassified retries by the job attempt count and the job maximum', () => {
        const generic = classifyAnalysisV2JobFailure(new Error('provider detail'));
        expect(generic).toMatchObject({
            code: 'ANALYSIS_V2_JOB_HANDLER_FAILED', disposition: 'permanent', retryable: false,
        });
        expect(shouldRetryUnclassifiedAnalysisV2Failure(generic, 1, ANALYSIS_V2_JOB_MAX_ATTEMPTS)).toBe(true);
        expect(shouldRetryUnclassifiedAnalysisV2Failure(generic, 2, ANALYSIS_V2_JOB_MAX_ATTEMPTS)).toBe(true);
        expect(shouldRetryUnclassifiedAnalysisV2Failure(generic, 3, ANALYSIS_V2_JOB_MAX_ATTEMPTS)).toBe(false);
        // A job whose own maximum is reached cannot be released as pending.
        expect(shouldRetryUnclassifiedAnalysisV2Failure(generic, 1, 1)).toBe(false);
        expect(shouldRetryUnclassifiedAnalysisV2Failure(generic, 0, ANALYSIS_V2_JOB_MAX_ATTEMPTS)).toBe(false);
        expect(shouldRetryUnclassifiedAnalysisV2Failure(generic, Number.NaN, ANALYSIS_V2_JOB_MAX_ATTEMPTS)).toBe(false);
        // Classified permanent failures keep failing fast.
        for (const code of [
            'ANALYSIS_V2_RUNTIME_DEPENDENCY_VALIDATION_ERROR',
            'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE',
            'SCRAPING_PROVIDER_QUOTA_ERROR',
        ]) {
            expect(shouldRetryUnclassifiedAnalysisV2Failure(
                classifyAnalysisV2JobFailure(new Error(code)), 1, ANALYSIS_V2_JOB_MAX_ATTEMPTS,
            ), code).toBe(false);
        }
        expect(classifyAnalysisV2JobFailure(new Error('ANALYSIS_V2_TRANSIENT_TRANSPORT_ERROR')))
            .toMatchObject({ disposition: 'transient', retryable: true });
        // A thrown code missing from the worker registry becomes the generic code, but
        // one the category rules place as fail-fast or drop still stops at once.
        for (const code of [
            'ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT',
            'PROFILE_GENDER_PLAN_FENCE_MISMATCH',
        ]) {
            const source = new Error(code);
            const failure = classifyAnalysisV2JobFailure(source);
            expect(failure.code, code).toBe('ANALYSIS_V2_JOB_HANDLER_FAILED');
            expect(shouldRetryUnclassifiedAnalysisV2Failure(failure, 1, ANALYSIS_V2_JOB_MAX_ATTEMPTS, source), code)
                .toBe(false);
        }
        for (const source of [new Error('provider detail'), new Error('SOMETHING_NOBODY_PLACED')]) {
            expect(shouldRetryUnclassifiedAnalysisV2Failure(
                classifyAnalysisV2JobFailure(source), 1, ANALYSIS_V2_JOB_MAX_ATTEMPTS, source,
            ), source.message).toBe(true);
        }
    });

    it('stops a delivery whose stage hit the job fence without terminalizing it', async () => {
        const jobStore = store(bootstrapClaim);
        const terminalFailureFinalizer = vi.fn(async () => undefined);
        expect(classifyAnalysisV2JobFailure(new AnalysisV2JobFenceError())).toMatchObject({
            code: 'ANALYSIS_V2_JOB_LEASE_FENCE_MISMATCH', disposition: 'fence', retryable: false,
        });
        await expect(processAnalysisV2TaskDelivery(delivery, {
            store: jobStore,
            handler: async () => { throw new AnalysisV2JobFenceError(); },
            terminalFailureFinalizer,
            terminalMediaCleanup: vi.fn(async () => undefined),
        })).rejects.toBeInstanceOf(AnalysisV2JobFenceError);
        expect(terminalFailureFinalizer).not.toHaveBeenCalled();
        expect(jobStore.releaseClaim).not.toHaveBeenCalled();
    });
});
