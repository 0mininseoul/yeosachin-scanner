import { capturePaidStandardDispatchSelection, withPaidStandardCapacityJob } from './paid-standard-capacity';
import { VertexAiBudgetCapacityPendingError, VertexAiBudgetExceededError } from '@/lib/services/ai/vertex-ai-cost-policy';
import { DevLiveVertexBudgetReservationPendingError } from '@/lib/services/dev-ui/live-budget-signals';
import { VertexDispatchAuthorizationError, withVertexDispatchAuthorization } from '@/lib/services/ai/vertex-dispatch-window';
import { observableAnalysisV2JobKey, sanitizeOperationalEvent } from '@/lib/observability/schema';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { isPostgresLockTimeout, isPostgresStatementTimeout, retryPostgresAbortedRpc } from '@/lib/supabase/rpc-retry';
import {
    ANALYSIS_V2_BOOTSTRAP_JOB_KEY,
    ANALYSIS_V2_RELATIONSHIPS_JOB_KEY,
    ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY,
    analysisV2JobInputHash,
} from './v2-coordinator';
import {
    ANALYSIS_V2_CANDIDATE_SCREENING_JOB_KEY,
    ANALYSIS_V2_FINALIZE_JOB_KEY,
    ANALYSIS_V2_FINAL_SCORE_JOB_KEY,
    ANALYSIS_V2_NARRATIVE_JOB_KEY,
    ANALYSIS_V2_PARTNER_SAFETY_JOB_KEY,
    ANALYSIS_V2_PRIMARY_JOIN_JOB_KEY,
    ANALYSIS_V2_REVERSE_LIKES_JOB_KEY,
    assertAnalysisV2DagJob,
    buildAnalysisV2DagPlan,
    successorsForAnalysisV2Job,
    type AnalysisV2DagJob,
    type AnalysisV2DagPlan,
    type AnalysisV2DagState,
} from './v2-dag-planner';
import {
    AnalysisV2DagScopeMissingError,
    AnalysisV2DagStateConflictError,
    AnalysisV2DagStateFenceError,
    createSupabaseAnalysisV2DagStateStore,
    type AnalysisV2DagManifestCheckpoint,
    type AnalysisV2DagStateStore,
} from './v2-dag-state-store';
import {
    AnalysisV2JobLeaseBusyError,
    AnalysisV2JobFenceError,
    analysisV2JobStore,
    type AnalysisV2JobStore,
    type AnalysisV2JobSuccessor,
    type AnalysisV2TaskDelivery,
    type AnalysisV2AiAdmissionErrorCode,
    type ClaimedAnalysisV2Job,
} from './v2-job-store';
import {
    AnalysisV2ProgressConflictError,
    AnalysisV2ProgressFenceError,
} from './v2-progress-store';
import {
    createAnalysisV2ProgressReporter,
    emitAnalysisV2ProgressFailOpen,
    isAnalysisV2ProgressFenceFailure,
    isAnalysisV2ProgressNonFenceFailure,
    type AnalysisV2ProgressReporter,
} from './v2-progress-reporter';
import { createAnalysisV2ProgressHeartbeat } from './v2-progress-heartbeat';
import {
    cleanupConfiguredAnalysisV2TerminalMedia,
} from './v2-media-artifact-store';
import type { AnalysisV2ProgressCandidateMediaPreview } from './progress-candidate-media';
import type { ProgressCallPhase } from '@/lib/contracts/analysis-v2';
import { AnalysisV2AiDurableNarrativeRejectionError } from './v2-ai-result-store';
import { analysisV2ResultStore } from './v2-result-store';
import { categorizeAnalysisFailureCode } from './failure-categories';
import { isRiskPolicyVersion, type RiskPolicyVersion } from '@/lib/domain/analysis/risk-policy';
import {
    AI_STAGE_POLICY_V211_VERSION,
    assertSupportedAiStagePolicyVersion,
    type AiStagePolicyVersion,
} from '@/lib/services/ai/stage-policy';
import {
    parseAiSchedulerPolicySnapshot,
    type AiSchedulerCapability,
} from '@/lib/services/ai/scheduler-policy';
import {
    analysisV2AiPolicyStore,
    type AnalysisV2AiPolicyStore,
    type RetainedStandard1053Profile,
    type RetainedPlus1037ProfileBatch,
} from './v2-ai-policy-store';
import { prepareAnalysisV2ProviderRunsForTerminalFailure } from './v2-provider-lifecycle';
import { analysisV2ProviderRunStore } from './v2-provider-run-store';
import { getAnalysisV2ProductionExecutorRegistry } from './v2-production-executors';
import {
    executePaidBasic2047FeatureRecovery, finishPaidBasic2047FeatureRecovery, PAID_BASIC_2047_FEATURE_RECOVERY_JOB,
    reapStalePaidBasic2047FeatureRecovery,
} from './v2-paid-basic-2047-feature-recovery';
import {
    executePaidBasic1601FeatureRecovery, finishPaidBasic1601FeatureRecovery, PAID_BASIC_1601_FEATURE_RECOVERY_JOB,
    reapStalePaidBasic1601FeatureRecovery,
} from './v2-paid-basic-1601-feature-recovery';
import {
    executePaidBasic010351Recovery, finishPaidBasic010351Recovery, PAID_BASIC_010351_RECOVERY_JOB,
    reapStalePaidBasic010351Recovery,
} from './v2-paid-basic-010351-recovery';

import {
    emitAnalysisLifecycleEvent,
} from '@/lib/services/analytics-server';
import { safeAnalyticsErrorCode } from '@/lib/services/analytics-funnel';
import {
    dispatchAnalysisV2Job,
    dispatchReservedAnalysisV2Job,
} from './v2-tasks';
import {
    AnalysisV2SchedulerContinuationError,
    type AnalysisV2SchedulerContinuationReason,
} from './v2-ai-scheduler-continuation';
import {
    ANALYSIS_V2_GENERIC_JOB_FAILURE_CODE,
    isAnalysisV2WorkerErrorCode,
} from './v2-worker-error-codes';
import {
    AnalysisProviderAdmissionCapacityPendingError,
    AnalysisProviderAdmissionClaimConflictError,
    AnalysisProviderAdmissionFenceError,
    AnalysisProviderAdmissionIdentityConflictError,
    AnalysisProviderAdmissionPersistenceError,
    AnalysisProviderAdmissionResolutionPendingError,
} from './provider-admission-store';
const PROFILE_FETCH_JOB_PATTERN = /^track:profiles:batch:\d+$/;
const PROFILE_AI_JOB_PATTERN = /^track:profile-ai:batch:\d+$/;
const PRIVATE_NAME_JOB_PATTERN = /^track:private-names:batch:\d+$/;
const AI_ADMISSION_FAILURE_CODES: ReadonlySet<AnalysisV2AiAdmissionErrorCode> =
    new Set([
        'ANALYSIS_V2_AI_CAPACITY_PENDING',
        'ANALYSIS_V2_PROVIDER_ADMISSION_CAPACITY_PENDING',
        'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
        'ANALYSIS_V2_AI_QUARANTINE_ACTIVE',
        'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
    ]);
export const ANALYSIS_V2_JOB_MAX_ATTEMPTS = 7;
export const ANALYSIS_V2_FINALIZER_MAX_ATTEMPTS = 20;

export type AnalysisV2StageId =
    | 'relationships'
    | 'target_evidence'
    | 'profile_fetch'
    | 'profile_ai'
    | 'private_names'
    | 'primary_join'
    | 'screening'
    | 'reverse_likes'
    | 'partner_safety'
    | 'final_score'
    | 'narrative'
    | 'finalize';

const AI_PROVIDER_STAGES: ReadonlySet<AnalysisV2StageId> = new Set([
    'profile_ai',
    'private_names',
    'screening',
    'partner_safety',
    'narrative',
]);
const RISK_POLICY_STAGES: ReadonlySet<AnalysisV2StageId> = new Set([
    'screening', 'reverse_likes', 'partner_safety', 'final_score', 'narrative',
]);
/** Stages that apply the paid gender gate read the pinned rule without loading the AI policy. */
const PAID_GENDER_GATE_STAGES: ReadonlySet<AnalysisV2StageId> = new Set(['primary_join', 'finalize']);

type CheckpointWithKind<K extends AnalysisV2DagManifestCheckpoint['kind']> = Extract<
    AnalysisV2DagManifestCheckpoint extends infer Checkpoint
        ? Checkpoint extends { kind: infer Kind }
            ? K extends Kind
                ? Omit<Checkpoint, 'kind'> & { kind: K }
                : never
            : never
        : never,
    { kind: K }
>;

export interface AnalysisV2StageCheckpointMap {
    relationships: CheckpointWithKind<'relationships'>;
    target_evidence: CheckpointWithKind<'target_evidence'>;
    profile_fetch: CheckpointWithKind<'profile_fetch_batch'>;
    profile_ai: CheckpointWithKind<'profile_ai_batch'>;
    private_names: CheckpointWithKind<'private_name_batch'>;
    primary_join: CheckpointWithKind<'primary_join'>;
    screening: CheckpointWithKind<'screening'>;
    reverse_likes: CheckpointWithKind<'reverse_likes'>;
    partner_safety: CheckpointWithKind<'partner_safety'>;
    final_score: CheckpointWithKind<'final_score'>;
    narrative: CheckpointWithKind<'narrative'>;
    finalize: null;
}

export interface AnalysisV2StageExecutorContext<S extends AnalysisV2StageId> {
    stage: S;
    claim: ClaimedAnalysisV2Job;
    job: AnalysisV2DagJob;
    state: AnalysisV2DagState;
    aiStagePolicyVersion: string | null;
    /** Parsed once from this request's immutable policy snapshot. */
    schedulerCapability?: AiSchedulerCapability;
    followupOutputHeadroom?: boolean;
    paidVertexIncidentRecovery?: true;
    continuedBasicProfileRecovery?: true;
    paidBasic010351Successor?: true;
    paidStandard005408Successor?: true;
    paidPlus010417ArchiveRecovery?: true;
    publicDisplayNameTriage?: true;
    publicDisplayNameAdvisory?: true;
    /** Paid gender rule v2: name-only male exclusion, zero-post denominator, 20% gate. */
    paidGenderRuleV2?: true;
    /** Named public accounts get a first pass from the display name, username and profile picture. */
    publicProfileTextTriage?: true;
    /** Pinned per paid order: v2.11 featureAnalysis runs with LOW instead of HIGH thinking. */
    featureThinkingLevel?: 'LOW';
    /** Pinned per paid order: v2.11 featureAnalysis also screens business and pet accounts. */
    featureSubjectScreen?: 'nonpersonal-subject-v1';
    /** Pinned per paid order with LOW thinking: v2.11 featureAnalysis sends images after the first at LOW. */
    featureFeedMediaResolution?: 'LOW';
    /** Pinned per paid order: Korean female given names settle unresolved women; pet subjects need profile text. */
    profileTextGenderRule?: 'korean-name-pet-text-v1';
    /** Primary join and finalize read the pinned gender rule only when they gate a paid order. */
    loadPaidGenderRuleV2?: () => Promise<boolean>;
    retainedStandard0956UnavailableResolvers?: readonly string[];
    retainedStandard1053Profiles?: readonly RetainedStandard1053Profile[];
    retainedPlus1037ProfileBatches?: readonly RetainedPlus1037ProfileBatch[];
    /** Conditional work can request the same validated policy after its eligibility checks. */
    loadAiPolicy?: () => Promise<{
        aiStagePolicyVersion: AiStagePolicyVersion;
        schedulerCapability: AiSchedulerCapability;
        followupOutputHeadroom?: boolean;
        featureThinkingLevel?: 'LOW';
        featureSubjectScreen?: 'nonpersonal-subject-v1';
        featureFeedMediaResolution?: 'LOW';
    }>;
    riskPolicyVersion: 'risk-policy-v2.3' | RiskPolicyVersion | null;
    handlerDeadlineAtMs?: number;
    /** Reports the exact profile whose work is starting; persistence masks the handle. */
    reportActiveProfile?: (
        username: string,
        preview?: AnalysisV2ProgressCandidateMediaPreview,
        signal?: {
            currentOrdinal: number;
            totalCount: number;
            callPhase: ProgressCallPhase;
        },
    ) => Promise<void>;
}

export type AnalysisV2StageExecutor<S extends AnalysisV2StageId> = (
    context: AnalysisV2StageExecutorContext<S>
) => Promise<Readonly<{ checkpoint: AnalysisV2StageCheckpointMap[S] }>>;

/** Missing keys intentionally fail closed; production opens only explicitly registered stages. */
export type AnalysisV2StageExecutorRegistry = Readonly<{
    [S in AnalysisV2StageId]?: AnalysisV2StageExecutor<S>;
}>;

export type AnalysisV2JobHandler = (
    job: ClaimedAnalysisV2Job
) => Promise<readonly AnalysisV2JobSuccessor[]>;

export type AnalysisV2JobDispatcher = (
    requestId: string,
    jobKey: string
) => Promise<unknown>;

export type AnalysisV2TerminalFailureFinalizer = (
    claim: ClaimedAnalysisV2Job,
    errorCode: string
) => Promise<unknown>;

export type AnalysisV2TerminalMediaCleanup = () => Promise<unknown>;
export type AnalysisV2TerminalFailureIntentLoader = (
    claim: ClaimedAnalysisV2Job
) => Promise<string | null>;

export type AnalysisV2WorkerOutcome =
    | Readonly<{ status: 'already_terminal' }>
    | Readonly<{ status: 'retry'; errorCode: string }>
    | Readonly<{ status: 'failed'; errorCode: string }>
    | Readonly<{
        status: 'continuation';
        errorCode: AnalysisV2SchedulerContinuationReason;
        pendingRecoveryCount: number;
    }>
    | Readonly<{
        status: 'completed';
        successorCount: number;
        pendingRecoveryCount: number;
    }>;

const PROVIDER_RUN_CLEANUP_REQUIRED_CODE =
    'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED';
const PROVIDER_RUN_CLEANUP_DEFER_CODES = new Set([
    PROVIDER_RUN_CLEANUP_REQUIRED_CODE,
    'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_INTENT_CONFLICT',
]);

export type AnalysisV2JobFailureDisposition = 'permanent' | 'transient' | 'fence';

type AnalysisV2ExecutionPhase = 'handler' | 'dag_load' | 'policy_load' | 'progress'
    | 'stage_execute' | 'stage_checkpoint';

export class AnalysisV2JobExecutionError extends Error {
    readonly code: string;
    readonly disposition: AnalysisV2JobFailureDisposition;
    readonly retryable: boolean;

    constructor(
        code: string,
        disposition: AnalysisV2JobFailureDisposition | boolean
    ) {
        const safeCode = isAnalysisV2WorkerErrorCode(code)
            ? code
            : ANALYSIS_V2_GENERIC_JOB_FAILURE_CODE;
        super(safeCode);
        this.name = 'AnalysisV2JobExecutionError';
        this.code = safeCode;
        this.disposition = !isAnalysisV2WorkerErrorCode(code)
            ? 'permanent'
            : typeof disposition === 'boolean'
                ? disposition ? 'transient' : 'permanent'
                : disposition;
        this.retryable = this.disposition === 'transient';
    }
}

/**
 * An unclassified failure (the generic handler code) is retried as transient
 * while the job's attempt count is at most this limit, so it runs at most
 * limit + 1 times. The count is the durable job-row counter that every claim
 * raises and nothing resets within a generation, so a deterministic bug stops
 * after the limit. The Cloud Tasks queue backoff spaces the retries. A retry
 * re-enters the same audited AI attempts and reserved provider runs, so it
 * cannot dispatch or start paid work twice.
 */
export const ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT = 2;

export function shouldRetryUnclassifiedAnalysisV2Failure(
    failure: Pick<AnalysisV2JobExecutionError, 'code' | 'disposition'>,
    attemptCount: number,
    maxAttempts: number,
    sourceError?: unknown,
): boolean {
    if (failure.disposition !== 'permanent'
        || categorizeAnalysisFailureCode(failure.code).category !== 'unclassified') return false;
    // A thrown code the worker registry does not list still reaches here as the generic
    // code. When the category rules place it in a fail-fast or drop category (a drift,
    // invalid input, fence or billing code), keep the order stopping at once as before.
    const sourceCode = sourceError instanceof Error ? failureMessageCode(sourceError.message) : undefined;
    if (sourceCode && sourceCode !== failure.code) {
        const { retryPolicy } = categorizeAnalysisFailureCode(sourceCode);
        if (retryPolicy === 'fail_fast' || retryPolicy === 'drop') return false;
    }
    return Number.isSafeInteger(attemptCount)
        && attemptCount >= 1
        && attemptCount <= ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT
        && attemptCount < maxAttempts;
}

const defaultDagStateStore = createSupabaseAnalysisV2DagStateStore();
const defaultProgressReporter = createAnalysisV2ProgressReporter({
    reloadState: requestId => defaultDagStateStore.load(requestId),
});
const EMPTY_EXECUTOR_REGISTRY: AnalysisV2StageExecutorRegistry = Object.freeze({});

export async function finalizeAnalysisV2TerminalFailure(
    claim: ClaimedAnalysisV2Job,
    errorCode: string,
    dependencies: {
        prepareProviderRuns?: typeof prepareAnalysisV2ProviderRunsForTerminalFailure;
        failRequest?: AnalysisV2TerminalFailureFinalizer;
        analysisLifecycleEventEmitter?: typeof emitAnalysisLifecycleEvent;
    } = {}
): Promise<unknown> {
    const failure = {
        requestId: claim.requestId,
        jobKey: claim.jobKey,
        claimToken: claim.claimToken,
        jobInputHash: claim.inputHash,
        errorCode,
    };
    await (dependencies.prepareProviderRuns
        ?? prepareAnalysisV2ProviderRunsForTerminalFailure)(failure);
    const result = await (dependencies.failRequest
        ?? (input => analysisV2ResultStore.fail({
            requestId: input.requestId,
            jobKey: input.jobKey,
            claimToken: input.claimToken,
            jobInputHash: input.inputHash,
            errorCode,
        })))(claim, errorCode);
    try {
        await (dependencies.analysisLifecycleEventEmitter ?? emitAnalysisLifecycleEvent)({
            requestId: claim.requestId,
            eventName: 'analysis_failed',
            errorCode: safeAnalyticsErrorCode({ code: errorCode }),
        });
    } catch {
        // Analytics is fail-open and must never change terminalization.
    }
    return result;
}

const cleanupTerminalMedia: AnalysisV2TerminalMediaCleanup = async () => {
    await cleanupConfiguredAnalysisV2TerminalMedia();
};

const loadTerminalFailureIntent: AnalysisV2TerminalFailureIntentLoader = async claim => {
    const exactIntentLoader = analysisV2ProviderRunStore.loadCleanupIntentForJob;
    const intent = exactIntentLoader
        ? await exactIntentLoader({
            requestId: claim.requestId,
            jobKey: claim.jobKey,
            jobInputHash: claim.inputHash,
        })
        : await analysisV2ProviderRunStore.loadCleanupIntent(claim.requestId);
    if (!intent) return null;
    if (
        intent.jobKey !== claim.jobKey
        || intent.jobInputHash !== claim.inputHash
    ) {
        throw new Error('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED');
    }
    return intent.errorCode;
};

function executionError(code: string, disposition: AnalysisV2JobFailureDisposition): never {
    throw new AnalysisV2JobExecutionError(code, disposition);
}

function assertBootstrapClaim(job: ClaimedAnalysisV2Job): void {
    if (
        job.jobKey !== ANALYSIS_V2_BOOTSTRAP_JOB_KEY
        || job.track !== 'coordinator'
        || job.kind !== 'bootstrap'
        || job.batch !== null
    ) {
        executionError('ANALYSIS_V2_JOB_DEFINITION_MISMATCH', 'permanent');
    }
    if (
        job.inputHash
        !== analysisV2JobInputHash(job.requestId, ANALYSIS_V2_BOOTSTRAP_JOB_KEY)
    ) {
        executionError('ANALYSIS_V2_JOB_INPUT_MISMATCH', 'permanent');
    }
}

function isKnownAnalysisV2JobKey(jobKey: string): boolean {
    return jobKey === ANALYSIS_V2_RELATIONSHIPS_JOB_KEY
        || jobKey === ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY
        || jobKey === ANALYSIS_V2_PRIMARY_JOIN_JOB_KEY
        || jobKey === ANALYSIS_V2_CANDIDATE_SCREENING_JOB_KEY
        || jobKey === ANALYSIS_V2_REVERSE_LIKES_JOB_KEY
        || jobKey === ANALYSIS_V2_PARTNER_SAFETY_JOB_KEY
        || jobKey === ANALYSIS_V2_FINAL_SCORE_JOB_KEY
        || jobKey === ANALYSIS_V2_NARRATIVE_JOB_KEY
        || jobKey === ANALYSIS_V2_FINALIZE_JOB_KEY
        || PROFILE_FETCH_JOB_PATTERN.test(jobKey)
        || PROFILE_AI_JOB_PATTERN.test(jobKey)
        || PRIVATE_NAME_JOB_PATTERN.test(jobKey);
}

function stageForJob(job: AnalysisV2DagJob): AnalysisV2StageId {
    if (job.jobKey === ANALYSIS_V2_RELATIONSHIPS_JOB_KEY) return 'relationships';
    if (job.jobKey === ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY) return 'target_evidence';
    if (job.jobKey === ANALYSIS_V2_PRIMARY_JOIN_JOB_KEY) return 'primary_join';
    if (job.jobKey === ANALYSIS_V2_CANDIDATE_SCREENING_JOB_KEY) return 'screening';
    if (job.jobKey === ANALYSIS_V2_REVERSE_LIKES_JOB_KEY) return 'reverse_likes';
    if (job.jobKey === ANALYSIS_V2_PARTNER_SAFETY_JOB_KEY) return 'partner_safety';
    if (job.jobKey === ANALYSIS_V2_FINAL_SCORE_JOB_KEY) return 'final_score';
    if (job.jobKey === ANALYSIS_V2_NARRATIVE_JOB_KEY) return 'narrative';
    if (job.jobKey === ANALYSIS_V2_FINALIZE_JOB_KEY) return 'finalize';
    if (PROFILE_FETCH_JOB_PATTERN.test(job.jobKey)) return 'profile_fetch';
    if (PROFILE_AI_JOB_PATTERN.test(job.jobKey)) return 'profile_ai';
    if (PRIVATE_NAME_JOB_PATTERN.test(job.jobKey)) return 'private_names';
    return executionError('ANALYSIS_V2_JOB_HANDLER_UNAVAILABLE', 'permanent');
}

function persistedBatch(
    batches: AnalysisV2DagState['profileFetchBatches'],
    job: AnalysisV2DagJob
): boolean {
    return job.batch !== null && Boolean(batches?.some(batch => (
        batch.batch === job.batch && batch.producerInputHash === job.inputHash
    )));
}

function hasPersistedCheckpoint(
    stage: AnalysisV2StageId,
    job: AnalysisV2DagJob,
    state: AnalysisV2DagState
): boolean {
    switch (stage) {
        case 'relationships': return state.relationships !== undefined;
        case 'target_evidence': return state.targetEvidence !== undefined;
        case 'profile_fetch': return persistedBatch(state.profileFetchBatches, job);
        case 'profile_ai': return persistedBatch(state.profileAiBatches, job);
        case 'private_names': return persistedBatch(state.privateNameBatches, job);
        case 'primary_join': return state.primaryJoin !== undefined;
        case 'screening': return state.screening !== undefined;
        case 'reverse_likes': return state.reverseLikes !== undefined;
        case 'partner_safety': return state.partnerSafety !== undefined;
        case 'final_score': return state.finalScore !== undefined;
        case 'narrative': return state.narrative !== undefined;
        case 'finalize': return false;
    }
}

function plannedJobForClaim(
    claim: ClaimedAnalysisV2Job,
    plan: AnalysisV2DagPlan,
    state: AnalysisV2DagState
): Readonly<{ job: AnalysisV2DagJob; stage: AnalysisV2StageId }> {
    const candidate = plan.jobs.find(job => job.jobKey === claim.jobKey);
    if (!candidate) {
        if (isKnownAnalysisV2JobKey(claim.jobKey)) {
            executionError('ANALYSIS_V2_JOB_DEPENDENCY_NOT_READY', 'transient');
        }
        executionError('ANALYSIS_V2_JOB_UNKNOWN', 'permanent');
    }
    if (candidate.inputHash !== claim.inputHash) {
        executionError('ANALYSIS_V2_JOB_INPUT_MISMATCH', 'permanent');
    }

    let planned: AnalysisV2DagJob;
    try {
        planned = assertAnalysisV2DagJob(plan, claim);
    } catch {
        return executionError('ANALYSIS_V2_DAG_PLAN_INVALID', 'permanent');
    }
    if (
        planned.track !== claim.track
        || planned.kind !== claim.kind
        || planned.batch !== claim.batch
    ) {
        executionError('ANALYSIS_V2_JOB_DEFINITION_MISMATCH', 'permanent');
    }

    for (const dependencyKey of planned.requiredJobKeys) {
        const dependency = plan.jobs.find(job => job.jobKey === dependencyKey);
        if (!dependency) executionError('ANALYSIS_V2_DAG_PLAN_INVALID', 'permanent');
        const dependencyStage = stageForJob(dependency);
        if (!hasPersistedCheckpoint(dependencyStage, dependency, state)) {
            executionError('ANALYSIS_V2_JOB_DEPENDENCY_NOT_READY', 'transient');
        }
    }

    return Object.freeze({ job: planned, stage: stageForJob(planned) });
}

function canonicalPlan(
    claim: ClaimedAnalysisV2Job,
    state: AnalysisV2DagState
): Readonly<{ plan: AnalysisV2DagPlan; job: AnalysisV2DagJob; stage: AnalysisV2StageId }> {
    let plan: AnalysisV2DagPlan;
    try {
        plan = buildAnalysisV2DagPlan(claim.requestId, state);
    } catch {
        return executionError('ANALYSIS_V2_DAG_PLAN_INVALID', 'permanent');
    }
    const planned = plannedJobForClaim(claim, plan, state);
    return Object.freeze({ plan, ...planned });
}

async function loadDagState(
    claim: ClaimedAnalysisV2Job,
    store: AnalysisV2DagStateStore
): Promise<AnalysisV2DagState> {
    const state = await store.load(claim.requestId);
    if (!state) executionError('ANALYSIS_V2_DAG_SCOPE_MISSING', 'permanent');
    return state;
}

const CHECKPOINT_KIND_BY_STAGE: Readonly<
    Partial<Record<AnalysisV2StageId, AnalysisV2DagManifestCheckpoint['kind']>>
> = Object.freeze({
    relationships: 'relationships',
    target_evidence: 'target_evidence',
    profile_fetch: 'profile_fetch_batch',
    profile_ai: 'profile_ai_batch',
    private_names: 'private_name_batch',
    primary_join: 'primary_join',
    screening: 'screening',
    reverse_likes: 'reverse_likes',
    partner_safety: 'partner_safety',
    final_score: 'final_score',
    narrative: 'narrative',
});

function assertCheckpointMatchesJob(
    stage: AnalysisV2StageId,
    job: AnalysisV2DagJob,
    checkpoint: AnalysisV2DagManifestCheckpoint | null
): asserts checkpoint is AnalysisV2DagManifestCheckpoint {
    if (stage === 'finalize') {
        if (checkpoint !== null) {
            executionError('ANALYSIS_V2_STAGE_CHECKPOINT_MISMATCH', 'permanent');
        }
        return;
    }
    if (!checkpoint || checkpoint.kind !== CHECKPOINT_KIND_BY_STAGE[stage]) {
        executionError('ANALYSIS_V2_STAGE_CHECKPOINT_MISMATCH', 'permanent');
    }
    if (
        checkpoint.kind === 'profile_fetch_batch'
        || checkpoint.kind === 'profile_ai_batch'
        || checkpoint.kind === 'private_name_batch'
    ) {
        if (
            job.batch === null
            || checkpoint.manifest.batch !== job.batch
            || checkpoint.manifest.producerInputHash !== job.inputHash
        ) {
            executionError('ANALYSIS_V2_STAGE_CHECKPOINT_MISMATCH', 'permanent');
        }
    }
}

async function executeRegisteredStage<S extends AnalysisV2StageId>(
    stage: S,
    registry: AnalysisV2StageExecutorRegistry,
    context: Omit<AnalysisV2StageExecutorContext<S>, 'stage'>
): Promise<AnalysisV2StageCheckpointMap[S]> {
    const executor = registry[stage] as AnalysisV2StageExecutor<S> | undefined;
    if (!executor) executionError('ANALYSIS_V2_JOB_HANDLER_UNAVAILABLE', 'permanent');
    const result = await executor({ stage, ...context });
    if (!result || !Object.prototype.hasOwnProperty.call(result, 'checkpoint')) {
        executionError('ANALYSIS_V2_STAGE_CHECKPOINT_MISMATCH', 'permanent');
    }
    return result.checkpoint;
}

/**
 * Progress is a projection of the durable DAG, not the stage's correctness
 * boundary. Keep non-fence persistence/transport drift out of task failure
 * handling, including while an older reporter implementation is rolling out.
 */
async function invokeProgressOperation<T>(input: {
    claim: ClaimedAnalysisV2Job;
    operation: 'initialize' | 'report' | 'heartbeat';
    run: () => Promise<T>;
    reporter?: AnalysisV2ProgressReporter | null;
}): Promise<T | undefined> {
    if (!input.reporter) return undefined;
    try {
        return await input.run();
    } catch (error) {
        if (isAnalysisV2ProgressFenceFailure(error)) throw error;
        if (!isAnalysisV2ProgressNonFenceFailure(error)) throw error;
        emitAnalysisV2ProgressFailOpen({
            claim: input.claim,
            operation: input.operation,
            error,
        });
        return undefined;
    }
}

/**
 * Executes one durable DAG stage. The worker owns the manifest fence and derives fanout only
 * from a fresh canonical state, so provider retries cannot invent topology.
 */
export async function executeAnalysisV2DagJob(
    claim: ClaimedAnalysisV2Job,
    dependencies: {
        stateStore?: AnalysisV2DagStateStore;
        executors?: AnalysisV2StageExecutorRegistry;
        progressReporter?: AnalysisV2ProgressReporter | null;
        aiPolicyStore?: AnalysisV2AiPolicyStore;
        handlerDeadlineAtMs?: number;
        onPhase?: (phase: AnalysisV2ExecutionPhase) => void;
    } = {}
): Promise<readonly AnalysisV2JobSuccessor[]> {
    dependencies.onPhase?.('dag_load');
    const stateStore = dependencies.stateStore ?? defaultDagStateStore;
    const executors = dependencies.executors ?? (
        dependencies.stateStore !== undefined
            ? EMPTY_EXECUTOR_REGISTRY
            : getAnalysisV2ProductionExecutorRegistry()
    );
    const progressReporter = dependencies.progressReporter !== undefined
        ? dependencies.progressReporter
        : dependencies.stateStore || dependencies.executors
            ? null
            : defaultProgressReporter;
    const aiPolicyStore = dependencies.aiPolicyStore ?? analysisV2AiPolicyStore;
    const handlerDeadlineAtMs = dependencies.handlerDeadlineAtMs
        ?? performance.now() + 300_000;
    if (!Number.isFinite(handlerDeadlineAtMs) || handlerDeadlineAtMs < 0) {
        executionError('ANALYSIS_V2_AI_DEADLINE_TOO_SHORT', 'transient');
    }

    if (claim.jobKey === ANALYSIS_V2_BOOTSTRAP_JOB_KEY) {
        assertBootstrapClaim(claim);
        const state = await stateStore.initializeScope({
            requestId: claim.requestId,
            jobKey: ANALYSIS_V2_BOOTSTRAP_JOB_KEY,
            inputHash: claim.inputHash,
            claimToken: claim.claimToken,
        });
        let plan: AnalysisV2DagPlan;
        try {
            plan = buildAnalysisV2DagPlan(claim.requestId, state);
            const bootstrap = assertAnalysisV2DagJob(plan, claim);
            if (
                bootstrap.track !== claim.track
                || bootstrap.kind !== claim.kind
                || bootstrap.batch !== claim.batch
            ) {
                executionError('ANALYSIS_V2_JOB_DEFINITION_MISMATCH', 'permanent');
            }
        } catch (error) {
            if (error instanceof AnalysisV2JobExecutionError) throw error;
            return executionError('ANALYSIS_V2_DAG_PLAN_INVALID', 'permanent');
        }
        dependencies.onPhase?.('progress');
        await invokeProgressOperation({
            claim,
            operation: 'initialize',
            reporter: progressReporter,
            run: () => progressReporter!.initialize({ claim, state }),
        });
        return successorsForAnalysisV2Job(plan, claim);
    }

    const state = await loadDagState(claim, stateStore);
    const current = canonicalPlan(claim, state);
    if (hasPersistedCheckpoint(current.stage, current.job, state)) {
        dependencies.onPhase?.('progress');
        await invokeProgressOperation({
            claim,
            operation: 'report',
            reporter: progressReporter,
            run: () => progressReporter!.report({
                claim,
                state,
                stage: current.stage,
                includeStageEvent: false,
            }),
        });
        return successorsForAnalysisV2Job(current.plan, claim);
    }

    const loadAiPolicy = async () => {
        const runtimePolicy = await aiPolicyStore.loadAiRuntimePolicy?.(claim.requestId);
        const loaded = runtimePolicy?.snapshot.aiStage
            ?? await aiPolicyStore.loadAiStagePolicyVersion(claim.requestId);
        let aiStagePolicyVersion: AiStagePolicyVersion;
        try {
            aiStagePolicyVersion = assertSupportedAiStagePolicyVersion(loaded);
        } catch {
            return executionError('ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH', 'permanent');
        }
        // Older request fixtures and all historical policy snapshots stay on the exact legacy
        // runtime. A production store supplies the full immutable snapshot; parsing it here
        // makes scheduler admission independent of an environment value that can change mid-job.
        let schedulerCapability: AiSchedulerCapability = 'legacy';
        if (runtimePolicy || aiPolicyStore.loadPolicyVersionsSnapshot) {
            const snapshot = runtimePolicy?.snapshot
                ?? await aiPolicyStore.loadPolicyVersionsSnapshot?.(claim.requestId);
            if (!snapshot || snapshot.aiStage !== aiStagePolicyVersion) {
                executionError('ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH', 'permanent');
            }
            try {
                schedulerCapability = parseAiSchedulerPolicySnapshot(snapshot).capability;
            } catch {
                executionError('ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH', 'permanent');
            }
        }
        // The database pins LOW only on v2.11 scheduler-v1 paid orders.
        if ((runtimePolicy?.featureThinkingLevel || runtimePolicy?.featureSubjectScreen
            || runtimePolicy?.featureFeedMediaResolution || runtimePolicy?.profileTextGenderRule)
            && (aiStagePolicyVersion !== AI_STAGE_POLICY_V211_VERSION || schedulerCapability !== 'scheduler-v1')) {
            executionError('ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH', 'permanent');
        }
        // The database pins the feed override only next to LOW thinking.
        if (runtimePolicy?.featureFeedMediaResolution && runtimePolicy.featureThinkingLevel !== 'LOW') {
            executionError('ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH', 'permanent');
        }
        return {
            aiStagePolicyVersion,
            schedulerCapability,
            followupOutputHeadroom: runtimePolicy?.followupOutputHeadroom,
            paidVertexIncidentRecovery: runtimePolicy?.paidVertexIncidentRecovery,
            continuedBasicProfileRecovery: runtimePolicy?.continuedBasicProfileRecovery,
            paidBasic010351Successor: runtimePolicy?.paidBasic010351Successor,
            paidStandard005408Successor: runtimePolicy?.paidStandard005408Successor,
            paidPlus010417ArchiveRecovery: runtimePolicy?.paidPlus010417ArchiveRecovery,
            publicDisplayNameTriage: runtimePolicy?.publicDisplayNameTriage,
            publicDisplayNameAdvisory: runtimePolicy?.publicDisplayNameAdvisory,
            paidGenderRuleV2: runtimePolicy?.paidGenderRuleV2,
            publicProfileTextTriage: runtimePolicy?.publicProfileTextTriage,
            featureThinkingLevel: runtimePolicy?.featureThinkingLevel,
            featureSubjectScreen: runtimePolicy?.featureSubjectScreen,
            featureFeedMediaResolution: runtimePolicy?.featureFeedMediaResolution,
            profileTextGenderRule: runtimePolicy?.profileTextGenderRule,
            retainedStandard0956UnavailableResolvers: runtimePolicy?.retainedStandard0956UnavailableResolvers,
            retainedStandard1053Profiles: runtimePolicy?.retainedStandard1053Profiles,
            retainedPlus1037ProfileBatches: runtimePolicy?.retainedPlus1037ProfileBatches,
        };
    };
    dependencies.onPhase?.('policy_load');
    const aiPolicy = AI_PROVIDER_STAGES.has(current.stage) ? await loadAiPolicy() : null;
    let riskPolicyVersion:
        'risk-policy-v2.3' | RiskPolicyVersion | null = null;
    if (RISK_POLICY_STAGES.has(current.stage)) {
        const loaded = await aiPolicyStore.loadRiskPolicyVersion(claim.requestId);
        if (
            loaded !== 'risk-policy-v2.3'
            && !isRiskPolicyVersion(loaded)
        ) {
            executionError('ANALYSIS_V2_LEGACY_POLICY_INVALID', 'permanent');
        }
        riskPolicyVersion = loaded;
    }

    const activeProfileStage = current.stage === 'profile_fetch'
        || current.stage === 'profile_ai'
        ? current.stage
        : null;
    const activeProfileBatchTotal = activeProfileStage
        ? state.relationships?.profileBatches.find(batch => batch.batch === current.job.batch)
            ?.itemCount ?? null
        : null;
    if (activeProfileStage && activeProfileBatchTotal === null) {
        executionError('ANALYSIS_V2_PROFILE_PROGRESS_TOPOLOGY_MISSING', 'permanent');
    }
    const writeHeartbeat = progressReporter?.heartbeat?.bind(progressReporter);
    const activeProfileHeartbeat = writeHeartbeat && activeProfileStage && activeProfileBatchTotal !== null
        ? createAnalysisV2ProgressHeartbeat(signal => invokeProgressOperation({
            claim,
            operation: 'heartbeat',
            reporter: progressReporter,
            run: () => writeHeartbeat({
                claim,
                stage: activeProfileStage,
                totalCount: activeProfileBatchTotal,
                ...signal,
            }),
        }))
        : null;
    // Fence an idempotent stage-start checkpoint before entering provider/AI work. This keeps
    // long unresolved executors observable without emitting a duplicate stage event; the
    // completion report below remains responsible for the durable stage transition.
    dependencies.onPhase?.('progress');
    await invokeProgressOperation({
        claim,
        operation: 'report',
        reporter: progressReporter,
        run: () => progressReporter!.report({
            claim,
            state,
            stage: current.stage,
            includeStageEvent: false,
        }),
    });
    dependencies.onPhase?.('stage_execute');
    const checkpoint = await executeRegisteredStage(current.stage, executors, {
        claim,
        job: current.job,
        state,
        aiStagePolicyVersion: aiPolicy?.aiStagePolicyVersion ?? null,
        schedulerCapability: aiPolicy?.schedulerCapability ?? 'legacy',
        followupOutputHeadroom: aiPolicy?.followupOutputHeadroom,
        paidVertexIncidentRecovery: aiPolicy?.paidVertexIncidentRecovery,
        continuedBasicProfileRecovery: aiPolicy?.continuedBasicProfileRecovery,
        paidBasic010351Successor: aiPolicy?.paidBasic010351Successor,
        paidStandard005408Successor: aiPolicy?.paidStandard005408Successor,
        paidPlus010417ArchiveRecovery: aiPolicy?.paidPlus010417ArchiveRecovery,
        publicDisplayNameTriage: aiPolicy?.publicDisplayNameTriage,
        publicDisplayNameAdvisory: aiPolicy?.publicDisplayNameAdvisory,
        paidGenderRuleV2: aiPolicy?.paidGenderRuleV2,
        publicProfileTextTriage: aiPolicy?.publicProfileTextTriage,
        ...(aiPolicy?.featureThinkingLevel ? { featureThinkingLevel: aiPolicy.featureThinkingLevel } : {}),
        ...(aiPolicy?.featureSubjectScreen ? { featureSubjectScreen: aiPolicy.featureSubjectScreen } : {}),
        ...(aiPolicy?.featureFeedMediaResolution
            ? { featureFeedMediaResolution: aiPolicy.featureFeedMediaResolution } : {}),
        ...(aiPolicy?.profileTextGenderRule ? { profileTextGenderRule: aiPolicy.profileTextGenderRule } : {}),
        ...(!aiPolicy && PAID_GENDER_GATE_STAGES.has(current.stage) ? {
            loadPaidGenderRuleV2: async () => (
                await aiPolicyStore.loadAiRuntimePolicy?.(claim.requestId)
            )?.paidGenderRuleV2 === true,
        } : {}),
        retainedStandard0956UnavailableResolvers: aiPolicy?.retainedStandard0956UnavailableResolvers,
        retainedStandard1053Profiles: aiPolicy?.retainedStandard1053Profiles,
        retainedPlus1037ProfileBatches: aiPolicy?.retainedPlus1037ProfileBatches,
        ...(aiPolicy ? {} : { loadAiPolicy }),
        riskPolicyVersion,
        handlerDeadlineAtMs,
        ...(activeProfileHeartbeat ? {
            reportActiveProfile: (username: string, preview, signal) => activeProfileHeartbeat.report({
                username,
                currentOrdinal: signal?.currentOrdinal ?? 0,
                callPhase: signal?.callPhase ?? 'fetching',
                ...(preview === undefined ? {} : { preview }),
            }),
        } : {}),
    }).catch(error => {
        activeProfileHeartbeat?.discard();
        throw error;
    });
    dependencies.onPhase?.('progress');
    await activeProfileHeartbeat?.flush();
    dependencies.onPhase?.('stage_checkpoint');
    assertCheckpointMatchesJob(current.stage, current.job, checkpoint);
    if (checkpoint) await stateStore.checkpointManifest(claim, checkpoint);

    const persistedState = await loadDagState(claim, stateStore);
    const persisted = canonicalPlan(claim, persistedState);
    if (
        current.stage !== 'finalize'
        && !hasPersistedCheckpoint(persisted.stage, persisted.job, persistedState)
    ) {
        executionError('ANALYSIS_V2_STAGE_CHECKPOINT_NOT_VISIBLE', 'transient');
    }
    if (current.stage !== 'finalize') {
        dependencies.onPhase?.('progress');
        await invokeProgressOperation({
            claim,
            operation: 'report',
            reporter: progressReporter,
            run: () => progressReporter!.report({
                claim,
                state: persistedState,
                stage: current.stage,
            }),
        });
    }
    return successorsForAnalysisV2Job(persisted.plan, claim);
}

/** Compatibility alias retained for callers created with the Phase C foundation. */
export async function executeAnalysisV2FoundationJob(
    job: ClaimedAnalysisV2Job,
    dependencies: {
        stateStore?: AnalysisV2DagStateStore;
        executors?: AnalysisV2StageExecutorRegistry;
        progressReporter?: AnalysisV2ProgressReporter | null;
        aiPolicyStore?: AnalysisV2AiPolicyStore;
        handlerDeadlineAtMs?: number;
    } = {}
): Promise<readonly AnalysisV2JobSuccessor[]> {
    return executeAnalysisV2DagJob(job, dependencies);
}

const TRANSIENT_FAILURE_CODES = new Set([
    'AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR',
    'AI_GENERATION_RESPONSE_REJECTED_ERROR',
    'AI_RATE_LIMIT_ERROR',
    'ANALYSIS_V2_AI_ATTEMPT_NOT_READY',
    'ANALYSIS_V2_AI_CAPACITY_PENDING',
    'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
    'ANALYSIS_V2_AI_QUARANTINE_ACTIVE',
    'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
    'ANALYSIS_V2_GEMINI_LEASE_PERSISTENCE_ERROR',
    'ANALYSIS_V2_AI_RESULT_NOT_READY',
    'ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR',
    'ANALYSIS_V2_FINALIZE_NOT_READY',
    'ANALYSIS_V2_JOB_DEPENDENCY_NOT_READY',
    'ANALYSIS_V2_MEDIA_PREPARATION_TRANSIENT',
    'ANALYSIS_V2_PROFILE_AI_BATCH_NOT_READY',
    'ANALYSIS_V2_PROFILE_CHECKPOINT_NOT_READY',
    'ANALYSIS_V2_PROFILE_CONSUMER_NOT_READY',
    'ANALYSIS_V2_PROFILE_CONSUMER_RETRYABLE_OUTCOME',
    'ANALYSIS_V2_PROFILE_PROVIDER_RUN_RETRYABLE_OUTCOME',
    'ANALYSIS_V2_PROGRESS_CONFLICT',
    'ANALYSIS_V2_PROVIDER_RUN_ALREADY_RESERVED',
    'ANALYSIS_V2_PROVIDER_ADMISSION_CAPACITY_PENDING',
    'ANALYSIS_V2_PROVIDER_ADMISSION_PERSISTENCE_ERROR',
    'ANALYSIS_V2_PROVIDER_ADMISSION_RELEASE_REQUIRED',
    'ANALYSIS_V2_PROVIDER_ADMISSION_RENEW_REQUIRED',
    'ANALYSIS_V2_PROVIDER_ADMISSION_RESOLUTION_PENDING',
    'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_STATEMENT_TIMEOUT',
    'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_NOT_READY',
    'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED',
    'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY',
    'ANALYSIS_V2_RELATIONSHIP_EVIDENCE_NOT_READY',
    'ANALYSIS_V2_RELATIONSHIP_NOT_READY',
    'ANALYSIS_V2_RESULT_NOT_READY',
    'ANALYSIS_V2_SCREENING_NOT_READY',
    'ANALYSIS_V2_STAGE_CHECKPOINT_NOT_VISIBLE',
    'ANALYSIS_V2_TARGET_EVIDENCE_NOT_READY',
    'ANALYSIS_V2_TARGET_PROFILE_NOT_READY',
    'ANALYSIS_V2_TRANSIENT_TRANSPORT_ERROR',
    'DEV_STANDARD_ARCHIVE_STORAGE_RETRY',
    'SCRAPING_DATASET_TRANSIENT_ERROR',
    'SCRAPING_RUN_PENDING_ERROR',
]);

function isAiAdmissionFailureCode(
    value: string
): value is AnalysisV2AiAdmissionErrorCode {
    return AI_ADMISSION_FAILURE_CODES.has(value as AnalysisV2AiAdmissionErrorCode);
}

const PERMANENT_FAILURE_CODES = new Set([
    'AI_AMBIGUOUS_GENERATION_ERROR',
    'AI_GENERATION_REQUEST_ERROR',
    'AI_PROVIDER_BILLING_LIMIT_ERROR',
    'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE',
    'ANALYSIS_V2_JOB_HANDLER_UNAVAILABLE',
    'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_PERSISTENCE_ERROR',
    'ANALYSIS_V2_TARGET_PROFILE_UNAVAILABLE',
    'SCRAPING_PROVIDER_QUOTA_ERROR',
]);

const TRANSIENT_TRANSPORT_PATTERNS = [
    /\b(?:econnreset|etimedout|eai_again|enotfound)\b/i,
    /\b(?:network|socket|fetch failed|timed?\s*out|timeout|deadline exceeded)\b/i,
    /\babort(?:ed|error)?\b/i,
];

function failureMessageCode(message: string): string | undefined {
    return message.match(/^([A-Z][A-Z0-9_]{2,63})(?::|\s|\(|$)/)?.[1];
}

function stableFailureCode(error: Error): string | null {
    if (error instanceof VertexAiBudgetExceededError) {
        return `VERTEX_AI_BUDGET_${error.scope.toUpperCase()}_EXHAUSTED`;
    }
    const code = failureMessageCode(error.message);
    return isAnalysisV2WorkerErrorCode(code) ? code : null;
}

function hasTransientTransportSignal(error: unknown, depth = 0): boolean {
    if (!error || typeof error !== 'object' || depth > 2) return false;
    const candidate = error as { name?: unknown; message?: unknown; cause?: unknown };
    if (candidate.name === 'AbortError' || candidate.name === 'TimeoutError') return true;
    const message = candidate.message;
    return (
        typeof message === 'string'
        && TRANSIENT_TRANSPORT_PATTERNS.some(pattern => pattern.test(message))
    ) || hasTransientTransportSignal(candidate.cause, depth + 1);
}

function isFenceFailureCode(code: string): boolean {
    return code.endsWith('_FENCE_MISMATCH')
        || code === 'ANALYSIS_V2_JOB_LEASE_LOST';
}

function isDeterministicPersistenceFailure(error: Error): boolean {
    return /^[A-Z][A-Z0-9_]*_PERSISTENCE_ERROR:\s*(?:invalid\b|.*\b(?:drift|mismatch)\b)/i
        .test(error.message);
}

function isTransientProfileCheckpointFailure(error: Error): boolean {
    const match = error.message.match(
        /^ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: [A-Za-z ]+ failed \(([A-Za-z0-9_]{1,32})\)\.$/
    );
    if (!match) return false;
    const rpcCode = match[1].toUpperCase();
    return rpcCode === 'UNKNOWN'
        || rpcCode === 'PGRST000'
        || /^(?:08|40|53)[A-Z0-9]{3}$/.test(rpcCode)
        || /^(?:57P0[123]|57014|58030)$/.test(rpcCode);
}

function isTransientMediaObjectFailure(error: Error): boolean {
    const match = error.message.match(
        /^ANALYSIS_V2_(?:MEDIA_ARTIFACT|SOURCE_MEDIA_ARCHIVE)_OBJECT_ERROR: [a-z ]+ failed \((unknown|[1-5][0-9]{2})\)\.$/
    );
    if (!match) return false;
    if (match[1] === 'unknown') return true;
    const status = Number(match[1]);
    return status === 408 || status === 429 || status >= 500;
}

function failureDispositionForCode(
    code: string,
    error: Error
): AnalysisV2JobFailureDisposition {
    if (isFenceFailureCode(code)) return 'fence';
    if (
        code === 'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR'
        && isTransientProfileCheckpointFailure(error)
    ) {
        return 'transient';
    }
    if (
        (
            code === 'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR'
            || code === 'ANALYSIS_V2_SOURCE_MEDIA_ARCHIVE_OBJECT_ERROR'
        )
        && isTransientMediaObjectFailure(error)
    ) {
        return 'transient';
    }
    if (code === 'ANALYSIS_V2_COLLECTION_CONTEXT_INVALID_RESULT') {
        return 'transient';
    }
    if (TRANSIENT_FAILURE_CODES.has(code)) return 'transient';
    if (PERMANENT_FAILURE_CODES.has(code)) return 'permanent';
    if (isDeterministicPersistenceFailure(error)) return 'permanent';
    if (code.endsWith('_PERSISTENCE_ERROR')) return 'transient';
    if (code.endsWith('_RATE_LIMITED') || code.endsWith('_RATE_LIMIT_ERROR')) {
        return 'transient';
    }
    if (
        code.endsWith('_NOT_READY')
        || code.endsWith('_RETRYABLE_OUTCOME')
    ) {
        return 'transient';
    }
    if (
        code.includes('_VALIDATION_ERROR')
        || code.includes('_CONFIG_ERROR')
        || code.includes('_INVALID_')
        || code.endsWith('_INVALID')
        || code.includes('_SCOPE_')
        || code.includes('_BUDGET_')
        || code.includes('_LIMIT_')
        || code.endsWith('_DRIFT')
        || code.endsWith('_CONFLICT')
        || code.endsWith('_MISMATCH')
        || code.endsWith('_INCOMPLETE')
        || code.endsWith('_MISSING')
    ) {
        return 'permanent';
    }
    return 'permanent';
}

async function finalizeTerminalFailureOrDeferProviderCleanup(
    claim: ClaimedAnalysisV2Job,
    errorCode: string,
    store: AnalysisV2JobStore,
    finalizer: AnalysisV2TerminalFailureFinalizer
): Promise<Extract<AnalysisV2WorkerOutcome, { status: 'retry' }> | null> {
    try {
        await finalizer(claim, errorCode);
        return null;
    } catch (error) {
        return deferClaimForProviderCleanupRetry(claim, store, error);
    }
}

async function deferClaimForProviderCleanupRetry(
    claim: ClaimedAnalysisV2Job,
    store: AnalysisV2JobStore,
    error: unknown
): Promise<Extract<AnalysisV2WorkerOutcome, { status: 'retry' }>> {
    if (
        !(error instanceof Error)
        || !PROVIDER_RUN_CLEANUP_DEFER_CODES.has(error.message)
    ) {
        throw error;
    }
    const deferred = await store.deferTerminalCleanup(claim);
    if (!deferred.released || deferred.status !== 'pending') {
        throw new Error('ANALYSIS_V2_TERMINAL_FAILURE_CLEANUP_REQUIRED');
    }
    return Object.freeze({
        status: 'retry',
        errorCode: PROVIDER_RUN_CLEANUP_REQUIRED_CODE,
    });
}

/** Maps executor failures to one sanitized code and an explicit retry/fence disposition. */
export function classifyAnalysisV2JobFailure(error: unknown): AnalysisV2JobExecutionError {
    if (error instanceof AnalysisV2JobExecutionError) return error;
    if (error instanceof AnalysisV2AiDurableNarrativeRejectionError) {
        // The operation already checked for a reusable result. Retrying a
        // durable rejection cannot generate again or produce a checkpoint.
        // Keep the terminal receipt eligible for the existing operator recovery.
        return new AnalysisV2JobExecutionError('JOB_ATTEMPTS_EXHAUSTED', 'permanent');
    }
    if (error instanceof AnalysisV2DagStateConflictError) {
        return new AnalysisV2JobExecutionError('ANALYSIS_V2_DAG_STATE_CONFLICT', 'permanent');
    }
    if (error instanceof AnalysisV2DagScopeMissingError) {
        return new AnalysisV2JobExecutionError('ANALYSIS_V2_DAG_SCOPE_MISSING', 'permanent');
    }
    if (error instanceof AnalysisV2DagStateFenceError) {
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_DAG_STATE_FENCE_MISMATCH',
            'fence'
        );
    }
    if (error instanceof AnalysisV2JobFenceError) {
        // A stage-owned job-row fence (for example the profile gender plan lock)
        // means the lease expired or the request is no longer running. Like the
        // DAG and progress fences, the delivery stops without finalizing.
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_JOB_LEASE_FENCE_MISMATCH',
            'fence'
        );
    }
    if (error instanceof AnalysisV2ProgressFenceError) {
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_PROGRESS_FENCE_MISMATCH',
            'fence'
        );
    }
    if (error instanceof AnalysisV2ProgressConflictError) {
        return new AnalysisV2JobExecutionError('ANALYSIS_V2_PROGRESS_CONFLICT', 'transient');
    }
    if (error instanceof AnalysisProviderAdmissionCapacityPendingError) {
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_PROVIDER_ADMISSION_CAPACITY_PENDING',
            'transient',
        );
    }
    if (error instanceof AnalysisProviderAdmissionClaimConflictError) {
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_PROVIDER_ADMISSION_CLAIM_CONFLICT',
            'permanent',
        );
    }
    if (error instanceof AnalysisProviderAdmissionFenceError) {
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_PROVIDER_ADMISSION_PERSISTENCE_ERROR',
            'transient',
        );
    }
    if (error instanceof AnalysisProviderAdmissionIdentityConflictError) {
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_PROVIDER_ADMISSION_IDENTITY_CONFLICT',
            'permanent',
        );
    }
    if (error instanceof AnalysisProviderAdmissionResolutionPendingError) {
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_PROVIDER_ADMISSION_RESOLUTION_PENDING',
            'transient',
        );
    }
    if (error instanceof AnalysisProviderAdmissionPersistenceError) {
        return new AnalysisV2JobExecutionError(
            'ANALYSIS_V2_PROVIDER_ADMISSION_PERSISTENCE_ERROR',
            'transient',
        );
    }
    if (error instanceof Error) {
        if (error.name === 'ZodError') {
            return new AnalysisV2JobExecutionError(
                'ANALYSIS_V2_STAGE_SCHEMA_VALIDATION_ERROR',
                'permanent'
            );
        }
        const code = stableFailureCode(error);
        if (code) {
            return new AnalysisV2JobExecutionError(
                code,
                failureDispositionForCode(code, error)
            );
        }
        if (hasTransientTransportSignal(error)) {
            return new AnalysisV2JobExecutionError(
                'ANALYSIS_V2_TRANSIENT_TRANSPORT_ERROR',
                'transient'
            );
        }
    }
    return new AnalysisV2JobExecutionError(
        ANALYSIS_V2_GENERIC_JOB_FAILURE_CODE,
        'permanent'
    );
}

const DATABASE_WORKER_FAILURE_CODES = new Set([
    'ANALYSIS_V2_EVIDENCE_PERSISTENCE_ERROR',
    'ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR',
    'ANALYSIS_V2_AI_RESULT_PERSISTENCE_ERROR',
    'ANALYSIS_V2_DAG_STATE_PERSISTENCE_ERROR',
    'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR',
    'ANALYSIS_V2_AI_SCORING_STAGE_PERSISTENCE_ERROR',
    'ANALYSIS_V2_PROVIDER_RUN_PERSISTENCE_ERROR',
    'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_PERSISTENCE_ERROR',
    'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_STATEMENT_TIMEOUT',
]);

const GENERIC_EXECUTOR_DATABASE_CODES = new Set([
    '08003', '08006', '08P01', '22001', '22023',
    '23502', '23503', '23505', '23514', '40001', '40P01', '42501',
    '53100', '53200', '53300', '54000', '55P03', '57014', '57P01', '57P03',
    'P0001', 'PGRST000', 'PGRST001', 'PGRST002', 'PGRST003', 'PGRST202', 'PGRST204',
    'XX000',
]);

/** Keep one application location and omit the message, arguments and full stack. */
function executorErrorSite(error: unknown): string | undefined {
    if (!(error instanceof Error) || !error.stack) return;
    const header = Error.prototype.toString.call(error);
    if (!error.stack.startsWith(`${header}\n`)) return;
    for (const frame of error.stack.slice(header.length + 1).split('\n', 11)) {
        if (!/^\s+at\s/.test(frame)) continue;
        const site = frame.match(/(?:^|\/)((?:lib\/services\/(?:analysis|ai)\/[a-z0-9-]+\.ts|\.next\/server\/chunks\/[0-9]+\.js):[0-9]{1,8}:[0-9]{1,8})\)?$/)?.[1];
        if (site) return site;
    }
}

/**
 * Name the first schema issue by kind and field shape, never by value. Zod 4
 * starts the error stack at the caller of `parse`, so `error_site` already
 * names the failed parse; this adds which rule and which field broke.
 */
function schemaIssueFields(error: unknown): {
    schema_issue_code?: string;
    schema_issue_path?: string;
} {
    if (!(error instanceof Error) || error.name !== 'ZodError') return {};
    const issues: unknown = (error as { issues?: unknown }).issues;
    const first: unknown = Array.isArray(issues) ? issues[0] : undefined;
    if (first === null || typeof first !== 'object') return {};
    const { code, path } = first as { code?: unknown; path?: unknown };
    const segments = Array.isArray(path)
        ? path.slice(0, 12).map(segment => typeof segment === 'number'
            ? '*'
            // Schema keys are letter-only. Any other key, such as a record key,
            // could carry an identifier and is masked.
            : typeof segment === 'string' && /^[A-Za-z]{1,40}$/.test(segment) ? segment : '?')
        : [];
    return {
        schema_issue_code: typeof code === 'string' ? code : undefined,
        schema_issue_path: segments.length === 0 ? '$' : segments.join('.'),
    };
}

function emitAnalysisV2ExecutorFailure(
    claim: ClaimedAnalysisV2Job,
    phase: AnalysisV2ExecutionPhase,
    failure: AnalysisV2JobExecutionError,
    error: unknown,
    willRetry = false,
): void {
    try {
        const source = error instanceof Error ? error.message : '';
        const sourceCode = failureMessageCode(source);
        const generic = failure.code === ANALYSIS_V2_GENERIC_JOB_FAILURE_CODE;
        const rejectedCode = generic && error !== null && typeof error === 'object' && 'code' in error
            ? error.code
            : undefined;
        const databaseCode = sourceCode && DATABASE_WORKER_FAILURE_CODES.has(sourceCode)
            ? source.match(/\(((?:PGRST[0-9]{3}|[0-9][0-9A-Z]{4}|(?:F0|HV|P0|XX)[0-9A-Z]{3}))\)\.$/)?.[1]
            : typeof rejectedCode === 'string' && GENERIC_EXECUTOR_DATABASE_CODES.has(rejectedCode)
                ? rejectedCode : undefined;
        const vertexRateLimited = sourceCode === 'AI_RATE_LIMIT_ERROR';
        const { fields } = sanitizeOperationalEvent({
            event: 'analysis_v2.worker_executor_failed',
            severity: willRetry ? 'warn' : 'error',
            fields: {
                analysis_request_id: claim.requestId,
                job_key: observableAnalysisV2JobKey(claim.jobKey) ?? undefined,
                operation: 'worker',
                phase,
                attempt: claim.attemptCount,
                disposition: failure.disposition,
                retryable: willRetry || failure.retryable,
                error_code: failure.code,
                failure_category: categorizeAnalysisFailureCode(failure.code).category,
                error_name: error instanceof Error ? error.name : 'NonErrorRejection',
                // Stable codes are thrown from several places, so every failure names its site.
                error_site: executorErrorSite(error),
                ...schemaIssueFields(error),
                database_code: databaseCode,
                failure_reason: sourceCode,
                ...(vertexRateLimited ? { provider: 'gemini', status: 429 } : {}),
            },
        });
        // Dev disables external telemetry. Write sanitized fields to the worker log.
        if (willRetry) console.warn(JSON.stringify(fields));
        else console.error(JSON.stringify(fields));
    } catch {
        // Logging must not change failure handling, even if an error accessor throws.
    }
}

export async function processAnalysisV2TaskDelivery(
    delivery: AnalysisV2TaskDelivery,
    dependencies: {
        store?: AnalysisV2JobStore;
        stateStore?: AnalysisV2DagStateStore;
        executors?: AnalysisV2StageExecutorRegistry;
        progressReporter?: AnalysisV2ProgressReporter | null;
        aiPolicyStore?: AnalysisV2AiPolicyStore;
        handler?: AnalysisV2JobHandler;
        dispatch?: AnalysisV2JobDispatcher;
        dispatchReservedContinuation?: (
            reservation: Awaited<ReturnType<AnalysisV2JobStore['continueScheduler']>>,
            delaySeconds: number,
        ) => Promise<unknown>;
        terminalFailureFinalizer?: AnalysisV2TerminalFailureFinalizer;
        terminalMediaCleanup?: AnalysisV2TerminalMediaCleanup;
        terminalFailureIntentLoader?: AnalysisV2TerminalFailureIntentLoader;
        analysisLifecycleEventEmitter?: typeof emitAnalysisLifecycleEvent;
        handlerDeadlineAtMs?: number;
        jobLeaseSeconds?: number;
    } = {}
): Promise<AnalysisV2WorkerOutcome> {
    const store = dependencies.store ?? analysisV2JobStore;
    let phase: AnalysisV2ExecutionPhase = 'handler';
    const handler = dependencies.handler ?? (claim => executeAnalysisV2DagJob(claim, {
        stateStore: dependencies.stateStore,
        executors: dependencies.executors,
        progressReporter: dependencies.progressReporter,
        aiPolicyStore: dependencies.aiPolicyStore,
        handlerDeadlineAtMs: dependencies.handlerDeadlineAtMs,
        onPhase: next => { phase = next; },
    }));
    const dispatch = dependencies.dispatch ?? dispatchAnalysisV2Job;
    const terminalFailureFinalizer = dependencies.terminalFailureFinalizer ?? (
        (claimToFinalize, errorCode) => finalizeAnalysisV2TerminalFailure(
            claimToFinalize,
            errorCode,
            { analysisLifecycleEventEmitter: dependencies.analysisLifecycleEventEmitter },
        )
    );
    const maxAttempts = delivery.jobKey === ANALYSIS_V2_FINALIZE_JOB_KEY
        ? ANALYSIS_V2_FINALIZER_MAX_ATTEMPTS
        : delivery.jobKey === PAID_BASIC_2047_FEATURE_RECOVERY_JOB && delivery.generation === 9
            ? 11
            : delivery.jobKey === PAID_BASIC_2047_FEATURE_RECOVERY_JOB && delivery.generation === 8
                ? 9 : ANALYSIS_V2_JOB_MAX_ATTEMPTS;
    if ((delivery.jobKey === PAID_BASIC_2047_FEATURE_RECOVERY_JOB
        && await reapStalePaidBasic2047FeatureRecovery(delivery.requestId))
        || (delivery.jobKey === PAID_BASIC_1601_FEATURE_RECOVERY_JOB
        && await reapStalePaidBasic1601FeatureRecovery(delivery.requestId))
        || (delivery.jobKey === PAID_BASIC_010351_RECOVERY_JOB
            && await reapStalePaidBasic010351Recovery(delivery.requestId))) {
        return Object.freeze({ status: 'already_terminal' });
    }
    let claim: ClaimedAnalysisV2Job | null;
    try {
        claim = await store.claim(delivery, dependencies.jobLeaseSeconds, maxAttempts);
    } catch (error) {
        // A crash after requestCleanup commits can leave the failed owner's
        // lease live. The intent-owned takeover is the only path allowed to
        // replace that lease, and it is attempted only after the ordinary
        // claim reports the live-lease fence.
        if (
            !(error instanceof AnalysisV2JobLeaseBusyError)
            || !store.takeoverTerminalFailure
        ) {
            throw error;
        }
        try {
            claim = await store.takeoverTerminalFailure(
                delivery,
                dependencies.jobLeaseSeconds,
            );
        } catch {
            // Preserve normal lease-busy semantics when this delivery does
            // not belong to a pending terminal-failure intent.
            throw error;
        }
        if (!claim) throw error;
    }
    if (!claim) return Object.freeze({ status: 'already_terminal' });

    if (claim.jobKey === PAID_BASIC_2047_FEATURE_RECOVERY_JOB || claim.jobKey === PAID_BASIC_1601_FEATURE_RECOVERY_JOB
        || claim.jobKey === PAID_BASIC_010351_RECOVERY_JOB) {
        const is1601 = claim.jobKey === PAID_BASIC_1601_FEATURE_RECOVERY_JOB;
        const is010351 = claim.jobKey === PAID_BASIC_010351_RECOVERY_JOB;
        const execute = is010351 ? executePaidBasic010351Recovery
            : is1601 ? executePaidBasic1601FeatureRecovery : executePaidBasic2047FeatureRecovery;
        const finish = is010351 ? finishPaidBasic010351Recovery
            : is1601 ? finishPaidBasic1601FeatureRecovery : finishPaidBasic2047FeatureRecovery;
        try {
            await execute(claim, dependencies.handlerDeadlineAtMs ?? performance.now() + 300_000);
        } catch {
            if (claim.attemptCount < maxAttempts) {
                const errorCode = is010351 ? 'PAID_BASIC_010351_RECOVERY_UNAVAILABLE'
                    : is1601 ? 'PAID_BASIC_1601_FEATURE_RECOVERY_UNAVAILABLE' : 'PAID_BASIC_2047_FEATURE_RECOVERY_UNAVAILABLE';
                await store.releaseClaim(claim, { errorCode, retryable: true, maxAttempts });
                return Object.freeze({ status: 'retry', errorCode });
            }
        }
        await finish(claim);
        return Object.freeze({ status: 'completed', successorCount: 0, pendingRecoveryCount: 0 });
    }

    try {
        // The first durable job claim is the server-owned admission boundary. The
        // ledger's unique key makes later task retries harmless.
        await (dependencies.analysisLifecycleEventEmitter ?? emitAnalysisLifecycleEvent)({
            requestId: claim.requestId,
            eventName: 'analysis_started',
        });
    } catch {
        // Analytics is fail-open and must not delay or fail the worker.
    }

    let pendingTerminalFailure: string | null;
    try {
        pendingTerminalFailure = await (
            dependencies.terminalFailureIntentLoader ?? loadTerminalFailureIntent
        )(claim);
    } catch (error) {
        return deferClaimForProviderCleanupRetry(claim, store, error);
    }
    if (pendingTerminalFailure) {
        const cleanupRetry = await finalizeTerminalFailureOrDeferProviderCleanup(
            claim,
            pendingTerminalFailure,
            store,
            terminalFailureFinalizer
        );
        if (cleanupRetry) return cleanupRetry;
        try {
            await (dependencies.terminalMediaCleanup ?? cleanupTerminalMedia)();
        } catch {
            // The recovery sweep retries exact-generation cleanup after terminalization.
        }
        return Object.freeze({
            status: 'failed',
            errorCode: pendingTerminalFailure,
        });
    }

    const activeClaim = claim;
    let successors: readonly AnalysisV2JobSuccessor[];
    try {
        successors = await withPaidStandardCapacityJob({ ...activeClaim, handlerDeadlineAtMs: dependencies.handlerDeadlineAtMs }, async job => {
            const { data, error } = await supabaseAdmin.rpc('paid_standard_capacity_approved_v1', {
                p_request_id: job.requestId,
                p_job_key: job.jobKey,
                p_job_claim_token: job.claimToken,
            });
            // A failed read has no provider side effects and can be scheduled again.
            if (error || typeof data !== 'boolean') throw new VertexDispatchAuthorizationError('db_contention');
            if (data) return true;
            const lineage = await supabaseAdmin.rpc('paid_standard_capacity_lineage_v1', { p_request_id: job.requestId });
            if (lineage.error || typeof lineage.data !== 'boolean') throw new VertexDispatchAuthorizationError('db_contention');
            if (lineage.data) throw new VertexDispatchAuthorizationError('closed');
            return false;
        }, () => {
            const expanded = capturePaidStandardDispatchSelection();
            return withVertexDispatchAuthorization(async () => {
                const authorizationRpc = await expanded()
                    ? 'authorize_paid_standard_vertex_dispatch_v1' : 'authorize_analysis_v2_vertex_dispatch_v1';
                const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
                    authorizationRpc, {
                        p_request_id: activeClaim.requestId,
                        p_job_key: activeClaim.jobKey,
                        p_claim_token: activeClaim.claimToken,
                        p_job_input_hash: activeClaim.inputHash,
                    },
                ), { retryLockTimeout: true });
                if (isPostgresStatementTimeout(error) || isPostgresLockTimeout(error)) {
                    throw new VertexDispatchAuthorizationError('db_contention');
                }
                if (error || typeof data !== 'boolean') throw new Error('ANALYSIS_V2_VERTEX_DISPATCH_AUTHORIZATION_UNAVAILABLE');
                return data;
            }, () => handler(activeClaim));
        });
    } catch (error) {
        // Some durable stages run directly without the per-operation scheduler.
        let continuation = error;
        if (error instanceof VertexAiBudgetCapacityPendingError) {
            continuation = new AnalysisV2SchedulerContinuationError(
                'ANALYSIS_V2_AI_CAPACITY_PENDING', error.retryDelaySeconds,
            );
        } else if (error instanceof DevLiveVertexBudgetReservationPendingError
            || (error instanceof VertexDispatchAuthorizationError && error.reason === 'db_contention')) {
            continuation = new AnalysisV2SchedulerContinuationError('ANALYSIS_V2_AI_CAPACITY_PENDING', 5);
        }
        if (continuation instanceof AnalysisV2SchedulerContinuationError) {
            const reservation = await store.continueScheduler(
                claim,
                continuation.reason,
                continuation.delaySeconds,
            );
            let pendingRecoveryCount = 0;
            try {
                await (
                    dependencies.dispatchReservedContinuation
                    ?? ((reserved, delaySeconds) => dispatchReservedAnalysisV2Job(
                        reserved,
                        { delaySeconds },
                    ))
                )(reservation, continuation.delaySeconds);
            } catch {
                // The atomic reservation remains redispatchable. Recovery will replay the same
                // deterministic generation/task identity without re-opening provider admission.
                pendingRecoveryCount = 1;
            }
            return Object.freeze({
                status: 'continuation',
                errorCode: continuation.reason,
                pendingRecoveryCount,
            });
        }
        const failure = classifyAnalysisV2JobFailure(error);
        if (failure.disposition === 'fence') {
            throw new AnalysisV2JobFenceError(failure.code);
        }
        if (isAiAdmissionFailureCode(failure.code)) {
            const deferred = await store.deferAiCapacity(claim, failure.code);
            if (
                !deferred.released
                || deferred.status !== 'pending'
                || deferred.attemptCount !== claim.attemptCount - 1
            ) {
                throw new Error(
                    'ANALYSIS_V2_JOB_PERSISTENCE_ERROR: invalid AI capacity defer.'
                );
            }
            return Object.freeze({
                status: 'retry',
                errorCode: failure.code,
            });
        }
        if (shouldRetryUnclassifiedAnalysisV2Failure(failure, claim.attemptCount, maxAttempts, error)) {
            emitAnalysisV2ExecutorFailure(claim, phase, failure, error, true);
            const released = await store.releaseClaim(claim, {
                errorCode: failure.code,
                retryable: true,
                maxAttempts,
            });
            if (released.status === 'failed' || released.status === 'cancelled') {
                throw new Error('ANALYSIS_V2_TERMINAL_FAILURE_CLEANUP_REQUIRED');
            }
            return Object.freeze({ status: 'retry', errorCode: failure.code });
        }
        const exhausted = failure.retryable
            && claim.attemptCount >= maxAttempts;
        if (exhausted) {
            console.warn(JSON.stringify({
                event: 'analysis_v2_job_attempts_exhausted',
                kind: claim.kind,
                attemptCount: claim.attemptCount,
                causeCode: failure.code,
            }));
        }
        if (!failure.retryable || exhausted) {
            emitAnalysisV2ExecutorFailure(claim, phase, failure, error);
            const cleanupRetry = await finalizeTerminalFailureOrDeferProviderCleanup(
                claim,
                exhausted ? 'JOB_ATTEMPTS_EXHAUSTED' : failure.code,
                store,
                terminalFailureFinalizer
            );
            if (cleanupRetry) return cleanupRetry;
            try {
                await (dependencies.terminalMediaCleanup ?? cleanupTerminalMedia)();
            } catch {
                // The recovery sweep retries exact-generation cleanup after terminalization.
            }
            return Object.freeze({
                status: 'failed',
                errorCode: exhausted ? 'JOB_ATTEMPTS_EXHAUSTED' : failure.code,
            });
        }
        if (failure.code === 'ANALYSIS_V2_EVIDENCE_PERSISTENCE_ERROR'
            || failure.code === 'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR') {
            emitAnalysisV2ExecutorFailure(claim, phase, failure, error, true);
        }
        const released = await store.releaseClaim(claim, {
            errorCode: failure.code,
            retryable: failure.retryable,
            maxAttempts,
        });
        if (released.status === 'failed' || released.status === 'cancelled') {
            throw new Error('ANALYSIS_V2_TERMINAL_FAILURE_CLEANUP_REQUIRED');
        }
        return Object.freeze({ status: 'retry', errorCode: failure.code });
    }

    const dispatchable = await store.completeAndFanout(claim, successors);
    const settled = await Promise.allSettled(
        dispatchable.map(job => dispatch(job.requestId, job.jobKey))
    );
    const pendingRecoveryCount = settled.filter(result => result.status === 'rejected').length;
    return Object.freeze({
        status: 'completed',
        successorCount: dispatchable.length,
        pendingRecoveryCount,
    });
}
