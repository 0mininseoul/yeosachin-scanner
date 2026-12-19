import {
    loadPaidStandard0416RetainedFollowers, loadPaidStandard0416RetainedFollowing,
    STANDARD_0416_RETAINED_FOLLOWER_RECEIPT, STANDARD_0416_RETAINED_FOLLOWING_RECEIPT,
} from './v2-paid-standard-0416-retained-followers';
import { createHash } from 'node:crypto';
import {
    PAID_TARGET_POST_ACTOR, PAID_TARGET_POST_BUILD, PAID_TARGET_POST_CAP,
    readPaidTargetSinglePostProfile, runPaidTargetSinglePost,
} from '@/lib/services/instagram/providers/apify-paid-target-post';
import { successfulProfileAttempt } from '@/lib/services/instagram/providers/profile-attempt';
import {
    BASIC_170053_FOLLOWING_ARCHIVES_RECEIPT, loadPaidBasic170053FollowingArchives,
} from './v2-paid-basic-170053-following-archives';
import { loadPaidStandard1053FollowerUnion, STANDARD_1053_FOLLOWER_UNION_RECEIPT } from './v2-paid-standard-1053-follower-union';
import { loadPaidPlus1037FollowerUnion, PLUS_1037_FOLLOWER_UNION_RECEIPT } from './v2-paid-plus-1037-follower-union';
import { createPrivateNameBatchIdentity } from '@/lib/services/ai/private-name-analysis';
import { AI_STAGE_POLICY_V211_VERSION } from '@/lib/services/ai/stage-policy';
import { analysisV2CandidateId } from './v2-candidate-identity';
import {
    loadPaidBasicRetainedRelationships,
    PAID_BASIC_RETAINED_RELATIONSHIP_RECEIPTS,
} from './v2-paid-basic-retained-relationships';
import { loadPaidBasicRetainedToleranceRelationships } from './v2-paid-basic-retained-tolerance';
import { loadPaidBasic0501CoregentArchive, loadPaidBasic1332CoregentArchive } from './v2-paid-basic-0501-coregent-archive';
import { getAnalysisPlan } from '@/lib/domain/analysis/plan-catalog';
import { currentDevStandardArchive, DevStandardArchiveError } from '@/lib/services/dev-ui/standard-archive-runtime';
import {
    CODERX_PAID_1920_FOLLOWING_MAX_CHARGE_USD,
    CODERX_PAID_STANDARD_0416_FOLLOWING_MAX_CHARGE_USD,
    CODERX_PAID_STANDARD_1053_FOLLOWERS_MAX_CHARGE_USD,
    CODERX_PAID_FOLLOWING_RECOVERY_MAX_CHARGE_USD,
    CODERX_RELATIONSHIP_ACTOR_ID,
} from '@/lib/services/instagram/providers/coderx';
import {
    projectDevStandardArchiveProfile,
    projectDevStandardArchiveProfileResult,
    projectDevStandardArchiveRelationship,
    projectDevStandardArchiveTargetEvidence,
} from './v2-standard-archive-projection';
import {
    readDevStandardArchivedProfiles,
    readDevStandardArchivedRelationship,
    readDevStandardArchivedTargetEvidence,
} from './v2-standard-archive-replay';
import { supabaseAdmin } from '@/lib/supabase/admin';
import type {
    ProfileAttemptResult,
    ProviderCallContext,
    ProviderRunCheckpoint,
} from '@/lib/services/instagram/providers/types';
import {
    APIFY_COMMENTS_ACTOR_ID,
    APIFY_LIKERS_ACTOR_ID,
    apifyInteractionAdapter,
    type ApifyInteractionAdapter,
    type ApifyPostComment,
    type ApifyPostLiker,
} from '@/lib/services/instagram/providers/apify-interactions';
import {
    getApifyClient,
    isApifyQueuedStartCancellation,
} from '@/lib/services/instagram/providers/apify-relationship';
import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD,
    coregentFollowingMaximumCharge,
    APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID,
    APIFY_FOLLOWER_SUPPLEMENT_COST_PER_RESULT_USD,
    APIFY_FOLLOWER_SUPPLEMENT_RUN_HEADROOM_USD,
    APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
    APIFY_OFFICIAL_RELATIONSHIP_COST_PER_RESULT_USD,
    APIFY_OFFICIAL_RELATIONSHIP_MAX_CHARGE_USD,
    APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID,
    APIFY_PUBLIC_SIGNAL_PAID_FOLLOWING_MAX_CHARGE_USD,
    publicSignalFollowingChargeCap,
    APIFY_RELATIONSHIP_ACTOR_ID,
    buildApifyProfileAttemptResults,
    parseApifyProfileDataset,
    waitForSettledApifyProfileDataset,
} from '@/lib/services/instagram/providers/apify';
import { PAID_RETAINED_PROFILE_RECOVERY_BUILD, REPLACEMENT_PROFILE_ACTOR } from '@/lib/services/instagram/providers/apify-profile-details';
import {
    RelationshipCoverageIncompleteError,
    uniqueRelationshipRows,
    assertRelationshipReplacementMembership,
    relationshipListsAgree,
    validateRelationshipCompleteness,
} from '@/lib/services/instagram/completeness';
import {
    assertConsistentFollowerIdentities,
    FOLLOWER_SUPPLEMENT_MAX_START_GAP_MS,
    mergeFollowerSnapshots,
    mergeRelationshipSnapshots,
} from '@/lib/services/instagram/follower-supplement';
import {
    getFollowers,
    getFollowing,
    getProfilesBatchV2,
    type ProfilesBatchV2AttemptSnapshot,
} from '@/lib/services/instagram/scraper';
import { assertAnalysisV2FreshProvenanceConfiguration } from '@/lib/services/instagram/config';
import type { InstagramFollower, InstagramPost, InstagramProfile } from '@/lib/types/instagram';
import { agreedProviderListCoverageMet, relationshipCoveragePasses } from '@/lib/analysis/relationship-coverage-policy';
import { instagramPostUrl, selectRecentInteractionPosts } from './interaction-posts';
import {
    ANALYSIS_V2_PROFILE_BATCH_LIMIT,
    ANALYSIS_V2_PRIVATE_NAME_BATCH_LIMIT,
    type AnalysisV2DagBatchManifest,
} from './v2-dag-planner';
import { ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY } from './v2-coordinator';
import {
    analysisV2EvidenceStore,
    canonicalizeAnalysisV2TargetEvidenceRows,
    createAnalysisV2RelationshipNotApplicableInputHash,
    type AnalysisV2EvidenceStore,
    type AnalysisV2RelationshipSideCheckpointInput,
    type AnalysisV2RelationshipRowInput,
    type AnalysisV2TargetEvidenceSourceInput,
    type AnalysisV2TargetEvidenceRowInput,
} from './v2-evidence-store';
import {
    analysisV2ProfileFetchCheckpointStore,
    deriveRepairUsernames,
    type AnalysisV2CheckpointProfile,
    type AnalysisV2CheckpointResult,
    type AnalysisV2ProfileAttemptResultInput,
    type AnalysisV2ProfileFetchCheckpointIdentity,
    type AnalysisV2ProfileFetchCheckpointStore,
    type AnalysisV2ProfileFetchResume,
} from './v2-profile-fetch-store';
import { selectAnalysisV2ProgressCandidateMedia } from './progress-candidate-media';
import {
    runAnalysisV2ProfileRepair,
    profileRepairIdentity,
    profileRepairMaximumCharge,
} from './v2-profile-repair';
import {
    AnalysisV2ProviderRunReconciliationNotReadyError,
    analysisV2ProviderRunStore,
    createAnalysisV2ProviderInputHash,
    createAnalysisV2ProviderOperationKey,
    type AnalysisV2ProviderRunStore,
    type StoredAnalysisV2ProviderRun,
} from './v2-provider-run-store';
import { operationalLogger } from '@/lib/observability/server';
import {
    reconcileAnalysisV2ProviderRunUsageNow,
    type AnalysisV2ProviderReconciliationFailure,
} from './v2-provider-lifecycle';
import {
    analysisV2ProviderRunAdoptionStore,
    bindAdoptedProviderRunOrFallback,
    type AnalysisV2ProviderRunAdoptionStore,
} from './v2-provider-run-adoption-store';
import {
    analysisV2CollectionRequestContextStore,
    type AnalysisV2CollectionJobClaim,
    type AnalysisV2CollectionRequestContext,
    type AnalysisV2CollectionRequestContextStore,
} from './v2-request-context';
import {
    canonicalProviderInput,
    checkedMaximumCharge,
    lengthPrefixed,
} from './v2-provider-identity';
import {
    ANALYSIS_V2_TARGET_COMMENT_LIMIT as TARGET_COMMENT_LIMIT,
    ANALYSIS_V2_TARGET_COMMENT_POST_LIMIT as TARGET_COMMENT_POST_LIMIT,
    ANALYSIS_V2_TARGET_LIKER_LIMIT as TARGET_LIKER_LIMIT,
    ANALYSIS_V2_TARGET_LIKER_POST_LIMIT as TARGET_LIKER_POST_LIMIT,
    interactionMaximumCharge,
    profileMaximumCharge,
    relationshipMaximumCharge,
} from './v2-apify-operation-costs';
export {
    interactionMaximumCharge,
    profileMaximumCharge,
    relationshipMaximumCharge,
} from './v2-apify-operation-costs';
import { extractRawTargetInteractions } from './v2-target-interactions';
import type {
    AnalysisV2StageExecutor,
    AnalysisV2StageExecutorRegistry,
} from './v2-worker';
import {
    resolveAnalysisV2ApifyProviderBinding,
    type ProviderPolicyOperationKind,
} from './authorized-test-provider-policy';
import { GENDER_ROUTING_CAPS, GenderRoutingError } from './gender-routing';
import {
    analysisV2GenderRoutingManifestStore,
    type AnalysisV2GenderRoutingManifestStore,
} from './gender-routing-manifest-store';
import {
    routeAndPersistRevenueGenderCandidates,
    usesRevenueGenderRouting,
    type RevenueGenderRoutingInputPreparer,
} from './revenue-routing-runtime';
import type {
    RevenueGenderRoutingAssessor,
    RevenueGenderRoutingAssessorFactory,
} from './revenue-gender-routing-assessor';
import { RevenueCostOperationStore } from './revenue-cost-operation-store';
import {
    analysisRevenueFreshProvenanceStore,
    type FreshProvenanceStore,
} from './fresh-provenance-store';
import {
    withAnalysisProviderAdmissionCheckpoint,
} from './provider-admission-checkpoint';
import type { AnalysisProviderAdmissionStore } from './provider-admission-store';

const PROFILE_ACTOR_ID = 'apify/instagram-profile-scraper';
const analysisV2RevenueCostOperationStore = new RevenueCostOperationStore(supabaseAdmin);

type RelationshipGetter = typeof getFollowers;
type ProfileBatchFetcher = typeof getProfilesBatchV2;
type ProfileRepairRunner = typeof runAnalysisV2ProfileRepair;
export interface AnalysisV2CollectionExecutorDependencies {
    requestContextStore?: AnalysisV2CollectionRequestContextStore;
    evidenceStore?: AnalysisV2EvidenceStore;
    profileCheckpointStore?: AnalysisV2ProfileFetchCheckpointStore;
    providerRunStore?: AnalysisV2ProviderRunStore;
    providerAdmissionStore?: AnalysisProviderAdmissionStore;
    revenueCostOperationStore?: RevenueCostOperationStore;
    freshProvenanceStore?: FreshProvenanceStore;
    providerRunAdoptionStore?: AnalysisV2ProviderRunAdoptionStore;
    getFollowers?: RelationshipGetter;
    getFollowing?: RelationshipGetter;
    loadPaidBasicRetainedRelationships?: typeof loadPaidBasicRetainedRelationships;
    loadPaidStandard0416RetainedFollowers?: typeof loadPaidStandard0416RetainedFollowers;
    loadPaidStandard0416RetainedFollowing?: typeof loadPaidStandard0416RetainedFollowing;
    loadPaidStandard1053FollowerUnion?: typeof loadPaidStandard1053FollowerUnion;
    loadPaidPlus1037FollowerUnion?: typeof loadPaidPlus1037FollowerUnion;
    loadPaidBasic170053FollowingArchives?: typeof loadPaidBasic170053FollowingArchives;
    loadPaidBasicRetainedToleranceRelationships?: typeof loadPaidBasicRetainedToleranceRelationships;
    loadPaidBasic0501CoregentArchive?: typeof loadPaidBasic0501CoregentArchive;
    loadPaidBasic1332CoregentArchive?: typeof loadPaidBasic1332CoregentArchive;
    getProfilesBatchV2?: ProfileBatchFetcher;
    runProfileRepair?: ProfileRepairRunner;
    readPaidTargetSinglePostProfile?: typeof readPaidTargetSinglePostProfile;
    runPaidTargetSinglePost?: typeof runPaidTargetSinglePost;
    loadRetainedAbortedProfile?: typeof loadRetainedAbortedProfile;
    interactionAdapter?: ApifyInteractionAdapter;
    genderRoutingManifestStore?: AnalysisV2GenderRoutingManifestStore;
    revenueGenderRoutingInputPreparer?: RevenueGenderRoutingInputPreparer;
    /** Created only after the strict request/job lineage is proven in the relationships executor. */
    revenueGenderRoutingAssessorFactory?: RevenueGenderRoutingAssessorFactory;
    revenueGenderRoutingAssessor?: RevenueGenderRoutingAssessor;
    /** Settles one terminal provider run's usage now (Apify read + ledger RPC). */
    reconcileProviderRunUsage?: (run: StoredAnalysisV2ProviderRun) => Promise<StoredAnalysisV2ProviderRun | null>;
    /** Waits before a just-finished run can be settled; rejects once the signal aborts. Tests replace it. */
    waitMs?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
    env?: Record<string, string | undefined>;
}

interface ResolvedDependencies {
    requestContextStore: AnalysisV2CollectionRequestContextStore;
    evidenceStore: AnalysisV2EvidenceStore;
    profileCheckpointStore: AnalysisV2ProfileFetchCheckpointStore;
    providerRunStore: AnalysisV2ProviderRunStore;
    providerAdmissionStore?: AnalysisProviderAdmissionStore;
    revenueCostOperationStore: RevenueCostOperationStore;
    /** Deliberately absent for normal/Plus production requests. */
    freshProvenanceStore?: FreshProvenanceStore;
    providerRunAdoptionStore: AnalysisV2ProviderRunAdoptionStore | null;
    getFollowers: RelationshipGetter;
    getFollowing: RelationshipGetter;
    loadPaidBasicRetainedRelationships: typeof loadPaidBasicRetainedRelationships;
    loadPaidStandard0416RetainedFollowers: typeof loadPaidStandard0416RetainedFollowers;
    loadPaidStandard0416RetainedFollowing: typeof loadPaidStandard0416RetainedFollowing;
    loadPaidStandard1053FollowerUnion: typeof loadPaidStandard1053FollowerUnion;
    loadPaidPlus1037FollowerUnion: typeof loadPaidPlus1037FollowerUnion;
    loadPaidBasic170053FollowingArchives: typeof loadPaidBasic170053FollowingArchives;
    loadPaidBasicRetainedToleranceRelationships: typeof loadPaidBasicRetainedToleranceRelationships;
    loadPaidBasic0501CoregentArchive: typeof loadPaidBasic0501CoregentArchive;
    loadPaidBasic1332CoregentArchive: typeof loadPaidBasic1332CoregentArchive;
    getProfilesBatchV2: ProfileBatchFetcher;
    runProfileRepair: ProfileRepairRunner;
    readPaidTargetSinglePostProfile: typeof readPaidTargetSinglePostProfile;
    runPaidTargetSinglePost: typeof runPaidTargetSinglePost;
    loadRetainedAbortedProfile: typeof loadRetainedAbortedProfile;
    interactionAdapter: ApifyInteractionAdapter;
    genderRoutingManifestStore: AnalysisV2GenderRoutingManifestStore;
    revenueGenderRoutingInputPreparer: RevenueGenderRoutingInputPreparer | undefined;
    revenueGenderRoutingAssessorFactory: RevenueGenderRoutingAssessorFactory | null;
    revenueGenderRoutingAssessor: RevenueGenderRoutingAssessor | null;
    reconcileProviderRunUsage: (run: StoredAnalysisV2ProviderRun) => Promise<StoredAnalysisV2ProviderRun | null>;
    waitMs: (milliseconds: number, signal: AbortSignal) => Promise<void>;
    env: Record<string, string | undefined>;
}

/** Records why a worker could not settle a failed run yet; the job retries as not ready. */
function reportDeferredUsageReconciliation(
    run: StoredAnalysisV2ProviderRun,
    failure: AnalysisV2ProviderReconciliationFailure,
): void {
    try {
        operationalLogger.emit({
            event: 'analysis_v2.provider_usage_reconcile_deferred',
            severity: 'warn',
            fields: {
                analysis_request_id: run.requestId,
                job_key: run.jobKey,
                failure_reason: failure.reason,
            },
        });
    } catch {
        // Telemetry must not change the worker's retry behaviour.
    }
}

function deps(input: AnalysisV2CollectionExecutorDependencies): ResolvedDependencies {
    const providerRunStore = input.providerRunStore ?? analysisV2ProviderRunStore;
    const env = input.env ?? process.env;
    return {
        requestContextStore: input.requestContextStore ?? analysisV2CollectionRequestContextStore,
        evidenceStore: input.evidenceStore ?? analysisV2EvidenceStore,
        profileCheckpointStore:
            input.profileCheckpointStore ?? analysisV2ProfileFetchCheckpointStore,
        providerRunStore,
        providerAdmissionStore: input.providerAdmissionStore,
        revenueCostOperationStore:
            input.revenueCostOperationStore ?? analysisV2RevenueCostOperationStore,
        freshProvenanceStore: input.freshProvenanceStore,
        providerRunAdoptionStore: input.providerRunAdoptionStore
            ?? (input.providerRunStore ? null : analysisV2ProviderRunAdoptionStore),
        getFollowers: input.getFollowers ?? getFollowers,
        getFollowing: input.getFollowing ?? getFollowing,
        loadPaidBasicRetainedRelationships: input.loadPaidBasicRetainedRelationships
            ?? loadPaidBasicRetainedRelationships,
        loadPaidStandard0416RetainedFollowers: input.loadPaidStandard0416RetainedFollowers
            ?? loadPaidStandard0416RetainedFollowers,
        loadPaidStandard0416RetainedFollowing: input.loadPaidStandard0416RetainedFollowing
            ?? loadPaidStandard0416RetainedFollowing,
        loadPaidStandard1053FollowerUnion: input.loadPaidStandard1053FollowerUnion ?? loadPaidStandard1053FollowerUnion,
        loadPaidPlus1037FollowerUnion: input.loadPaidPlus1037FollowerUnion ?? loadPaidPlus1037FollowerUnion,
        loadPaidBasic170053FollowingArchives: input.loadPaidBasic170053FollowingArchives ?? loadPaidBasic170053FollowingArchives,
        loadPaidBasicRetainedToleranceRelationships: input.loadPaidBasicRetainedToleranceRelationships
            ?? loadPaidBasicRetainedToleranceRelationships,
        loadPaidBasic0501CoregentArchive: input.loadPaidBasic0501CoregentArchive ?? loadPaidBasic0501CoregentArchive,
        loadPaidBasic1332CoregentArchive: input.loadPaidBasic1332CoregentArchive ?? loadPaidBasic1332CoregentArchive,
        getProfilesBatchV2: input.getProfilesBatchV2 ?? getProfilesBatchV2,
        runProfileRepair: input.runProfileRepair ?? runAnalysisV2ProfileRepair,
        readPaidTargetSinglePostProfile: input.readPaidTargetSinglePostProfile ?? readPaidTargetSinglePostProfile,
        runPaidTargetSinglePost: input.runPaidTargetSinglePost ?? runPaidTargetSinglePost,
        loadRetainedAbortedProfile: input.loadRetainedAbortedProfile ?? loadRetainedAbortedProfile,
        interactionAdapter: input.interactionAdapter ?? apifyInteractionAdapter,
        genderRoutingManifestStore:
            input.genderRoutingManifestStore ?? analysisV2GenderRoutingManifestStore,
        revenueGenderRoutingInputPreparer: input.revenueGenderRoutingInputPreparer,
        revenueGenderRoutingAssessorFactory: input.revenueGenderRoutingAssessorFactory ?? null,
        revenueGenderRoutingAssessor: input.revenueGenderRoutingAssessor ?? null,
        reconcileProviderRunUsage: input.reconcileProviderRunUsage
            ?? (run => reconcileAnalysisV2ProviderRunUsageNow(run, {
                store: providerRunStore,
                env,
                onUsageReconciliationFailure: failure => reportDeferredUsageReconciliation(run, failure),
            })),
        waitMs: input.waitMs ?? abortableWait,
        env,
    };
}

function abortableWait(milliseconds: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, milliseconds);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function awaitSettledBranches<const T extends readonly unknown[]>(
    branches: { readonly [K in keyof T]: (signal: AbortSignal) => Promise<T[K]> }
): Promise<T> {
    const controller = new AbortController();
    const pending = branches.map(branch => Promise.resolve()
        .then(() => branch(controller.signal))
        .catch((error: unknown) => {
            if (!isApifyQueuedStartCancellation(error)) controller.abort();
            throw error;
        }));
    const results = await Promise.allSettled(pending);
    const failure = results.find(result => (
        result.status === 'rejected'
        && !isApifyQueuedStartCancellation(result.reason)
    )) ?? results.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    const values: unknown[] = [];
    for (const result of results) {
        if (result.status === 'fulfilled') values.push(result.value);
    }
    return values as unknown as T;
}

function sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

function collectionClaim(context: {
    claim: { requestId: string; jobKey: string; claimToken: string; inputHash: string };
}): AnalysisV2CollectionJobClaim {
    return {
        requestId: context.claim.requestId,
        jobKey: context.claim.jobKey,
        claimToken: context.claim.claimToken,
        jobInputHash: context.claim.inputHash,
    };
}

function isBetaFreePoolRequest(request: AnalysisV2CollectionRequestContext): boolean {
    return request.providerExecutionPolicy?.mode === 'betatest_free_pool';
}

function isRevenueCostLedgerRequest(
    request: AnalysisV2CollectionRequestContext,
): request is AnalysisV2CollectionRequestContext & {
    accessMode: 'test_entitlement';
    planId: 'basic' | 'standard';
    providerExecutionPolicy: NonNullable<AnalysisV2CollectionRequestContext['providerExecutionPolicy']>;
} {
    return request.accessMode === 'test_entitlement'
        && (request.planId === 'basic' || request.planId === 'standard')
        && request.providerExecutionPolicy?.mode === 'test_operation_split'
        && request.providerExecutionPolicy.policyVersion === 'authorized-free-e2e-v1';
}

function isAuthorizedTestOperationRequest(
    request: AnalysisV2CollectionRequestContext,
): boolean {
    return request.accessMode === 'test_entitlement'
        && request.providerExecutionPolicy?.mode === 'test_operation_split';
}

function isRevenueGenderRoutingRequest(
    request: AnalysisV2CollectionRequestContext,
): request is AnalysisV2CollectionRequestContext & {
    accessMode: 'test_entitlement';
    planId: 'basic' | 'standard';
    providerExecutionPolicy: NonNullable<AnalysisV2CollectionRequestContext['providerExecutionPolicy']>;
} {
    return isRevenueCostLedgerRequest(request)
        && usesRevenueGenderRouting({ accessMode: request.accessMode, planId: request.planId });
}

function assertFreshRevenueCollectionRuntime(
    request: AnalysisV2CollectionRequestContext,
    dependencies: ResolvedDependencies
): void {
    if (!isRevenueCostLedgerRequest(request)) return;
    assertAnalysisV2FreshProvenanceConfiguration(dependencies.env);
}

function revenueGenderRoutingSecret(dependencies: ResolvedDependencies): string {
    const secret = dependencies.env.ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET;
    if (!secret || secret.length < 32) {
        throw new Error('ANALYSIS_V2_GENDER_ROUTING_SECRET_MISSING');
    }
    return secret;
}

function profileIdentity(claim: AnalysisV2CollectionJobClaim): AnalysisV2ProfileFetchCheckpointIdentity {
    return { ...claim };
}

function assertScopeMatchesState(
    request: AnalysisV2CollectionRequestContext,
    state: { planId: string; girlfriendExclusion: { excludedCount: 0 | 1 } }
): void {
    const plan = getAnalysisPlan(request.planId);
    if (
        state.planId !== request.planId
        || state.girlfriendExclusion.excludedCount !== (request.excludedUsername ? 1 : 0)
        || request.detailedMutualLimit !== plan.detailedMutualLimit
        || request.followersDeclaredCount > plan.relationshipCapacity.followers
        || request.followingDeclaredCount > plan.relationshipCapacity.following
    ) {
        throw new Error('ANALYSIS_V2_COLLECTION_SCOPE_DRIFT');
    }
}

function topologyInputHash(kind: 'profiles' | 'private_names', usernames: readonly string[]): string {
    return sha256([
        'analysis-v2-collection-topology-v1',
        kind,
        usernames.length,
        ...usernames.map((username, index) => `${index + 1}|${lengthPrefixed(username)}`),
    ].join('\n'));
}

export function createAnalysisV2CollectionTopology(
    kind: 'profiles' | 'private_names',
    usernames: readonly string[]
): readonly AnalysisV2DagBatchManifest[] {
    const limit = kind === 'profiles'
        ? ANALYSIS_V2_PROFILE_BATCH_LIMIT
        : ANALYSIS_V2_PRIVATE_NAME_BATCH_LIMIT;
    const result: AnalysisV2DagBatchManifest[] = [];
    for (let offset = 0; offset < usernames.length; offset += limit) {
        const batchUsernames = usernames.slice(offset, offset + limit);
        result.push(Object.freeze({
            batch: result.length,
            itemCount: batchUsernames.length,
            inputHash: topologyInputHash(kind, batchUsernames),
        }));
    }
    return Object.freeze(result);
}

async function bindApifyRun(input: {
    dependencies: ResolvedDependencies;
    claim: AnalysisV2CollectionJobClaim;
    request: AnalysisV2CollectionRequestContext;
    operation: ProviderPolicyOperationKind;
    operationKey: string;
    inputHash: string;
    actorId: string;
    maxChargeUsd: number;
    requireCurrentProviderRun?: boolean;
}) {
    const freshRevenueRequest = isRevenueCostLedgerRequest(input.request);
    if (freshRevenueRequest) {
        assertFreshRevenueCollectionRuntime(input.request, input.dependencies);
    }
    const providerBinding = resolveAnalysisV2ApifyProviderBinding({
        accessMode: input.request.accessMode,
        policy: input.request.providerExecutionPolicy,
        operation: input.operation,
        maxChargeUsd: input.maxChargeUsd,
        orderScopedCredentialSlot: input.request.orderScopedCredentialSlot,
        env: input.dependencies.env,
    });
    const identity = {
        requestId: input.claim.requestId,
        jobKey: input.claim.jobKey,
        claimToken: input.claim.claimToken,
        operationKey: input.operationKey,
        inputHash: input.inputHash,
        logicalProvider: 'apify',
        actorId: input.actorId,
        credentialSlot: providerBinding.credentialSlot,
        maxChargeUsd: input.maxChargeUsd,
    } as const;
    const withAdmission = async <T extends {
        stored: StoredAnalysisV2ProviderRun | null;
        checkpoint: ProviderRunCheckpoint;
    }>(binding: T): Promise<T> => ({
        ...binding,
        checkpoint: await withAnalysisProviderAdmissionCheckpoint({
            checkpoint: binding.checkpoint,
            storedStatus: binding.stored?.status === 'starting'
                || binding.stored?.status === 'running'
                ? binding.stored.status
                : null,
            workloadRole: 'paid',
            requestId: input.claim.requestId,
            jobKey: input.claim.jobKey,
            operationKey: input.operationKey,
            claimToken: input.claim.claimToken,
            env: input.dependencies.env,
            store: input.dependencies.providerAdmissionStore,
            leaseSeconds: input.operationKey.startsWith('relationship-') ? 12 : 30,
        }),
    });
    if (freshRevenueRequest || input.requireCurrentProviderRun) {
        // Fresh provenance rejects any adoption before it can select an external
        // Dataset. The only resumable path is the exact durable provider row.
        // Ordinary Earlybird direct-fresh requests use the same immutable
        // current-row binding, but do not opt into the revenue ledger/evidence
        // side effects reserved for strict test-entitlement requests.
        const fallback = freshRevenueRequest
            ? await input.dependencies.providerRunStore.bindAdapterCheckpoint(identity, {
                revenueCostOperationStore: input.dependencies.revenueCostOperationStore,
                freshProvenanceStore: input.dependencies.freshProvenanceStore
                    ?? analysisRevenueFreshProvenanceStore,
                jobInputHash: input.claim.jobInputHash,
            })
            : await input.dependencies.providerRunStore.bindAdapterCheckpoint(identity);
        return { ...(await withAdmission(fallback)), evidenceRun: null };
    }
    const binding = await bindAdoptedProviderRunOrFallback({
        adoptionStore: input.dependencies.providerRunAdoptionStore,
        identity,
        fallback: () => input.dependencies.providerRunStore.bindAdapterCheckpoint(identity),
    });
    if (binding.adopted) {
        return {
            stored: null,
            checkpoint: binding.checkpoint,
            evidenceRun: binding.adopted,
        };
    }
    return { ...(await withAdmission(binding.fallback)), evidenceRun: null };
}

async function requireSucceededRun(
    store: AnalysisV2ProviderRunStore,
    identity: { requestId: string; jobKey: string; operationKey: string }
): Promise<StoredAnalysisV2ProviderRun & { runId: string; status: 'succeeded' }> {
    const run = await store.load(identity);
    if (!run || run.status !== 'succeeded' || run.runId === null) {
        throw new Error('ANALYSIS_V2_COLLECTION_PROVIDER_RUN_NOT_SUCCEEDED');
    }
    return run as StoredAnalysisV2ProviderRun & { runId: string; status: 'succeeded' };
}

// The operator accepted one Basic order's saved primary following list after its target went private:
// 193 of 209 accounts, identical in both paid Actors. The checkpoint RPC pins the request, run and member list.
const PAID_BASIC_1843_FOLLOWING = { declared: 209, collected: 193 } as const;
// Instagram truncates each relationship read differently, so a short paid list gets up to two
// more Coregent reads, each merged with the largest earlier list (order d4c2de66, 2026-12-14).
const RELATIONSHIP_RECOLLECTION_ROUNDS = 2;
// The paid relationship Actors whose agreeing lists may be kept below the policy.
const AGREED_PROVIDER_LIST_ACTORS: ReadonlySet<string> = new Set([
    APIFY_RELATIONSHIP_ACTOR_ID,
    APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
]);
type MergedRelationshipRun = { runId: string; operationKey: string };
// The usage ledger settles a run 30 seconds after its terminal checkpoint.
const RELATIONSHIP_MERGE_SETTLE_DELAY_MS = 31_000;
const RELATIONSHIP_MERGE_SETTLE_RETRY_MS = 10_000;
const RELATIONSHIP_MERGE_SETTLE_ATTEMPTS = 3;

function relationshipRows(rows: readonly InstagramFollower[]): AnalysisV2RelationshipRowInput[] {
    return rows.map(row => ({
        username: row.username,
        isPrivate: row.isPrivate,
        isVerified: row.isVerified,
        fullName: row.fullName ?? null,
        profilePicUrl: row.profilePicUrl ?? null,
    }));
}

function canonicalApifyRelationshipIdentity(input: {
    side: 'followers' | 'following';
    targetUsername: string;
    declaredCount: number;
    planId: string;
}): string {
    return canonicalProviderInput([
        'relationship-v2',
        input.side,
        input.targetUsername,
        String(input.declaredCount),
        input.planId,
        'apify-no-cookie',
    ]);
}

function relationshipIncompleteReplacementIdentity(canonicalInput: string): string {
    return canonicalProviderInput([
        'relationship-incomplete-replacement-v1',
        canonicalInput,
    ]);
}

function isRelationshipIncompleteError(error: unknown): error is Error {
    return error instanceof Error
        && error.message.startsWith('SCRAPING_INCOMPLETE_ERROR:');
}

function adoptionDatasetUnavailable(cause: unknown): Error {
    return new Error('ADOPTION_DATASET_UNAVAILABLE', { cause });
}

class AuthorizedAdoptedRelationshipIncompleteError extends Error {
    constructor(cause: Error, readonly allowStandaloneFollowerSupplement = false) {
        super(cause.message, { cause });
        this.name = 'AuthorizedAdoptedRelationshipIncompleteError';
    }
}

function isReconciledSucceededRun(
    run: StoredAnalysisV2ProviderRun | null
): run is StoredAnalysisV2ProviderRun & { runId: string; status: 'succeeded' } {
    return run?.status === 'succeeded'
        && run.runId !== null
        && run.actualUsageUsd !== null
        && run.usageReconciledAt !== null;
}

export function createAnalysisV2RelationshipsExecutor(
    input: AnalysisV2CollectionExecutorDependencies = {}
): AnalysisV2StageExecutor<'relationships'> {
    const dependencies = deps(input);
    return async (context) => {
        const claim = collectionClaim(context);
        const request = await dependencies.requestContextStore.load(claim);
        assertFreshRevenueCollectionRuntime(request, dependencies);
        assertScopeMatchesState(request, context.state);
        const coveragePolicy = request.relationshipCoveragePolicy;
        const coverageOptions = coveragePolicy ? { relationshipCoveragePolicy: coveragePolicy } : {};
        const retainedToleranceRepair = request.paidBasicRetainedToleranceRepair === true;
        const basic0501Archive = request.paidBasic0501CoregentArchive === 'ready';
        const basic1332Archive = request.paidBasic1332CoregentArchive === 'ready';
        const coregentArchive = basic0501Archive || basic1332Archive;
        const standard0416CoderX = request.paidStandard0416CoderXFollowing === 'ready';
        const standard0416Archive = request.paidStandard0416OfficialArchive === 'ready';
        if (request.paidStandard0416CoderXFollowing === 'blocked'
            || request.paidStandard0416OfficialArchive === 'blocked'
            || request.paidStandard1053CoderXFollowers === 'blocked'
            || request.paidStandard1053FollowerUnion === 'blocked'
            || request.paidPlus1037FollowerUnion === 'blocked'
            || request.paidBasic170053FollowingArchives === 'blocked'
            || request.paidBasic0501CoregentArchive === 'blocked'
            || request.paidBasic1332CoregentArchive === 'blocked') {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
        }
        const standard1053CoderX = request.paidStandard1053CoderXFollowers === 'ready';
        const coregentDual = !standard0416CoderX
            ? request.paidStandardCoregentDual ?? request.paidBasicCoregentDual : undefined;
        const retainedBasic0251Pair = request.paidBasic0251RetainedPair === true;
        const retainedBasic1850Followers = request.paidBasic1850FollowerWaiver === true;
        const retainedRelationship = retainedBasic0251Pair || retainedBasic1850Followers;
        if (retainedBasic1850Followers && (request.paidBasicCoregentExhaustedFollowerPair !== 'ready'
            || request.followersDeclaredCount !== 193 || request.followingDeclaredCount !== 343)) {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
        }
        const nologinRelationshipRepair = request.paidBasicNologinRelationshipRepair === true;
        const parallelRelationshipRepair = request.paidBasicParallelRelationshipRepair === true;
        const followingBeforeFollowers = request.paidBasicCoregentDual === 'ready'
            && (nologinRelationshipRepair && !parallelRelationshipRepair || request.paidBasic1746OfficialFollowers || request.paidBasic0251CoregentFollowers
                || request.followersDeclaredCount === 292 && request.followingDeclaredCount === 285);
        if (!retainedToleranceRepair && !coregentArchive && (coregentDual === 'waiting_target'
            || request.paidBasicRetainedRelationships === 'waiting_target'
            || request.paidBasic1920FollowingRecovery === 'waiting_target')) {
            throw new AnalysisV2ProviderRunReconciliationNotReadyError();
        }
        if (!retainedToleranceRepair && !coregentArchive && (coregentDual === 'blocked'
            || request.paidBasicRetainedRelationships === 'blocked'
            || request.paidBasic1920FollowingRecovery === 'blocked')) {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
        }
        if (request.paidStandardSungTargetRecovery === 'waiting_target') {
            throw new AnalysisV2ProviderRunReconciliationNotReadyError();
        }
        if (request.paidStandardSungTargetRecovery === 'blocked') {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
        }
        const sungOfficialPair = request.paidStandardSungTargetRecovery === 'relationships';
        if (sungOfficialPair && (request.accessMode !== 'production' || request.planId !== 'standard'
            || request.providerExecutionPolicy !== null || request.orderScopedCredentialSlot !== 'secondary'
            || coveragePolicy !== 'allow_missing_10_v1'
            || request.followersDeclaredCount !== 523 || request.followingDeclaredCount !== 328
            || coregentDual || standard0416Archive || standard0416CoderX || standard1053CoderX
            || request.paidStandard1053FollowerUnion || request.paidStandardCoregentFollowers)) {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
        }
        const verifiedSides: AnalysisV2RelationshipSideCheckpointInput[] = [];

        const collect = async (
            side: 'followers' | 'following',
            startCancellationSignal: AbortSignal
        ) => {
            const declaredCount = side === 'followers'
                ? request.followersDeclaredCount
                : request.followingDeclaredCount;
            if (currentDevStandardArchive()?.mode === 'replay') {
                if (request.accessMode !== 'test_entitlement' || request.planId !== 'standard') {
                    throw new DevStandardArchiveError();
                }
                const canonical = canonicalApifyRelationshipIdentity({
                    side, targetUsername: request.targetUsername, declaredCount, planId: request.planId,
                });
                const allowedInputHashes = new Set(declaredCount === 0
                    ? [createAnalysisV2RelationshipNotApplicableInputHash(side)]
                    : [
                        createAnalysisV2ProviderInputHash(canonical),
                        createAnalysisV2ProviderInputHash(relationshipIncompleteReplacementIdentity(canonical)),
                    ]);
                const archived = await readDevStandardArchivedRelationship({
                    target: request.targetUsername, side, declaredCount, allowedInputHashes,
                });
                return dependencies.evidenceStore.checkpointRelationshipSide({
                    ...claim, side, declaredCount, ...archived,
                });
            }
            if (declaredCount === 0) {
                return dependencies.evidenceStore.checkpointRelationshipSide({
                    ...claim,
                    side,
                    declaredCount,
                    ...coverageOptions,
                    source: {
                        status: 'not_applicable',
                        inputHash: createAnalysisV2RelationshipNotApplicableInputHash(side),
                    },
                    rows: [],
                });
            }
            const apifyCanonicalInput = canonicalApifyRelationshipIdentity({
                side,
                targetUsername: request.targetUsername,
                declaredCount,
                planId: request.planId,
            });
            const operation = side === 'followers'
                ? 'relationship-followers'
                : 'relationship-following';
            const getter = side === 'followers'
                ? dependencies.getFollowers
                : dependencies.getFollowing;
            const ordinaryProduction = request.accessMode === 'production'
                && request.providerExecutionPolicy === null
                && !request.paidCouponProfileReplay
                && !request.paidCouponScoreRecovery
                && !request.paidVertexIncidentRecovery;
            const canSupplementFollowers = side === 'followers' && ordinaryProduction;
            const followingCoregentEnabled = side === 'following'
                && dependencies.env.ANALYSIS_V2_PAID_FOLLOWING_COREGENT_ENABLED === 'true';
            const followerSupplementEnabled = canSupplementFollowers
                && dependencies.env.ANALYSIS_V2_PAID_FOLLOWER_SUPPLEMENT_ENABLED === 'true';
            // Paid relationship order: the primary Actor, then the official Apify
            // Actor, then Coregent. Followers use the supplement switch for that
            // last step; a nologin supplement survives only on an existing receipt.
            const coregentFallbackEnabled = side === 'following'
                ? followingCoregentEnabled : followerSupplementEnabled;
            const paidFollowerPair = side === 'followers' && request.paidBasicFollowerPair === true;
            const acceptedFollowingShortfall = side === 'following' && request.paidBasic1843FollowingShortfall === true;
            const correction1719 = request.paidBasic1719RelationshipCorrection === true;
            const correctedFollowerShortfall = correction1719 && side === 'followers';
            let primaryFollowerRows: readonly InstagramFollower[] | undefined;
            let agreedProviderList = false;
            const earlierLists: (readonly InstagramFollower[])[] = [];
            // The same lists with the run that produced each, for a merge of two reads.
            const earlierListSources: { rows: readonly InstagramFollower[]; operationKey: string }[] = [];
            const executeApify = async (
                providerInput: string,
                actorId = APIFY_RELATIONSHIP_ACTOR_ID,
                maxChargeUsd = relationshipMaximumCharge(declaredCount, dependencies.env),
                capturePrimaryFollowers = followerSupplementEnabled && actorId === APIFY_RELATIONSHIP_ACTOR_ID,
                requireCurrentProviderRun = false
            ) => {
                const supplement = actorId === APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID;
                const useCoderX = actorId === CODERX_RELATIONSHIP_ACTOR_ID;
                const operationKey = createAnalysisV2ProviderOperationKey(
                    operation,
                    providerInput
                );
                const inputHash = createAnalysisV2ProviderInputHash(providerInput);
                const retainedRun = retainedRelationship ? await dependencies.providerRunStore.load({
                    requestId: claim.requestId, jobKey: claim.jobKey, operationKey,
                }) : null;
                const retainedActorId = retainedBasic1850Followers
                    ? APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID : APIFY_COREGENT_FOLLOWING_ACTOR_ID;
                const retainedUsageUsd = retainedBasic1850Followers ? 0.2674 : side === 'followers' ? 0.376 : 0.356;
                const matchesRetainedRun = (run: StoredAnalysisV2ProviderRun | null) =>
                    isReconciledSucceededRun(run) && run.actorId === retainedActorId && run.actorId === actorId
                    && run.logicalProvider === 'apify' && run.credentialSlot === 'secondary'
                    && run.operationKey === operationKey && run.inputHash === inputHash
                    && run.maxChargeUsd === maxChargeUsd
                    && run.runStartedAt !== null && run.terminalizedAt !== null
                    && run.actualUsageUsd === retainedUsageUsd;
                if (retainedRelationship && !matchesRetainedRun(retainedRun)) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                const binding = await bindApifyRun({
                    dependencies,
                    claim,
                    request,
                    operation,
                    operationKey,
                    inputHash,
                    actorId,
                    maxChargeUsd,
                    ...(requireCurrentProviderRun || supplement || actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID
                        ? { requireCurrentProviderRun: true }
                        : {}),
                });
                if (retainedRelationship && (!retainedRun?.runId
                    || binding.checkpoint.resumeRunId !== retainedRun.runId || binding.checkpoint.startReserved)) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                // The accepted list is only the adopted primary Dataset; a live run is never started.
                if (acceptedFollowingShortfall && (!binding.evidenceRun || actorId !== APIFY_RELATIONSHIP_ACTOR_ID)) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                const checkpoint: ProviderRunCheckpoint = retainedRelationship ? {
                    resumeRunId: binding.checkpoint.resumeRunId, logicalProvider: 'apify', actorId,
                    credentialSlot: 'secondary', maxChargeUsd,
                    onBeforeRunStart: () => { throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'); },
                } : binding.checkpoint;
                let rows: InstagramFollower[];
                const captureEarlierList = (partial: readonly InstagramFollower[]) => {
                    if (capturePrimaryFollowers) primaryFollowerRows = partial;
                    if (ordinaryProduction && partial.length > 0) {
                        earlierLists.push(partial);
                        earlierListSources.push({ rows: partial, operationKey });
                    }
                };
                try {
                    rows = await getter(request.targetUsername, declaredCount, {
                        provider: useCoderX ? 'coderx' : 'apify',
                        fallback: false,
                        ...(supplement || acceptedFollowingShortfall || correctedFollowerShortfall
                            || retainedRelationship && side === 'followers'
                            ? {} : { expectedResultCount: declaredCount, ...coverageOptions }),
                        ...(side === 'followers' && (capturePrimaryFollowers || ordinaryProduction)
                            ? { onIncompleteFollowerRows: captureEarlierList } : {}),
                        ...(side === 'following' && ordinaryProduction
                            ? { onIncompleteFollowingRows: captureEarlierList } : {}),
                        requestId: claim.requestId,
                        providerRun: {
                            ...checkpoint, startCancellationSignal,
                            ...((parallelRelationshipRepair || sungOfficialPair || standard0416CoderX || standard1053CoderX) ? { serverStartErrorsAreAmbiguous: true as const } : {}),
                            ...(useCoderX ? { requireVerifiedActorInput: true as const } : {}),
                        },
                    });
                } catch (error) {
                    if (binding.evidenceRun) {
                        if (
                            binding.evidenceRun.allowRelationshipIncompleteReplacement
                            && isRelationshipIncompleteError(error)
                        ) {
                            throw new AuthorizedAdoptedRelationshipIncompleteError(
                                error, binding.evidenceRun.allowStandaloneFollowerSupplement
                            );
                        }
                        throw adoptionDatasetUnavailable(error);
                    }
                    throw error;
                }
                const run = binding.evidenceRun ?? await requireSucceededRun(
                    dependencies.providerRunStore,
                    {
                        requestId: claim.requestId,
                        jobKey: claim.jobKey,
                        operationKey,
                    }
                );
                if (retainedRelationship && (!('status' in run) || !matchesRetainedRun(run)
                    || run.runId !== retainedRun?.runId)) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                return {
                    provider: 'apify' as const, inputHash, operationKey, rows, run, primaryProviderRun: undefined,
                    mergedProviderRun: undefined as MergedRelationshipRun | undefined,
                };
            };
            const verifyReplacement = <T extends { rows: readonly InstagramFollower[] }>(
                replacement: T,
                sameActor = false,
            ): T => {
                if (ordinaryProduction && (!sameActor || earlierLists.length > 0)) {
                    assertRelationshipReplacementMembership(replacement.rows, earlierLists);
                }
                return replacement;
            };
            const executeCoregentFollowing = () => executeApify(
                canonicalProviderInput(['relationship-coregent-following-v1', apifyCanonicalInput]),
                APIFY_COREGENT_FOLLOWING_ACTOR_ID,
                checkedMaximumCharge(
                    coregentFollowingMaximumCharge(declaredCount),
                    APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD,
                    'Coregent following fallback'
                )
            );
            const executeCoregentFollowers = async () => {
                const coregent = await executeApify(
                    canonicalProviderInput(['relationship-coregent-followers-v1', apifyCanonicalInput]),
                    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
                    Number(coregentFollowingMaximumCharge(declaredCount).toFixed(5)), false, true
                );
                if (!('status' in coregent.run) || !isReconciledSucceededRun(coregent.run)) {
                    throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                }
                return { ...coregent, rows: validateRelationshipCompleteness(coregent.rows, declaredCount, coveragePolicy) };
            };
            // A merged list is kept only once both charges are settled. A run that just finished
            // settles 30 seconds after its terminal checkpoint, so wait for that here rather than
            // spend a job attempt on it.
            const settleMergedRun = async (run: StoredAnalysisV2ProviderRun) => {
                let current = run;
                for (let attempt = 0; attempt < RELATIONSHIP_MERGE_SETTLE_ATTEMPTS; attempt += 1) {
                    if (isReconciledSucceededRun(current)) return current;
                    const terminalAt = Date.parse(current.terminalizedAt ?? '');
                    const wait = attempt > 0 ? RELATIONSHIP_MERGE_SETTLE_RETRY_MS
                        : Number.isFinite(terminalAt) ? terminalAt + RELATIONSHIP_MERGE_SETTLE_DELAY_MS - Date.now() : 0;
                    if (wait > 0) {
                        await dependencies.waitMs(Math.min(wait, RELATIONSHIP_MERGE_SETTLE_DELAY_MS), startCancellationSignal);
                    }
                    current = await dependencies.reconcileProviderRunUsage(current) ?? current;
                }
                if (isReconciledSucceededRun(current)) return current;
                throw new AnalysisV2ProviderRunReconciliationNotReadyError();
            };
            const loadMergeableRun = async (operationKey: string) => {
                const run = await dependencies.providerRunStore.load({
                    requestId: claim.requestId, jobKey: claim.jobKey, operationKey,
                });
                return run?.status === 'succeeded' && run.runId !== null && run.logicalProvider === 'apify'
                    && run.credentialSlot === 'secondary' ? run : null;
            };
            // Merges a Coregent read with an earlier list of another run, largest first. Only lists
            // with an account ID on every row can be merged (the official Actor gives none).
            // Returns null when no earlier list can be attributed to the same list with it, or
            // every union is still short.
            const mergeWithEarlierList = async (candidate: {
                rows: readonly InstagramFollower[];
                operationKey: string;
                inputHash: string;
            }) => {
                const candidateRun = await loadMergeableRun(candidate.operationKey);
                if (!candidateRun || candidateRun.actorId !== APIFY_COREGENT_FOLLOWING_ACTOR_ID) return null;
                const bases = earlierListSources
                    .filter(source => source.operationKey !== candidate.operationKey
                        && source.rows.every(row => row.providerUserId))
                    .sort((left, right) => right.rows.length - left.rows.length);
                for (const base of bases) {
                    let rows: InstagramFollower[];
                    try {
                        rows = mergeRelationshipSnapshots(base.rows, candidate.rows, declaredCount, coveragePolicy);
                    } catch (error) {
                        if (isRelationshipIncompleteError(error)) continue;
                        throw error;
                    }
                    const baseRun = await loadMergeableRun(base.operationKey);
                    if (!baseRun?.runId || baseRun.runId === candidateRun.runId) continue;
                    const settledBase = await settleMergedRun(baseRun);
                    const settledCandidate = await settleMergedRun(candidateRun);
                    return {
                        provider: 'apify' as const,
                        inputHash: candidate.inputHash,
                        operationKey: candidate.operationKey,
                        rows,
                        run: settledCandidate,
                        primaryProviderRun: undefined,
                        mergedProviderRun: {
                            runId: settledBase.runId, operationKey: base.operationKey,
                        } as MergedRelationshipRun | undefined,
                    };
                }
                return null;
            };
            // After the last Actor of the paid chain is still short, read the list again with
            // Coregent and merge each read with the largest earlier list (Standard and Plus).
            const recollectRelationship = async (shortfall: RelationshipCoverageIncompleteError) => {
                // Basic is not read again (owner, 2026-12-15): two more Coregent reads alone can take a
                // Basic order past its $2.6 Apify budget. Its short list goes to manual review.
                if (request.planId === 'basic') throw shortfall;
                const chargeCap = Number(coregentFollowingMaximumCharge(declaredCount).toFixed(5));
                if (chargeCap > APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD) throw shortfall;
                for (let round = 1; round <= RELATIONSHIP_RECOLLECTION_ROUNDS; round += 1) {
                    const providerInput = canonicalProviderInput([
                        'relationship-recollect-v1', String(round), apifyCanonicalInput,
                    ]);
                    const operationKey = createAnalysisV2ProviderOperationKey(operation, providerInput);
                    let rows: readonly InstagramFollower[];
                    try {
                        rows = (await executeApify(
                            providerInput, APIFY_COREGENT_FOLLOWING_ACTOR_ID, chargeCap, false, true
                        )).rows;
                        earlierListSources.push({ rows, operationKey });
                    } catch (error) {
                        if (!(error instanceof RelationshipCoverageIncompleteError)) throw error;
                        const captured = earlierListSources.find(source => source.operationKey === operationKey);
                        if (!captured) continue;
                        rows = captured.rows;
                    }
                    const merged = await mergeWithEarlierList({
                        rows, operationKey, inputHash: createAnalysisV2ProviderInputHash(providerInput),
                    });
                    if (merged) return merged;
                    const agreed = await acceptAgreedProviderList();
                    if (agreed) return agreed;
                }
                throw shortfall;
            };
            // Two different paid Actors (primary, official, Coregent) read the same accounts, and the
            // list holds at least 95% of the declared count: Instagram lists fewer accounts than its
            // counter for this target (order 43d0d51a, 2026-12-15). The list is kept as read instead
            // of being read again. It is named after the earlier read of the pair, which is the first
            // read of its Actor for this side, as the database also checks. Returns null when no two
            // reads of different Actors agree, or the agreed list is below 95% or meets the policy.
            const acceptAgreedProviderList = async () => {
                if (!ordinaryProduction || !coveragePolicy) return null;
                const seen = new Set<string>();
                const sources = earlierListSources.filter(source => {
                    if (seen.has(source.operationKey)) return false;
                    seen.add(source.operationKey);
                    return true;
                });
                const runs = await Promise.all(sources.map(source => loadMergeableRun(source.operationKey)));
                const reads = sources.flatMap((source, index) => {
                    const run = runs[index];
                    return run && AGREED_PROVIDER_LIST_ACTORS.has(run.actorId) ? [{ ...source, run }] : [];
                });
                for (const [index, named] of reads.entries()) {
                    if (reads.slice(0, index).some(read => read.run.actorId === named.run.actorId)) continue;
                    for (const witness of reads.slice(index + 1)) {
                        if (witness.run.actorId === named.run.actorId
                            || !relationshipListsAgree([named.rows, witness.rows])) continue;
                        const rows = uniqueRelationshipRows([...named.rows]);
                        if (relationshipCoveragePasses(rows.length, declaredCount, coveragePolicy)
                            || !agreedProviderListCoverageMet(rows.length, declaredCount)) continue;
                        const settled = await settleMergedRun(named.run);
                        await settleMergedRun(witness.run);
                        agreedProviderList = true;
                        return {
                            provider: 'apify' as const,
                            inputHash: settled.inputHash,
                            operationKey: named.operationKey,
                            rows,
                            run: settled,
                            primaryProviderRun: undefined,
                            mergedProviderRun: undefined as MergedRelationshipRun | undefined,
                        };
                    }
                }
                return null;
            };
            const readFollowerSupplement = async (
                replacementInput: string,
                original: StoredAnalysisV2ProviderRun,
                maxChargeUsd: number
            ) => {
                if (!original.runId || !original.runStartedAt || !primaryFollowerRows?.length) {
                    throw new Error('SCRAPING_INCOMPLETE_ERROR: primary follower snapshot is unavailable.');
                }
                const replacement = await executeApify(
                    replacementInput,
                    APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID,
                    maxChargeUsd
                );
                if (!('runStartedAt' in replacement.run)) {
                    throw new Error('SCRAPING_INCOMPLETE_ERROR: follower supplement has no current receipt.');
                }
                const gap = Date.parse(replacement.run.runStartedAt ?? '') - Date.parse(original.runStartedAt);
                if (!Number.isFinite(gap) || gap < 0 || gap > FOLLOWER_SUPPLEMENT_MAX_START_GAP_MS) {
                    throw new Error('SCRAPING_INCOMPLETE_ERROR: follower snapshots are too far apart.');
                }
                return {
                    ...replacement,
                    rows: mergeFollowerSnapshots(primaryFollowerRows, replacement.rows, declaredCount, coveragePolicy),
                    primaryProviderRun: { runId: original.runId, operationKey: original.operationKey },
                };
            };
            const executeApifyWithReplacement = async () => {
                if (side === 'followers' && (request.paidBasicCoregentExhaustedFollowerPair
                    || request.paidStandardCoregentFollowers || request.paidPlusCoregentFollowers)) {
                    if (request.paidBasicCoregentExhaustedFollowerPair === 'blocked') {
                        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
                    }
                    const retainedRuns = request.paidBasicCoregentExhaustedFollowerPair
                        // SQL pins the already-measured short supplement receipt for this order.
                        ? [
                            [canonicalProviderInput(['relationship-official-followers-recovery-v1', apifyCanonicalInput]), APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID],
                            [canonicalProviderInput(['relationship-paid-follower-pair-primary-v1', apifyCanonicalInput]), APIFY_RELATIONSHIP_ACTOR_ID],
                        ] as const
                        : [
                            [apifyCanonicalInput, APIFY_RELATIONSHIP_ACTOR_ID],
                            [relationshipIncompleteReplacementIdentity(apifyCanonicalInput), APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID],
                        ] as const;
                    for (const [providerInput, actorId] of retainedRuns) {
                        const prior = await dependencies.providerRunStore.load({
                            requestId: claim.requestId, jobKey: claim.jobKey,
                            operationKey: createAnalysisV2ProviderOperationKey(operation, providerInput),
                        });
                        if (!isReconciledSucceededRun(prior) || prior.actorId !== actorId || prior.credentialSlot !== 'secondary') {
                            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
                        }
                        try {
                            const saved = await executeApify(providerInput, actorId, prior.maxChargeUsd, false, true);
                            return { ...saved, rows: validateRelationshipCompleteness(saved.rows, declaredCount, coveragePolicy) };
                        } catch (error) {
                            if (!(error instanceof RelationshipCoverageIncompleteError)) throw adoptionDatasetUnavailable(error);
                        }
                    }
                    return executeCoregentFollowers();
                }
                const initialInput = paidFollowerPair
                    ? canonicalProviderInput(['relationship-paid-follower-pair-primary-v1', apifyCanonicalInput])
                    : apifyCanonicalInput;
                const initialOperationKey = createAnalysisV2ProviderOperationKey(
                    operation,
                    initialInput
                );
                try {
                    return paidFollowerPair
                        ? await executeApify(initialInput, APIFY_RELATIONSHIP_ACTOR_ID,
                            checkedMaximumCharge(declaredCount * 0.00085, 0.26, 'paid follower recovery'), true, true)
                        : await executeApify(initialInput);
                } catch (error) {
                    if (!isRelationshipIncompleteError(error)) throw error;
                    // Some Actors report SUCCEEDED while publishing a partial Dataset. Prove the
                    // first charge is terminal and reconciled before opening one fixed replacement
                    // identity; worker retries then reuse these two rows instead of buying a third.
                    const initialRun = await dependencies.providerRunStore.load({
                        requestId: claim.requestId,
                        jobKey: claim.jobKey,
                        operationKey: initialOperationKey,
                    });
                    if (
                        !isReconciledSucceededRun(initialRun)
                        && !(error instanceof AuthorizedAdoptedRelationshipIncompleteError)
                    ) {
                        if (initialRun?.status === 'succeeded' && initialRun.runId !== null) {
                            throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                        }
                        throw error;
                    }
                    if (paidFollowerPair) {
                        if (!(error instanceof RelationshipCoverageIncompleteError)
                            || !isReconciledSucceededRun(initialRun)
                            || !primaryFollowerRows?.length
                            || !initialRun.runStartedAt) throw error;
                        assertConsistentFollowerIdentities(primaryFollowerRows);
                        const replacementInput = canonicalProviderInput([
                            'relationship-paid-follower-pair-supplement-v1', apifyCanonicalInput,
                        ]);
                        const existingSupplement = await dependencies.providerRunStore.load({
                            requestId: claim.requestId,
                            jobKey: claim.jobKey,
                            operationKey: createAnalysisV2ProviderOperationKey(operation, replacementInput),
                        });
                        if (!existingSupplement
                            && Date.now() - Date.parse(initialRun.runStartedAt) > FOLLOWER_SUPPLEMENT_MAX_START_GAP_MS) {
                            throw error;
                        }
                        return readFollowerSupplement(replacementInput, initialRun, checkedMaximumCharge(
                            declaredCount * APIFY_FOLLOWER_SUPPLEMENT_COST_PER_RESULT_USD
                                + APIFY_FOLLOWER_SUPPLEMENT_RUN_HEADROOM_USD,
                            0.40,
                            'paid follower recovery supplement'
                        ));
                    }
                    const replacementInput = relationshipIncompleteReplacementIdentity(initialInput);
                    if (
                        side === 'followers'
                        && request.paidVertexIncidentRecovery
                        && error instanceof AuthorizedAdoptedRelationshipIncompleteError
                    ) {
                        if (!(error.cause instanceof RelationshipCoverageIncompleteError)) throw error;
                        const officialCharge = checkedMaximumCharge(
                            declaredCount * APIFY_OFFICIAL_RELATIONSHIP_COST_PER_RESULT_USD,
                            APIFY_OFFICIAL_RELATIONSHIP_MAX_CHARGE_USD,
                            'official Apify relationship fallback'
                        );
                        if (error.allowStandaloneFollowerSupplement) {
                            try {
                                return await executeApify(
                                    replacementInput, APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, officialCharge
                                );
                            } catch (officialError) {
                                if (!(officialError instanceof AuthorizedAdoptedRelationshipIncompleteError)
                                    || !officialError.allowStandaloneFollowerSupplement
                                    || !(officialError.cause instanceof RelationshipCoverageIncompleteError)) {
                                    throw officialError;
                                }
                            }
                            if (request.paidBasicCoregentRetainedFollowers) {
                                if (request.paidBasicCoregentRetainedFollowers !== 'ready') {
                                    throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                                }
                                return executeCoregentFollowers();
                            }
                            // The retained lists are historical. The new list must clear coverage by itself.
                            const maximumCharge = checkedMaximumCharge(Number((
                                declaredCount * APIFY_FOLLOWER_SUPPLEMENT_COST_PER_RESULT_USD
                                + APIFY_FOLLOWER_SUPPLEMENT_RUN_HEADROOM_USD
                            ).toFixed(4)), 1.6, 'paid follower standalone recovery');
                            const supplementInput = canonicalProviderInput([
                                'relationship-paid-follower-standalone-v1', apifyCanonicalInput,
                            ]);
                            if (request.paidBasicCoregentFollowers) {
                                const prior = await dependencies.providerRunStore.load({
                                    requestId: claim.requestId,
                                    jobKey: claim.jobKey,
                                    operationKey: createAnalysisV2ProviderOperationKey(operation, supplementInput),
                                });
                                if (!isReconciledSucceededRun(prior)
                                    || prior.actorId !== APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID
                                    || prior.credentialSlot !== 'secondary' || prior.maxChargeUsd !== maximumCharge) {
                                    throw new Error('ADOPTION_DATASET_UNAVAILABLE');
                                }
                            }
                            const supplement = await executeApify(
                                supplementInput, APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID, maximumCharge, false, true
                            );
                            try {
                                return {
                                    ...supplement,
                                    rows: validateRelationshipCompleteness(supplement.rows, declaredCount, coveragePolicy),
                                };
                            } catch (error) {
                                if (!request.paidBasicCoregentFollowers
                                    || !(error instanceof RelationshipCoverageIncompleteError)) throw error;
                                return executeCoregentFollowers();
                            }
                        }
                        return executeApify(
                            canonicalProviderInput(['relationship-official-followers-recovery-v1', apifyCanonicalInput]),
                            APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
                            officialCharge,
                            false,
                            true
                        );
                    }
                    if (
                        request.accessMode !== 'production'
                        || request.providerExecutionPolicy !== null
                    ) {
                        return executeApify(replacementInput);
                    }
                    const existingReplacement = await dependencies.providerRunStore.load({
                        requestId: claim.requestId,
                        jobKey: claim.jobKey,
                        operationKey: createAnalysisV2ProviderOperationKey(operation, replacementInput),
                    });
                    // Keep the original replacement key. An existing charge remains bound
                    // to its Actor on redelivery, including runs created before the switch.
                    if (existingReplacement?.actorId === APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID) {
                        if (!canSupplementFollowers || !isReconciledSucceededRun(initialRun)) throw error;
                        if (!primaryFollowerRows) {
                            try {
                                await executeApify(apifyCanonicalInput, initialRun.actorId, initialRun.maxChargeUsd, true);
                            } catch (replayError) {
                                if (!(replayError instanceof RelationshipCoverageIncompleteError)) throw replayError;
                            }
                        }
                        return readFollowerSupplement(replacementInput, initialRun, existingReplacement.maxChargeUsd);
                    }
                    if (!existingReplacement && side === 'followers' && (
                        !(error instanceof RelationshipCoverageIncompleteError)
                        || request.paidCouponProfileReplay || request.paidCouponScoreRecovery
                    )) {
                        return verifyReplacement(await executeApify(replacementInput), true);
                    }
                    const replacementActor = existingReplacement?.actorId ?? APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID;
                    try {
                        return verifyReplacement(await executeApify(
                            replacementInput,
                            replacementActor,
                            existingReplacement?.maxChargeUsd ?? checkedMaximumCharge(
                                declaredCount * APIFY_OFFICIAL_RELATIONSHIP_COST_PER_RESULT_USD,
                                APIFY_OFFICIAL_RELATIONSHIP_MAX_CHARGE_USD,
                                'official Apify relationship fallback'
                            )
                        ), replacementActor === APIFY_RELATIONSHIP_ACTOR_ID);
                    } catch (replacementError) {
                        if (followingCoregentEnabled && request.paidVertexIncidentRecovery
                            && request.orderScopedCredentialSlot === 'secondary'
                            && replacementActor === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID
                            && error instanceof AuthorizedAdoptedRelationshipIncompleteError
                            && error.cause instanceof RelationshipCoverageIncompleteError
                            && replacementError instanceof AuthorizedAdoptedRelationshipIncompleteError
                            && replacementError.cause instanceof RelationshipCoverageIncompleteError) {
                            return executeCoregentFollowing();
                        }
                        // Every paid order is pinned to the secondary slot, which is also the slot an
                        // ordinary relationship call uses. Only a different pinned slot stays fenced.
                        if (!ordinaryProduction || !coregentFallbackEnabled
                            || (request.orderScopedCredentialSlot ?? 'secondary') !== 'secondary'
                            || replacementActor !== APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID
                            || !(error instanceof RelationshipCoverageIncompleteError)
                            || !(replacementError instanceof RelationshipCoverageIncompleteError)
                            || !isReconciledSucceededRun(initialRun)
                            || initialRun.actorId !== APIFY_RELATIONSHIP_ACTOR_ID) {
                            throw replacementError;
                        }
                        const officialRun = await dependencies.providerRunStore.load({
                            requestId: claim.requestId,
                            jobKey: claim.jobKey,
                            operationKey: createAnalysisV2ProviderOperationKey(operation, replacementInput),
                        });
                        if (!isReconciledSucceededRun(officialRun)) {
                            if (officialRun?.status === 'succeeded' && officialRun.runId !== null) {
                                throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                            }
                            throw replacementError;
                        }
                        if (officialRun.actorId !== APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID) throw replacementError;
                        // The primary and official lists already agree: Coregent is not read.
                        const agreedPair = await acceptAgreedProviderList();
                        if (agreedPair) return agreedPair;
                        // The database admits an ordinary Coregent follower call up to this cap.
                        if (side === 'followers'
                            && coregentFollowingMaximumCharge(declaredCount) > APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD) {
                            throw replacementError;
                        }
                        let coregent: Awaited<ReturnType<typeof executeCoregentFollowing>>;
                        try {
                            coregent = side === 'following'
                                ? await executeCoregentFollowing() : await executeCoregentFollowers();
                        } catch (coregentError) {
                            if (!(coregentError instanceof RelationshipCoverageIncompleteError)) throw coregentError;
                            return (await acceptAgreedProviderList()) ?? recollectRelationship(coregentError);
                        }
                        try {
                            return verifyReplacement(coregent);
                        } catch (mismatch) {
                            // A later read that is much larger than the earlier lists fails the
                            // 90% overlap of the larger list; its union with them may still hold.
                            if (!(mismatch instanceof Error) || !mismatch.message.startsWith(
                                'SCRAPING_RELATIONSHIP_REPLACEMENT_MISMATCH: overlap covers fewer than 90%'
                            )) throw mismatch;
                            const merged = await mergeWithEarlierList(coregent);
                            if (!merged) throw mismatch;
                            return merged;
                        }
                    }
                }
            };
            let completed: Awaited<ReturnType<typeof executeApifyWithReplacement>>;
            if (sungOfficialPair) {
                const input = canonicalProviderInput([
                    'relationship-paid-standard-2040-official-v1', apifyCanonicalInput,
                ]);
                const cap = side === 'followers' ? 1.046 : 0.656;
                const official = await executeApify(input, APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, cap, false, true);
                if (!('status' in official.run) || !isReconciledSucceededRun(official.run)) {
                    throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                }
                if ((official.run.actualUsageUsd ?? Infinity) > cap) {
                    throw new Error('SCRAPING_BUDGET_ERROR: official relationship charge exceeded the authorized cap.');
                }
                completed = { ...official,
                    rows: validateRelationshipCompleteness(official.rows, declaredCount, coveragePolicy) };
            } else if (correction1719) {
                const saved = await executeApify(apifyCanonicalInput, APIFY_RELATIONSHIP_ACTOR_ID,
                    relationshipMaximumCharge(declaredCount, dependencies.env), false, true);
                const rows = uniqueRelationshipRows(saved.rows);
                const expectedMembers = side === 'followers'
                    ? '2d3112e89f9347f28775a714e06d23400339726a2beea44521b21b722f4fc1b2'
                    : '181dfcc7b54d83b6e4d7f8b4d808de6a224aaafe2892faae247579e99c43bbde';
                if (!isReconciledSucceededRun('status' in saved.run ? saved.run : null)
                    || rows.length !== (side === 'followers' ? 112 : 145)
                    || sha256(rows.map(row => row.username.trim().toLowerCase()).sort().join('\n')) !== expectedMembers) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                completed = { ...saved, rows };
            } else if (retainedBasic1850Followers) {
                if (side !== 'followers') {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                const saved = await executeApify(
                    canonicalProviderInput(['relationship-official-followers-recovery-v1', apifyCanonicalInput]),
                    APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, 0.386, false, true,
                );
                const rows = uniqueRelationshipRows(saved.rows);
                if (rows.length !== 191) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                completed = { ...saved, rows };
            } else if (acceptedFollowingShortfall) {
                const saved = await executeApify(apifyCanonicalInput);
                const rows = uniqueRelationshipRows(saved.rows);
                if (!coveragePolicy || declaredCount !== PAID_BASIC_1843_FOLLOWING.declared
                    || saved.rows.length !== PAID_BASIC_1843_FOLLOWING.collected
                    || rows.length !== PAID_BASIC_1843_FOLLOWING.collected) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                completed = { ...saved, rows };
            } else if (coregentDual) {
                const nologinFollowing = nologinRelationshipRepair && side === 'following';
                const publicSignalFollowing = parallelRelationshipRepair && side === 'following';
                const officialFollowers = request.paidBasicCoregentDual === 'ready'
                    && side === 'followers'
                    && (nologinRelationshipRepair ? declaredCount === 137
                        : !request.paidBasic0251CoregentFollowers
                            && (request.paidBasic1746OfficialFollowers
                                || request.followersDeclaredCount === 50 && request.followingDeclaredCount === 50
                                || request.followersDeclaredCount === 380 && request.followingDeclaredCount === 357));
                const route = publicSignalFollowing ? {
                    actor: APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID,
                    chargeCap: publicSignalFollowingChargeCap(declaredCount),
                    variant: 'relationship-paid-public-signal-following-v1',
                } : nologinFollowing ? {
                    actor: APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID,
                    chargeCap: Number((declaredCount * APIFY_FOLLOWER_SUPPLEMENT_COST_PER_RESULT_USD
                        + APIFY_FOLLOWER_SUPPLEMENT_RUN_HEADROOM_USD).toFixed(5)),
                    variant: 'relationship-paid-nologin-following-v1',
                } : officialFollowers ? {
                    actor: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
                    chargeCap: declaredCount * APIFY_OFFICIAL_RELATIONSHIP_COST_PER_RESULT_USD,
                    variant: 'relationship-official-followers-recovery-v1',
                } : {
                    actor: APIFY_COREGENT_FOLLOWING_ACTOR_ID,
                    chargeCap: Number(coregentFollowingMaximumCharge(declaredCount).toFixed(5)),
                    variant: `relationship-coregent-${side}-v1`,
                };
                const independentInput = canonicalProviderInput([route.variant, apifyCanonicalInput]);
                if (side === 'following' && (request.paidBasic1746OfficialFollowers
                    || request.paidBasic0251CoregentFollowers && !retainedBasic0251Pair)) {
                    const expected = await dependencies.providerRunStore.load({
                        requestId: claim.requestId,
                        jobKey: claim.jobKey,
                        operationKey: createAnalysisV2ProviderOperationKey(operation, independentInput),
                    });
                    if (!isReconciledSucceededRun(expected) || expected.actorId !== APIFY_COREGENT_FOLLOWING_ACTOR_ID
                        || expected.credentialSlot !== 'secondary'
                        || expected.actualUsageUsd !== (request.paidBasic1746OfficialFollowers ? 0.293 : 0.356)) {
                        throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                    }
                }
                const independent = await executeApify(independentInput, route.actor, route.chargeCap, false, true);
                if (!('status' in independent.run) || !isReconciledSucceededRun(independent.run)) {
                    throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                }
                if ((independent.run.actualUsageUsd ?? Infinity) > route.chargeCap) {
                    throw new Error(publicSignalFollowing
                        ? 'SCRAPING_BUDGET_ERROR: Public Signal charge exceeded the approved cap.'
                        : nologinFollowing
                        ? 'SCRAPING_BUDGET_ERROR: NoLogin charge exceeded the approved cap.'
                        : officialFollowers
                            ? 'SCRAPING_BUDGET_ERROR: Official Apify charge exceeded the approved cap.'
                            : 'SCRAPING_BUDGET_ERROR: Coregent charge exceeded the approved cap.');
                }
                const rows = retainedBasic0251Pair && side === 'followers'
                    ? uniqueRelationshipRows(independent.rows)
                    : validateRelationshipCompleteness(independent.rows, declaredCount, coveragePolicy);
                if (retainedBasic0251Pair && side === 'followers' && rows.length !== 376) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                if (request.paidBasic0251CoregentFollowers && side === 'following' && rows.length !== 356) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                if (request.paidBasic1746OfficialFollowers && side === 'following' && rows.length !== 293) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                completed = { ...independent, rows };
            } else if (standard0416CoderX) {
                if (side !== 'following' || declaredCount !== 357) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                const retainedInput = canonicalProviderInput([
                    'relationship-paid-standard-0416-coderx-following-v1', apifyCanonicalInput,
                ]);
                const independent = await executeApify(
                    retainedInput, CODERX_RELATIONSHIP_ACTOR_ID,
                    CODERX_PAID_STANDARD_0416_FOLLOWING_MAX_CHARGE_USD, false, true,
                );
                if (!('status' in independent.run) || !isReconciledSucceededRun(independent.run)) {
                    throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                }
                if ((independent.run.actualUsageUsd ?? Infinity) > CODERX_PAID_STANDARD_0416_FOLLOWING_MAX_CHARGE_USD) {
                    throw new Error('SCRAPING_BUDGET_ERROR: following charge exceeded the authorized cap.');
                }
                completed = { ...independent, rows: validateRelationshipCompleteness(independent.rows, declaredCount) };
            } else if (standard1053CoderX) {
                if (side !== 'followers' || declaredCount !== 694 || !coveragePolicy) {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                const input = canonicalProviderInput([
                    'relationship-paid-standard-1053-coderx-followers-v1', apifyCanonicalInput,
                ]);
                const cap = CODERX_PAID_STANDARD_1053_FOLLOWERS_MAX_CHARGE_USD;
                const independent = await executeApify(input, CODERX_RELATIONSHIP_ACTOR_ID, cap, false, true);
                if (!('status' in independent.run) || !isReconciledSucceededRun(independent.run)) {
                    throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                }
                if ((independent.run.actualUsageUsd ?? Infinity) > cap) {
                    throw new Error('SCRAPING_BUDGET_ERROR: followers charge exceeded the authorized cap.');
                }
                completed = { ...independent,
                    rows: validateRelationshipCompleteness(independent.rows, declaredCount, coveragePolicy) };
            } else if (request.paidBasicCoderXFollowing || request.paidBasic1920FollowingRecovery === 'ready') {
                const recovery1920 = request.paidBasic1920FollowingRecovery === 'ready';
                if ((!recovery1920 && request.paidBasicCoderXFollowing !== 'ready') || side !== 'following') {
                    throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                }
                const repair = request.paidBasic1700FollowingRepair === true;
                const publicSignal = request.paidBasic1700PublicSignalFollowing === true;
                const variant = publicSignal ? 'relationship-paid-public-signal-following-v1'
                    : repair ? 'relationship-paid-nologin-following-v1'
                        : recovery1920 ? 'relationship-paid-coderx-following-1920-v1' : 'relationship-paid-coderx-following-v1';
                const actor = publicSignal ? APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID
                    : repair ? APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID : CODERX_RELATIONSHIP_ACTOR_ID;
                const cap = publicSignal ? APIFY_PUBLIC_SIGNAL_PAID_FOLLOWING_MAX_CHARGE_USD
                    : repair
                        ? Number((declaredCount * APIFY_FOLLOWER_SUPPLEMENT_COST_PER_RESULT_USD
                            + APIFY_FOLLOWER_SUPPLEMENT_RUN_HEADROOM_USD).toFixed(5))
                        : recovery1920 ? CODERX_PAID_1920_FOLLOWING_MAX_CHARGE_USD : CODERX_PAID_FOLLOWING_RECOVERY_MAX_CHARGE_USD;
                const independent = await executeApify(
                    canonicalProviderInput([variant, apifyCanonicalInput]), actor, cap, false, true,
                );
                if (!('status' in independent.run) || !isReconciledSucceededRun(independent.run)) {
                    throw new AnalysisV2ProviderRunReconciliationNotReadyError();
                }
                if ((independent.run.actualUsageUsd ?? Infinity) > cap) {
                    throw new Error('SCRAPING_BUDGET_ERROR: following charge exceeded the authorized cap.');
                }
                completed = { ...independent, rows: validateRelationshipCompleteness(independent.rows, declaredCount, coveragePolicy) };
            } else {
                completed = await executeApifyWithReplacement();
            }
            const checkpoint: AnalysisV2RelationshipSideCheckpointInput = {
                ...claim,
                side,
                declaredCount,
                ...coverageOptions,
                ...(!coveragePolicy && retainedBasic0251Pair && side === 'followers'
                    ? { paidBasic0251RetainedPair: true as const } : {}),
                ...(!coveragePolicy && retainedBasic1850Followers ? { paidBasic1850FollowerWaiver: true as const } : {}),
                ...(acceptedFollowingShortfall ? { paidBasic1843FollowingShortfall: true as const } : {}),
                ...(correctedFollowerShortfall ? { paidBasic1719FollowerShortfall: true as const } : {}),
                ...(agreedProviderList ? { agreedProviderList: true as const } : {}),
                source: {
                    status: 'collected',
                    inputHash: completed.inputHash,
                    provider: completed.provider,
                    providerRunId: completed.run.runId,
                    providerOperationKey: completed.operationKey,
                    ...('primaryProviderRun' in completed && completed.primaryProviderRun
                        ? { primaryProviderRun: completed.primaryProviderRun }
                        : {}),
                    ...('mergedProviderRun' in completed && completed.mergedProviderRun
                        ? { mergedProviderRun: completed.mergedProviderRun as MergedRelationshipRun }
                        : {}),
                },
                rows: relationshipRows(completed.rows),
            };
            if (coregentDual && !(followingBeforeFollowers && side === 'following')) {
                verifiedSides.push(checkpoint);
                return;
            }
            return dependencies.evidenceStore.checkpointRelationshipSide(checkpoint);
        };

        let parallelFailure: PromiseRejectedResult | undefined;
        if (request.paidBasic170053FollowingArchives === 'ready') {
            if (!coveragePolicy || request.planId !== 'basic' || request.paidBasicCoderXFollowing
                || request.followersDeclaredCount !== 331 || request.followingDeclaredCount !== 358) {
                throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
            }
            const following = await dependencies.loadPaidBasic170053FollowingArchives(request.targetUsername, dependencies.env);
            const retainedInput = canonicalProviderInput(['relationship-paid-basic-170053-following-archives-v1',
                canonicalApifyRelationshipIdentity({
                    side: 'following', targetUsername: request.targetUsername, declaredCount: 358, planId: 'basic',
                })]);
            await dependencies.evidenceStore.checkpointRelationshipSide({
                ...claim, side: 'following', declaredCount: 358, ...coverageOptions,
                source: {
                    status: 'collected', provider: 'apify',
                    inputHash: createAnalysisV2ProviderInputHash(retainedInput),
                    providerOperationKey: createAnalysisV2ProviderOperationKey('relationship-following', retainedInput),
                    providerRunId: BASIC_170053_FOLLOWING_ARCHIVES_RECEIPT,
                },
                rows: relationshipRows(following),
            });
        } else if (request.paidStandard1053FollowerUnion === 'ready' || request.paidPlus1037FollowerUnion === 'ready') {
            const plus = request.paidPlus1037FollowerUnion === 'ready';
            const declaredCount = plus ? 1080 : 694;
            const planId = plus ? 'plus' : 'standard';
            if (!coveragePolicy || request.planId !== planId || request.followersDeclaredCount !== declaredCount
                || request.followingDeclaredCount !== (plus ? 340 : 318)
                || (plus ? request.paidStandard1053FollowerUnion || request.paidPlusCoregentFollowers
                    || request.excludedUsername !== null : standard1053CoderX)) {
                throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
            }
            const loadUnion = plus ? dependencies.loadPaidPlus1037FollowerUnion : dependencies.loadPaidStandard1053FollowerUnion;
            const followers = await loadUnion(request.targetUsername, dependencies.env);
            const variant = plus ? 'relationship-paid-plus-1037-follower-union-v1'
                : 'relationship-paid-standard-1053-follower-union-v1';
            const retainedInput = canonicalProviderInput([variant, canonicalApifyRelationshipIdentity({
                side: 'followers', targetUsername: request.targetUsername, declaredCount, planId,
            })]);
            await dependencies.evidenceStore.checkpointRelationshipSide({
                ...claim, side: 'followers', declaredCount, ...coverageOptions,
                ...(plus ? { paidPlus1037FollowerUnion: true } : { paidStandard1053FollowerUnion: true }),
                source: {
                    status: 'collected', provider: 'apify',
                    inputHash: createAnalysisV2ProviderInputHash(retainedInput),
                    providerOperationKey: createAnalysisV2ProviderOperationKey('relationship-followers', retainedInput),
                    providerRunId: plus ? PLUS_1037_FOLLOWER_UNION_RECEIPT : STANDARD_1053_FOLLOWER_UNION_RECEIPT,
                },
                rows: relationshipRows(followers),
            });
        } else if (standard1053CoderX) {
            // The reservation and freeze both require the original following checkpoint.
            await awaitSettledBranches([signal => collect('followers', signal)] as const);
        } else if (standard0416CoderX || standard0416Archive) {
            if (request.planId !== 'standard' || request.followersDeclaredCount !== 428
                || request.followingDeclaredCount !== 357 || Boolean(coveragePolicy) !== standard0416Archive
                || standard0416CoderX && standard0416Archive) {
                throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
            }
            const [followers, following] = await Promise.all([
                dependencies.loadPaidStandard0416RetainedFollowers(request.targetUsername, dependencies.env),
                standard0416Archive
                    ? dependencies.loadPaidStandard0416RetainedFollowing(request.targetUsername, dependencies.env)
                    : Promise.resolve(null),
            ]);
            const retainedInput = canonicalProviderInput(['relationship-paid-standard-0416-retained-followers-v1',
                canonicalApifyRelationshipIdentity({
                    side: 'followers', targetUsername: request.targetUsername, declaredCount: 428, planId: 'standard',
                })]);
            await dependencies.evidenceStore.checkpointRelationshipSide({
                ...claim, side: 'followers', declaredCount: 428, ...coverageOptions,
                source: {
                    status: 'collected', provider: 'apify',
                    inputHash: createAnalysisV2ProviderInputHash(retainedInput),
                    providerOperationKey: createAnalysisV2ProviderOperationKey('relationship-followers', retainedInput),
                    providerRunId: STANDARD_0416_RETAINED_FOLLOWER_RECEIPT,
                },
                rows: relationshipRows(followers),
            });
            if (following) {
                const followingInput = canonicalProviderInput(['relationship-paid-standard-0416-official-following-v1',
                    canonicalApifyRelationshipIdentity({
                        side: 'following', targetUsername: request.targetUsername, declaredCount: 357, planId: 'standard',
                    })]);
                await dependencies.evidenceStore.checkpointRelationshipSide({
                    ...claim, side: 'following', declaredCount: 357, ...coverageOptions,
                    source: {
                        status: 'collected', provider: 'apify',
                        inputHash: createAnalysisV2ProviderInputHash(followingInput),
                        providerOperationKey: createAnalysisV2ProviderOperationKey('relationship-following', followingInput),
                        providerRunId: STANDARD_0416_RETAINED_FOLLOWING_RECEIPT,
                    },
                    rows: relationshipRows(following),
                });
            } else {
                await awaitSettledBranches([signal => collect('following', signal)] as const);
            }
        } else if (retainedToleranceRepair || coregentArchive) {
            if (!coveragePolicy || request.planId !== 'basic'
                || coregentArchive && (retainedToleranceRepair || basic0501Archive && basic1332Archive)
                || basic0501Archive && (!request.excludedUsername
                    || request.followersDeclaredCount !== 363 || request.followingDeclaredCount !== 381)
                || basic1332Archive && (request.excludedUsername !== null
                    || request.followersDeclaredCount !== 175 || request.followingDeclaredCount !== 158)) {
                throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
            }
            const retained = coregentArchive
                ? await (basic0501Archive ? dependencies.loadPaidBasic0501CoregentArchive
                    : dependencies.loadPaidBasic1332CoregentArchive)(request.targetUsername, dependencies.env)
                : await dependencies.loadPaidBasicRetainedToleranceRelationships(
                    request.targetUsername, request.followersDeclaredCount, request.followingDeclaredCount, dependencies.env,
                );
            const variant = basic0501Archive ? 'relationship-paid-basic-0501-coregent-archive-v1'
                : basic1332Archive ? 'relationship-paid-basic-1332-coregent-archive-v1'
                : 'relationship-paid-retained-tolerance-v1';
            for (const { side, declaredCount, runSha, rows } of retained) {
                const input = canonicalProviderInput([variant,
                    canonicalApifyRelationshipIdentity({
                        side, targetUsername: request.targetUsername, declaredCount, planId: request.planId,
                    })]);
                verifiedSides.push({
                    ...claim, side, declaredCount, ...coverageOptions,
                    source: {
                        status: 'collected',
                        provider: 'apify',
                        inputHash: createAnalysisV2ProviderInputHash(input),
                        providerOperationKey: createAnalysisV2ProviderOperationKey(`relationship-${side}`, input),
                        providerRunId: runSha,
                    },
                    rows: relationshipRows(rows),
                });
            }
        } else if (request.paidBasicRetainedRelationships === 'ready') {
            const retained = await dependencies.loadPaidBasicRetainedRelationships(
                request.targetUsername, dependencies.env
            );
            for (const side of ['followers', 'following'] as const) {
                const declaredCount = side === 'followers'
                    ? request.followersDeclaredCount : request.followingDeclaredCount;
                const canonical = canonicalApifyRelationshipIdentity({
                    side, targetUsername: request.targetUsername, declaredCount, planId: request.planId,
                });
                const input = canonicalProviderInput(['relationship-paid-retained-basic-v1', canonical]);
                verifiedSides.push({
                    ...claim, side, declaredCount, ...coverageOptions,
                    source: {
                        status: 'collected',
                        provider: 'apify',
                        inputHash: createAnalysisV2ProviderInputHash(input),
                        providerOperationKey: createAnalysisV2ProviderOperationKey(`relationship-${side}`, input),
                        providerRunId: PAID_BASIC_RETAINED_RELATIONSHIP_RECEIPTS[side],
                    },
                    rows: relationshipRows(retained[side]),
                });
            }
        } else if (request.paidBasicCoderXFollowing || request.paidBasic1920FollowingRecovery === 'ready') {
            await awaitSettledBranches([signal => collect('following', signal)] as const);
        } else if (parallelRelationshipRepair || sungOfficialPair) {
            // Let both authorized receipts settle. Keep a complete side if its peer is incomplete.
            const signal = new AbortController().signal;
            const results = await Promise.allSettled([collect('followers', signal), collect('following', signal)]);
            const unfinishedReceipt = (error: unknown) => error instanceof Error
                && /^(?:SCRAPING_RUN_PENDING_ERROR|SCRAPING_DATASET_TRANSIENT_ERROR|ANALYSIS_V2_PROVIDER_(?:ADMISSION_(?:CAPACITY_PENDING|PERSISTENCE_ERROR|RELEASE_REQUIRED|RENEW_REQUIRED|RESOLUTION_PENDING)|RUN_(?:ALREADY_RESERVED|PERSISTENCE_ERROR|RECONCILIATION_NOT_READY)))(?::|$)/.test(error.message);
            const failures = results.filter(result => result.status === 'rejected');
            parallelFailure = failures.find(result => unfinishedReceipt(result.reason)) ?? failures[0];
        } else if (request.paidBasicCoregentRetainedFollowers || followingBeforeFollowers) {
            await awaitSettledBranches([signal => collect('following', signal)] as const);
            await awaitSettledBranches([signal => collect('followers', signal)] as const);
        } else {
            await awaitSettledBranches([
                signal => collect('followers', signal),
                signal => request.paidBasicFollowerPair || request.paidBasicCoregentFollowers
                    || request.paidBasicCoregentExhaustedFollowerPair || request.paidStandardCoregentFollowers
                    || request.paidPlusCoregentFollowers
                    ? Promise.resolve() : collect('following', signal),
            ] as const);
        }
        // Scoped pair recovery buffers both sides except when the verified first
        // side must already be persisted to authorize the second provider call.
        for (const side of verifiedSides) {
            await dependencies.evidenceStore.checkpointRelationshipSide(side);
        }
        if (parallelFailure) throw parallelFailure.reason;
        const manifest = await dependencies.evidenceStore.freezeRelationships({
            ...claim,
            detailedMutualLimit: request.detailedMutualLimit,
        });
        const staging = await dependencies.evidenceStore.loadRelationshipStaging({
            requestId: claim.requestId,
            jobKey: claim.jobKey,
        });
        if (!staging || staging.excludedUsername !== request.excludedUsername) {
            throw new Error('ANALYSIS_V2_RELATIONSHIP_STAGING_MISSING');
        }
        const retainedPrivateNameKey = request.paidBasicPrivateNameRecoveryKey
            ?? request.paidStandardRetainedPrivateNameKey ?? request.paidBasic003013PrivateNameKey;
        if (retainedPrivateNameKey) {
            const oldInput = staging.privateMutualRows.map(row => ({
                id: analysisV2CandidateId(row.username),
                username: row.username,
                ...(row.fullName ? { fullName: row.fullName } : {}),
            }));
            const expectedPrivateCount = request.paidBasic003013PrivateNameKey ? 50 : 42;
            const expectedPublicCount = request.paidStandardRetainedPrivateNameKey ? 133
                : request.paidBasic003013PrivateNameKey ? 51 : 31;
            if (oldInput.length !== expectedPrivateCount || staging.detailedPublicUsernames.length !== expectedPublicCount
                || createPrivateNameBatchIdentity(oldInput, AI_STAGE_POLICY_V211_VERSION).operationKey
                    !== retainedPrivateNameKey) {
                throw new Error(request.paidStandardRetainedPrivateNameKey
                    ? 'PAID_STANDARD_PRIVATE_NAME_RECOVERY_INPUT_DRIFT'
                    : 'PAID_BASIC_PRIVATE_NAME_RECOVERY_INPUT_DRIFT');
            }
        }
        const privateNameDigests = request.paidStandard005408PrivateNameDigests
            ?? request.paidBasic010351PrivateNameDigests ?? request.paidBasic001626PrivateNameDigests;
        if (privateNameDigests) {
            const keyDigest = (start: number, end: number) => sha256(createPrivateNameBatchIdentity(
                staging.privateMutualRows.slice(start, end).map(row => ({
                    id: analysisV2CandidateId(row.username), username: row.username,
                    ...(row.fullName ? { fullName: row.fullName } : {}),
                })), AI_STAGE_POLICY_V211_VERSION,
            ).operationKey);
            const [expectedPublic, expectedPrivate, driftCode] = request.paidStandard005408PrivateNameDigests
                ? [184, 163, 'PAID_STANDARD_005408_PRIVATE_NAME_INPUT_DRIFT'] as const
                : request.paidBasic010351PrivateNameDigests
                    ? [130, 107, 'PAID_BASIC_010351_PRIVATE_NAME_INPUT_DRIFT'] as const
                    : [151, 133, 'PAID_BASIC_001626_PRIVATE_NAME_INPUT_DRIFT'] as const;
            if (staging.privateMutualRows.length !== expectedPrivate || staging.detailedPublicUsernames.length !== expectedPublic
                || keyDigest(0, 100) !== privateNameDigests[0]
                || keyDigest(100, expectedPrivate) !== privateNameDigests[1]) {
                throw new Error(driftCode);
            }
        }
        if (request.paidBasic001015PrivateNameKey) {
            const names = staging.privateMutualRows.slice(0, 100).map(row => ({
                id: analysisV2CandidateId(row.username),
                username: row.username,
                ...(row.fullName ? { fullName: row.fullName } : {}),
            }));
            if (staging.privateMutualRows.length !== 131 || staging.detailedPublicUsernames.length !== 118
                || createPrivateNameBatchIdentity(names, AI_STAGE_POLICY_V211_VERSION).operationKey
                    !== request.paidBasic001015PrivateNameKey) {
                throw new Error('PAID_BASIC_001015_PRIVATE_NAME_INPUT_DRIFT');
            }
        }
        const retainedPrivateKeys = request.paidStandard000454PrivateNameKeys ?? request.paidStandard235008PrivateNameKeys;
        if (retainedPrivateKeys) {
            const oldPrivateRows = staging.privateMutualRows;
            const expected = request.paidStandard000454PrivateNameKeys
                ? { privateCount: 106, publicCount: 123, error: 'PAID_STANDARD_000454_PRIVATE_NAME_INPUT_DRIFT' }
                : { privateCount: 142, publicCount: 250, error: 'PAID_STANDARD_235008_PRIVATE_NAME_INPUT_DRIFT' };
            const key = (start: number, end: number) => createPrivateNameBatchIdentity(
                oldPrivateRows.slice(start, end).map(row => ({
                    id: analysisV2CandidateId(row.username), username: row.username,
                    ...(row.fullName ? { fullName: row.fullName } : {}),
                })), AI_STAGE_POLICY_V211_VERSION,
            ).operationKey;
            if (oldPrivateRows.length !== expected.privateCount || staging.detailedPublicUsernames.length !== expected.publicCount
                || key(0, 100) !== retainedPrivateKeys[0] || key(100, expected.privateCount) !== retainedPrivateKeys[1]) {
                throw new Error(expected.error);
            }
        }
        if (
            request.excludedUsername
            && (
                staging.detailedPublicUsernames.includes(request.excludedUsername)
                || staging.privateMutualUsernames.includes(request.excludedUsername)
            )
        ) {
            throw new Error('ANALYSIS_V2_GIRLFRIEND_EXCLUSION_LEAK');
        }

        const archive = currentDevStandardArchive();
        if (archive?.mode === 'capture') {
            for (const side of ['followers', 'following'] as const) {
                const snapshot = staging[side];
                await archive.capture(
                    'relationship-side-v1',
                    [request.targetUsername, side, snapshot.declaredCount, request.planId],
                    {
                        status: snapshot.sourceStatus,
                        inputHash: snapshot.inputHash,
                        coverageBps: snapshot.coverageBps,
                        provider: snapshot.provider,
                        providerRunId: snapshot.providerRunId,
                        providerOperationKey: snapshot.providerOperationKey,
                        rows: snapshot.rows.map(projectDevStandardArchiveRelationship),
                    },
                );
            }
        }

        let detailedPublicUsernames = staging.detailedPublicUsernames;
        let detailedSelectedPublicCount = manifest.detailedPublicCount;
        let notScreenedPublicCount = manifest.unscreenedPublicCount;
        let relationshipSelectionPolicy: {
            policyVersion: 'gender-routing-v1';
            relationshipCheckpointId: string;
            relationshipJobInputHash: string;
            planId: 'basic' | 'standard';
            publicPopulationCount: number;
            selectedCount: number;
        } | undefined;
        if (isRevenueGenderRoutingRequest(request)) {
            const publicMutualRows = staging.mutualRows
                .filter(row => !row.isPrivate)
                .sort((left, right) => left.mutualOrdinal - right.mutualOrdinal);
            const cap = GENDER_ROUTING_CAPS[request.planId];
            if (
                publicMutualRows.length !== manifest.publicCount
                || publicMutualRows.length > cap.population
                || new Set(publicMutualRows.map(row => row.mutualOrdinal)).size !== publicMutualRows.length
            ) throw new Error('ANALYSIS_V2_GENDER_ROUTING_POPULATION_DRIFT');
            const hmacSecret = revenueGenderRoutingSecret(dependencies);
            const assessor = dependencies.revenueGenderRoutingAssessor
                ?? dependencies.revenueGenderRoutingAssessorFactory?.({
                    requestId: claim.requestId,
                    jobKey: 'track:relationships:collect',
                    jobClaimToken: claim.claimToken,
                    jobInputHash: claim.jobInputHash,
                    accessMode: request.accessMode,
                    planId: request.planId,
                    ...(context.handlerDeadlineAtMs === undefined
                        ? {}
                        : { handlerDeadlineAtMs: context.handlerDeadlineAtMs }),
                });
            let routed: Awaited<ReturnType<typeof routeAndPersistRevenueGenderCandidates>>;
            try {
                routed = await routeAndPersistRevenueGenderCandidates({
                    requestId: claim.requestId,
                    relationshipCheckpointId: manifest.resultHash,
                    accessMode: request.accessMode,
                    planId: request.planId,
                    candidates: publicMutualRows.map(row => ({
                        mutualOrdinal: row.mutualOrdinal,
                        candidateKey: `mutual:${row.mutualOrdinal}`,
                        profilePicUrl: row.profilePicUrl,
                        fullname: row.fullName,
                    })),
                    hmacSecret,
                    inputPreparer: dependencies.revenueGenderRoutingInputPreparer,
                    assess: assessor ?? undefined,
                    jobKey: 'track:relationships:collect',
                    claimToken: claim.claimToken,
                    jobInputHash: claim.jobInputHash,
                    manifestStore: dependencies.genderRoutingManifestStore,
                });
            } catch (error) {
                if (error instanceof GenderRoutingError && error.code === 'ROUTING_UNAVAILABLE') {
                    await dependencies.revenueCostOperationStore.manualReview({
                        requestId: claim.requestId,
                        reasonCode: 'routing_failure',
                    });
                }
                throw error;
            }
            if (!routed) throw new Error('ANALYSIS_V2_GENDER_ROUTING_NOT_APPLICABLE');
            const selectedRows = await dependencies.genderRoutingManifestStore.loadSelectedUsernames({
                requestId: claim.requestId,
                relationshipCheckpointId: manifest.resultHash,
                policyVersion: 'gender-routing-v1',
                planId: request.planId,
            });
            const publicByOrdinal = new Map(publicMutualRows.map(row => [row.mutualOrdinal, row]));
            if (
                selectedRows.length !== routed.header.selectedCount
                || selectedRows.length !== routed.selectedMutualOrdinals.length
                || selectedRows.length > cap.detailed
                || selectedRows.some((row, index) => (
                    row.ordinal !== index + 1
                    || row.candidateKey !== `mutual:${row.mutualOrdinal}`
                    || publicByOrdinal.get(row.mutualOrdinal)?.username !== row.username
                ))
            ) throw new Error('ANALYSIS_V2_GENDER_ROUTING_SELECTION_DRIFT');
            detailedPublicUsernames = selectedRows.map(row => row.username);
            detailedSelectedPublicCount = selectedRows.length;
            notScreenedPublicCount = publicMutualRows.length - selectedRows.length;
            relationshipSelectionPolicy = Object.freeze({
                policyVersion: 'gender-routing-v1',
                relationshipCheckpointId: manifest.resultHash,
                relationshipJobInputHash: claim.jobInputHash,
                planId: request.planId,
                publicPopulationCount: publicMutualRows.length,
                selectedCount: selectedRows.length,
            });
        }

        return Object.freeze({
            checkpoint: Object.freeze({
                kind: 'relationships' as const,
                manifest: Object.freeze({
                    revision: manifest.revision,
                    resultHash: manifest.resultHash,
                    detectedMutualCount: manifest.mutualCount,
                    publicCount: manifest.publicCount,
                    privateCount: manifest.privateCount,
                    detailedSelectedPublicCount,
                    notScreenedPublicCount,
                    profileBatches: createAnalysisV2CollectionTopology(
                        'profiles',
                        detailedPublicUsernames
                    ),
                    privateNameBatches: createAnalysisV2CollectionTopology(
                        'private_names',
                        staging.privateMutualUsernames
                    ),
                    ...(relationshipSelectionPolicy ? { relationshipSelectionPolicy } : {}),
                }),
            }),
        });
    };
}

function checkpointAttemptResults(
    results: readonly ProfileAttemptResult[]
): readonly AnalysisV2ProfileAttemptResultInput[] {
    return results.map(result => ('profile' in result
        ? { outcome: result.outcome, profile: result.profile }
        : { outcome: result.outcome }));
}

/**
 * Attempt precedence for one username: primary success, then repair, then fallback, then the
 * primary row itself. The later attempt wins only where the primary did not already succeed,
 * and the repair outranks the fallback because it is the more recent terminal evidence for
 * the same username — not because it is more favourable. A repair that failed therefore stays
 * a failure here and is still counted by `evaluateProfileBatchCompleteness` and by the order-wide
 * count; repair never buys back failure budget.
 *
 * `resume.repairResults` is the server-derived repair attempt the checkpoint carries. It is
 * read as given and never re-derived: the client-side repair-set prediction in
 * `v2-profile-fetch-store.ts` decides whether to call the RPC, and is not an authority here.
 */
function finalCheckpointResults(resume: AnalysisV2ProfileFetchResume) {
    const fallbackByUsername = new Map(
        resume.fallbackResults.map(result => [result.outcome.requestedUsername, result])
    );
    const repairByUsername = new Map(
        resume.repairResults.map(result => [result.outcome.requestedUsername, result])
    );
    return resume.primaryResults.map(primary => (
        primary.outcome.status === 'success'
            ? primary
            : repairByUsername.get(primary.outcome.requestedUsername)
                ?? fallbackByUsername.get(primary.outcome.requestedUsername)
                ?? primary
    ));
}

function profileFallbackIdentity(usernames: readonly string[]): string {
    return canonicalProviderInput(['profile-fallback-v2', ...usernames]);
}

/**
 * The target-evidence profile is not a generic fallback: its evidence must
 * retain the exact approved target-profile operation identity. Candidate batch
 * collection remains a separately approved profile-fallback family.
 */
function freshProfileOperation(input: {
    claim: AnalysisV2CollectionJobClaim;
    request: AnalysisV2CollectionRequestContext;
    usernames: readonly string[];
}): { operation: 'target-profile' | 'profile-fallback'; canonicalInput: string } {
    if (input.claim.jobKey !== ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY) {
        return {
            operation: 'profile-fallback',
            canonicalInput: profileFallbackIdentity(input.usernames),
        };
    }
    if (
        input.usernames.length !== 1
        || input.usernames[0] !== input.request.targetUsername
    ) {
        throw new Error('FRESH_PROVENANCE_TARGET_PROFILE_IDENTITY_DRIFT');
    }
    return {
        operation: 'target-profile',
        canonicalInput: canonicalProviderInput([
            'target-profile-fresh-v1',
            input.claim.jobInputHash,
            input.request.targetUsername,
        ]),
    };
}

function isDirectApifyProfileResume(
    resume: AnalysisV2ProfileFetchResume,
): boolean {
    return resume.primaryResults.length > 0
        && resume.primaryResults.every(result => result.outcome.source === 'apify')
        && resume.fallbackResults.length === 0
        && resume.fallbackCapturedAt === null
        && resume.repairResults.length === 0
        && resume.repairCapturedAt === null;
}

function requiresUnauthorizedFreshProfileRepair(
    resume: AnalysisV2ProfileFetchResume,
    usernames: readonly string[],
): boolean {
    return resume.repairCapturedAt === null
        && !evaluateProfileBatchCompleteness(finalCheckpointResults(resume), usernames).satisfied
        && deriveRepairUsernames(resume).length > 0;
}

function retainedAbortedProfileContract(request: AnalysisV2CollectionRequestContext) {
    if (request.paidStandard000454AbortedProfile) return { jobKey: 'track:profiles:batch:2', collected: 29, missing: 1 } as const;
    if (request.paidStandard235008RearmedProfile === 'partial_source') {
        return { jobKey: 'track:profiles:batch:3', collected: 29, missing: 1 } as const;
    }
    if (request.paidBasic001015AbortedProfile) return { jobKey: 'track:profiles:batch:1', collected: 29, missing: 1 } as const;
    if (request.paidStandard235008AbortedProfile) return { jobKey: 'track:profiles:batch:0', collected: 4, missing: 26 } as const;
    if (request.paidStandardRetainedAbortedProfile) return { jobKey: 'track:profiles:batch:4', collected: 10, missing: 3 } as const;
    if (request.paidBasic003013AbortedProfile) return { jobKey: 'track:profiles:batch:1', collected: 0, missing: 21 } as const;
    if (request.paidBasic001626AbortedProfile) return { jobKey: 'track:profiles:batch:0', collected: 6, missing: 24 } as const;
    if (request.paidStandard235047RearmedProfile === 'empty_source') {
        return { jobKey: 'track:profiles:batch:3', collected: 0, missing: 30 } as const;
    }
    return null;
}

const RETAINED_PROFILE_GET_TIMEOUT_SECS = 5;
const RETAINED_PROFILE_TRANSIENT_HTTP = new Set([408, 429, 500, 502, 503, 504]);
const RETAINED_PROFILE_TRANSIENT_NETWORK = new Set([
    'EAI_AGAIN', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE',
    'ERR_NETWORK', 'ESOCKETTIMEDOUT', 'ETIMEDOUT',
]);

async function loadRetainedAbortedProfile(input: {
    claim: AnalysisV2CollectionJobClaim;
    usernames: readonly string[];
    collectedCount: number;
    operationKey: string;
    providerInputHash: string;
    env: Record<string, string | undefined>;
    rearmedProfile?: AnalysisV2CollectionRequestContext['paidStandard235047RearmedProfile']
        | AnalysisV2CollectionRequestContext['paidStandard235008RearmedProfile'];
}): Promise<readonly ProfileAttemptResult[]> {
    const partialSource = input.rearmedProfile === 'partial_source';
    const residualRepair = input.rearmedProfile === 'residual_repair';
    const rpc = partialSource || residualRepair ? 'load_earlybird_standard_235008_rearmed_profile'
        : input.rearmedProfile ? 'load_earlybird_standard_235047_rearmed_profile'
            : 'load_earlybird_standard_235047_aborted_profile';
    const { data: receipt, error } = await supabaseAdmin.rpc(rpc, {
        p_request: input.claim.requestId,
        p_job: input.claim.jobKey,
        p_claim: input.claim.claimToken,
        p_job_hash: input.claim.jobInputHash,
        p_operation: input.operationKey,
        p_provider_hash: input.providerInputHash,
    });
    if (error || typeof receipt?.runId !== 'string' || !/^[A-Za-z0-9]{8,64}$/.test(receipt.runId)
        || typeof receipt.collectedMembership !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.collectedMembership)
        || typeof receipt.missingMembership !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.missingMembership)
        || (input.rearmedProfile
            && (typeof receipt.datasetSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.datasetSha256)))) {
        throw new Error('PAID_STANDARD_RETAINED_PROFILE_RECEIPT_UNAVAILABLE');
    }
    if (receipt.datasetSha !== undefined &&
        (typeof receipt.datasetSha !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.datasetSha))) {
        throw new Error('PAID_STANDARD_RETAINED_PROFILE_RECEIPT_UNAVAILABLE');
    }
    const client = getApifyClient(input.env, 'secondary', RETAINED_PROFILE_GET_TIMEOUT_SECS);
    try {
        const run = await client.run(receipt.runId).get();
        const settledRepair = input.rearmedProfile === 'settled_repair';
        const expectedStatus = residualRepair ? 'TIMED-OUT' : settledRepair ? 'SUCCEEDED' : 'ABORTED';
        if (!run || run.id !== receipt.runId || run.status !== expectedStatus || !run.defaultDatasetId
            || (input.rearmedProfile && sha256(run.defaultDatasetId) !== receipt.datasetSha256)
            || ((settledRepair || residualRepair) && (run.buildNumber !== PAID_RETAINED_PROFILE_RECOVERY_BUILD
                || run.generalAccess !== 'RESTRICTED' || run.usageTotalUsd !== (residualRepair ? 0.0095 : 0.0057)))
            || (partialSource && run.usageTotalUsd !== 0.058)) {
            throw new Error('PAID_STANDARD_RETAINED_PROFILE_RECEIPT_UNAVAILABLE');
        }
        if (receipt.datasetSha !== undefined &&
            createHash('sha256').update(run.defaultDatasetId, 'utf8').digest('hex') !== receipt.datasetSha) {
            throw new Error('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
        }
        const { items } = await waitForSettledApifyProfileDataset(
            client, run.defaultDatasetId, input.usernames.length,
            { datasetReadRetries: 0, datasetRetryBaseDelayMs: 0, strictEnvelope: true, propagateReadError: true },
            Date.now() + 15_000,
        );
        const profile = parseApifyProfileDataset(items, input.usernames);
        const membership = (present: boolean) => createAnalysisV2ProviderInputHash(canonicalProviderInput([
            'paid-retained-profile-membership-v1', input.operationKey,
            ...input.usernames.filter(name => profile.profilesByUsername.has(name) === present),
        ]));
        if (
            items.length !== input.collectedCount || profile.datasetContaminated
            || profile.profilesByUsername.size !== input.collectedCount
            || profile.failuresByUsername.size !== 0 || profile.notFoundUsernames.size !== 0
            || membership(true) !== receipt.collectedMembership || membership(false) !== receipt.missingMembership
        ) {
            throw new Error('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
        }
        return buildApifyProfileAttemptResults(input.usernames, profile, 0);
    } catch (cause) {
        if (cause instanceof Error && cause.message === 'PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT') {
            throw cause;
        }
        // Provider errors may contain an external URL or candidate details.
        if (typeof cause === 'object' && cause !== null) {
            const { statusCode, code } = cause as { statusCode?: unknown; code?: unknown };
            const retryableHttp = typeof statusCode === 'number' && RETAINED_PROFILE_TRANSIENT_HTTP.has(statusCode);
            const retryableNetwork = statusCode === undefined
                && typeof code === 'string' && RETAINED_PROFILE_TRANSIENT_NETWORK.has(code);
            const deadline = cause instanceof Error
                && cause.message === 'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset deadline was exhausted.';
            if (retryableHttp || retryableNetwork || deadline) {
                throw new Error('SCRAPING_DATASET_TRANSIENT_ERROR: Retained profile provider read could not complete.');
            }
        }
        throw new Error('PAID_STANDARD_RETAINED_PROFILE_RECEIPT_UNAVAILABLE');
    }
}

/** A $0 timed-out or failed profile run may be replaced by a new run this many times per batch. */
const PROFILE_RUN_REPLACEMENT_LIMIT = 2;
const REPLACEABLE_PROFILE_RUN_STATUSES: ReadonlySet<StoredAnalysisV2ProviderRun['status']> =
    new Set(['timed_out', 'failed']);
/**
 * A run aborted by the cleanup of a terminated request. Only an operator resume
 * reruns its batch, so on that rerun it is replaced whatever it cost; the
 * reservation RPC allows the new run only after a recorded paid resume.
 */
const RESUMED_ABORTED_PROFILE_RUN_STATUS: StoredAnalysisV2ProviderRun['status'] = 'aborted';
const PROFILE_RUN_IN_FLIGHT_STATUSES: ReadonlySet<StoredAnalysisV2ProviderRun['status']> =
    new Set(['starting', 'running']);
const PROFILE_BATCH_JOB_KEY_PATTERN = /^track:profiles:batch:[0-9]+$/;

/**
 * Generation n (>= 1) of a candidate profile batch. The input hash stays the
 * generation-0 hash; the reservation RPC derives and checks the same key.
 */
function profileRunReplacementOperationKey(baseOperationKey: string, generation: number): string {
    return createAnalysisV2ProviderOperationKey(
        'profile-fallback',
        canonicalProviderInput(['profile-fallback-replacement-v1', baseOperationKey, String(generation)]),
    );
}

/**
 * Ordinary paid Earlybird candidate batches only: order-specific recoveries,
 * the target profile and revenue tests keep their single exact run.
 */
function profileRunReplacementEligible(input: {
    claim: AnalysisV2CollectionJobClaim;
    request: AnalysisV2CollectionRequestContext;
    operation: 'target-profile' | 'profile-fallback';
    hasScopedFallback: boolean;
}): boolean {
    const { claim, request } = input;
    return input.operation === 'profile-fallback'
        && PROFILE_BATCH_JOB_KEY_PATTERN.test(claim.jobKey)
        && !input.hasScopedFallback
        && !isRevenueCostLedgerRequest(request)
        && !request.paidCouponProfileReplay
        && !request.paidVertexIncidentRecovery
        && retainedAbortedProfileContract(request) === null;
}

/**
 * Pick the batch's current run generation. A $0 timed-out or failed run, or an
 * aborted one found on a resumed rerun, is replaced by the next generation; a
 * billed timed-out or failed one, or one past the limit, stops the batch. The same database state always yields the same key, so a retry
 * after a saved checkpoint reads that checkpoint back.
 */
async function selectFreshProfileOperationKey(input: {
    dependencies: ResolvedDependencies;
    claim: AnalysisV2CollectionJobClaim;
    baseOperationKey: string;
}): Promise<string> {
    const { dependencies, claim, baseOperationKey } = input;
    let operationKey = baseOperationKey;
    for (let generation = 1; ; generation += 1) {
        const run = await dependencies.providerRunStore.load({
            requestId: claim.requestId,
            jobKey: claim.jobKey,
            operationKey,
        });
        const resumedAbort = run?.status === RESUMED_ABORTED_PROFILE_RUN_STATUS;
        if (!run || run.actorId !== PROFILE_ACTOR_ID
            || !(REPLACEABLE_PROFILE_RUN_STATUSES.has(run.status) || resumedAbort)) {
            return operationKey;
        }
        const settled = await dependencies.reconcileProviderRunUsage(run);
        if (!settled || settled.actualUsageUsd === null) {
            throw new AnalysisV2ProviderRunReconciliationNotReadyError();
        }
        if ((settled.actualUsageUsd !== 0 && !resumedAbort) || generation > PROFILE_RUN_REPLACEMENT_LIMIT) {
            throw new Error('ANALYSIS_V2_COLLECTION_PROVIDER_RUN_NOT_SUCCEEDED');
        }
        operationKey = profileRunReplacementOperationKey(baseOperationKey, generation);
    }
}

async function durableFreshApifyProfiles(input: {
    dependencies: ResolvedDependencies;
    claim: AnalysisV2CollectionJobClaim;
    request: AnalysisV2CollectionRequestContext;
    usernames: readonly string[];
    onProfileStart?: (username: string) => Promise<void>;
    onProfileResolved?: (profile: InstagramProfile) => Promise<void>;
}): Promise<AnalysisV2ProfileFetchResume> {
    const {
        dependencies,
        claim,
        request,
        usernames,
        onProfileStart,
        onProfileResolved,
    } = input;
    assertFreshRevenueCollectionRuntime(request, dependencies);
    const identity = profileIdentity(claim);
    const freshOperation = freshProfileOperation({ claim, request, usernames });
    const canonicalInput = freshOperation.canonicalInput;
    const baseOperationKey = createAnalysisV2ProviderOperationKey(
        freshOperation.operation,
        canonicalInput,
    );
    const providerInputHash = createAnalysisV2ProviderInputHash(canonicalInput);
    const retained = retainedAbortedProfileContract(request);
    if (retained) {
        if (claim.jobKey !== retained.jobKey || usernames.length !== retained.collected + retained.missing) {
            throw new Error('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
        }
        const saved = await dependencies.profileCheckpointStore.load(identity);
        if (saved) return saved;
        if (request.paidStandard235047RearmedProfile === 'settled_repair') {
            throw new Error('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
        }
        const results = await dependencies.loadRetainedAbortedProfile({
            claim, usernames, collectedCount: retained.collected, operationKey: baseOperationKey, providerInputHash,
            env: dependencies.env,
            rearmedProfile: request.paidStandard235008RearmedProfile === 'partial_source'
                ? 'partial_source' : request.paidStandard235047RearmedProfile,
        });
        return dependencies.profileCheckpointStore.checkpointFreshApify({
            ...identity, requestedUsernames: usernames, results: checkpointAttemptResults(results),
            operationKey: baseOperationKey, providerInputHash, freshAdmission: 'paid_earlybird',
        });
    }
    // Inspect a retained direct-Apify checkpoint before binding a provider row.
    // Both strict and paid Earlybird direct-fresh admissions reject any mixed
    // fallback/repair state before provider work.
    const hasScopedFallback = request.paidBasicProfileShortfall === true
        && claim.jobKey === 'track:profiles:batch:2';
    const replacementEligible = profileRunReplacementEligible({
        claim, request, operation: freshOperation.operation, hasScopedFallback,
    });
    const operationKey = replacementEligible
        ? await selectFreshProfileOperationKey({ dependencies, claim, baseOperationKey })
        : baseOperationKey;
    const archive = currentDevStandardArchive();
    const captureSourceProof = archive?.mode === 'capture'
        ? () => archive.capture('source-profile-proof-v1', [request.targetUsername, claim.jobKey, ...usernames], {
            providerOperationKey: operationKey,
            providerInputHash,
        })
        : undefined;
    const resume = !hasScopedFallback && !isRevenueCostLedgerRequest(request)
        && dependencies.profileCheckpointStore.loadFreshApifyRetry
        ? await dependencies.profileCheckpointStore.loadFreshApifyRetry({
            ...identity,
            operationKey,
            providerInputHash,
        })
        : await dependencies.profileCheckpointStore.load(identity);
    if (resume && !isDirectApifyProfileResume(resume) && !(
        hasScopedFallback && resume.fallbackCapturedAt !== null
        && resume.primaryResults.every(result => result.outcome.source === 'apify')
        && (request.paidBasicProfileFinalRepair
            || (resume.repairCapturedAt === null && resume.repairResults.length === 0))
    )) {
        throw new Error('FRESH_PROVENANCE_PROFILE_CHECKPOINT_UNPROVEN');
    }
    if (
        resume
        && isRevenueCostLedgerRequest(request)
        && requiresUnauthorizedFreshProfileRepair(resume, usernames)
    ) {
        throw new Error('FRESH_PROVENANCE_PROFILE_REPAIR_UNAUTHORIZED');
    }
    // The signed coupon replay can also bind an exact, settled Dataset from
    // its own order. The adoption resolver and reservation RPC enforce the
    // approved scope independently of the executor.
    const binding = await bindApifyRun({
        dependencies,
        claim,
        request,
        operation: freshOperation.operation,
        operationKey,
        inputHash: providerInputHash,
        actorId: PROFILE_ACTOR_ID,
        maxChargeUsd: profileMaximumCharge(usernames.length, dependencies.env),
        requireCurrentProviderRun: !request.paidCouponProfileReplay && !request.paidVertexIncidentRecovery,
    });
    if (resume) {
        if (
            (binding.stored === null && binding.evidenceRun === null)
            || !binding.checkpoint.resumeRunId
        ) {
            throw new Error('FRESH_PROVENANCE_PROFILE_CHECKPOINT_UNPROVEN');
        }
        if (captureSourceProof) await captureSourceProof();
        return resume;
    }

    let stored: AnalysisV2ProfileFetchResume | undefined;
    let providerRunNotSucceeded: StoredAnalysisV2ProviderRun['status'] | null = null;
    await dependencies.getProfilesBatchV2(usernames, {
        requestId: claim.requestId,
        providerRun: binding.checkpoint,
        onProfileStart,
        onProfileResolved,
        persistAttemptOutcomes: async (snapshot: ProfilesBatchV2AttemptSnapshot) => {
            if (snapshot.attempt !== 'fresh_apify' || snapshot.source !== 'apify') {
                throw new Error('FRESH_PROVENANCE_PROFILE_ATTEMPT_DRIFT');
            }
            // The checkpoint RPC accepts only a succeeded run. When every
            // profile failed, read the run first so a timed-out or failed run
            // surfaces as its own outcome instead of a fence mismatch.
            if (snapshot.results.every(result => result.outcome.status !== 'success')) {
                const run = await dependencies.providerRunStore.load({
                    requestId: claim.requestId,
                    jobKey: claim.jobKey,
                    operationKey,
                });
                if (run && run.status !== 'succeeded') {
                    providerRunNotSucceeded = run.status;
                    return;
                }
            }
            stored = await dependencies.profileCheckpointStore.checkpointFreshApify({
                ...identity,
                requestedUsernames: snapshot.requestedUsernames,
                results: checkpointAttemptResults(snapshot.results),
                operationKey,
                providerInputHash,
                freshAdmission: isRevenueCostLedgerRequest(request)
                    ? 'strict_test_entitlement'
                    : 'paid_earlybird',
            });
        },
    });

    if (providerRunNotSucceeded) {
        // A run still in flight resumes on the next attempt; a replaceable one is
        // replaced there. Any other ending (aborted, rejected, or a request that
        // keeps its single run) stops the batch with an explicit code.
        const retryable = PROFILE_RUN_IN_FLIGHT_STATUSES.has(providerRunNotSucceeded)
            || (replacementEligible && REPLACEABLE_PROFILE_RUN_STATUSES.has(providerRunNotSucceeded));
        throw new Error(retryable
            ? 'ANALYSIS_V2_PROFILE_PROVIDER_RUN_RETRYABLE_OUTCOME'
            : 'ANALYSIS_V2_COLLECTION_PROVIDER_RUN_NOT_SUCCEEDED');
    }
    // The write RPC returns the committed, validated checkpoint under the current claim.
    if (!stored || !isDirectApifyProfileResume(stored)) {
        throw new Error('FRESH_PROVENANCE_PROFILE_CHECKPOINT_MISSING');
    }
    if (captureSourceProof) await captureSourceProof();
    return stored;
}

async function completeRetainedBasicProfileBatch(input: {
    dependencies: ResolvedDependencies;
    claim: AnalysisV2CollectionJobClaim;
    request: AnalysisV2CollectionRequestContext;
    usernames: readonly string[];
    resume: AnalysisV2ProfileFetchResume;
}): Promise<AnalysisV2ProfileFetchResume> {
    const { dependencies, claim, request, usernames, resume } = input;
    if (!request.paidBasicProfileShortfall || claim.jobKey !== 'track:profiles:batch:2'
        || resume.fallbackCapturedAt !== null) return resume;

    const missing = resume.frozenUnresolvedUsernames;
    if (usernames.length !== 4 || missing.length !== 2
        || missing[0] !== usernames[0] || missing[1] !== usernames[1]
        || resume.primaryResults.length !== 4
        || resume.primaryResults.some((result, index) => (
            result.outcome.requestedUsername !== usernames[index]
            || result.outcome.status !== (index < 2 ? 'failed' : 'success')
            || (index < 2 && result.outcome.failureCategory !== 'incomplete')
        ))) {
        throw new Error('PAID_BASIC_PROFILE_SHORTFALL_EVIDENCE_DRIFT');
    }

    const canonicalInput = profileFallbackIdentity(missing);
    const operationKey = createAnalysisV2ProviderOperationKey('profile-fallback', canonicalInput);
    const binding = await bindApifyRun({
        dependencies,
        claim,
        request,
        operation: 'profile-fallback',
        operationKey,
        inputHash: createAnalysisV2ProviderInputHash(canonicalInput),
        actorId: PROFILE_ACTOR_ID,
        maxChargeUsd: profileMaximumCharge(missing.length, dependencies.env),
        requireCurrentProviderRun: true,
    });
    let stored: AnalysisV2ProfileFetchResume | undefined;
    await dependencies.getProfilesBatchV2(missing, {
        requestId: claim.requestId,
        providerRun: binding.checkpoint,
        persistAttemptOutcomes: async snapshot => {
            if (snapshot.attempt !== 'fresh_apify' || snapshot.source !== 'apify') {
                throw new Error('FRESH_PROVENANCE_PROFILE_ATTEMPT_DRIFT');
            }
            await requireSucceededRun(dependencies.providerRunStore, { ...claim, operationKey });
            stored = await dependencies.profileCheckpointStore.checkpointFallback({
                ...profileIdentity(claim),
                results: checkpointAttemptResults(snapshot.results),
            });
        },
    });
    if (!stored?.fallbackCapturedAt) {
        throw new Error('PAID_BASIC_PROFILE_SHORTFALL_CHECKPOINT_MISSING');
    }
    return stored;
}

async function durableProfiles(input: {
    dependencies: ResolvedDependencies;
    claim: AnalysisV2CollectionJobClaim;
    request: AnalysisV2CollectionRequestContext;
    usernames: readonly string[];
    onProfileStart?: (username: string) => Promise<void>;
    onProfileResolved?: (profile: InstagramProfile) => Promise<void>;
}): Promise<AnalysisV2ProfileFetchResume> {
    const { dependencies, claim, request, usernames } = input;
    if (currentDevStandardArchive()?.mode === 'replay') {
        if (request.accessMode !== 'test_entitlement' || request.planId !== 'standard') {
            throw new DevStandardArchiveError();
        }
        const batchMatch = claim.jobKey.match(/^track:profiles:batch:([0-9]+)$/);
        const batch = batchMatch ? Number(batchMatch[1]) : null;
        const archived = await readDevStandardArchivedProfiles({
            target: request.targetUsername, jobKey: claim.jobKey, batch, usernames,
        });
        return dependencies.profileCheckpointStore.checkpointFreshApify({
            ...profileIdentity(claim),
            requestedUsernames: usernames,
            results: archived.results,
            operationKey: archived.providerOperationKey,
            providerInputHash: archived.providerInputHash,
            freshAdmission: 'paid_earlybird',
        });
    }
    if (
        isRevenueCostLedgerRequest(request)
        || (!isBetaFreePoolRequest(request) && !isAuthorizedTestOperationRequest(request))
    ) {
        return durableFreshApifyProfiles(input);
    }
    // Beta free-pool and non-revenue authorized test requests (such as Plus) used the
    // retired self-hosted primary. The direct Apify checkpoint RPCs do not admit them,
    // so their profile batches stop here instead of starting provider work.
    throw new Error('ANALYSIS_V2_LEGACY_PROFILE_ROUTE_CONFIG_ERROR');
}

/**
 * One at-most-once repair pass over a scoped paid recovery profile batch that is still short
 * of the 90% gate. Authorized revenue tests enter only to fail closed when a repair would be
 * needed. The repair runs only over the still-failed
 * frozen-unresolved subset, checkpoints those outcomes as the third `repair` attempt, and returns
 * the merged resume for the gate to re-evaluate.
 */
async function repairProfileBatch(input: {
    dependencies: ResolvedDependencies;
    claim: AnalysisV2CollectionJobClaim;
    request: AnalysisV2CollectionRequestContext;
    usernames: readonly string[];
    resume: AnalysisV2ProfileFetchResume;
}): Promise<AnalysisV2ProfileFetchResume> {
    const { dependencies, claim, request, usernames, resume } = input;
    const scopedFinalRepair = request.paidBasicProfileFinalRepair === true;
    const retained = retainedAbortedProfileContract(request);
    // The retained 29 of 30 meet the existing gate. Even on checkpoint drift,
    // this paid scope cannot start a repair for the single omitted candidate.
    if (retained?.missing === 1) return resume;
    // The 12-hour paid Earlybird launch intentionally has no profile repair
    // admission.  The direct fresh batch remains durable and the shared
    // completeness gate fails closed until an operator retry/recovery policy
    // is introduced. Authorized revenue test requests keep their previous
    // behavior below: a shortfall with repair candidates stops with
    // FRESH_PROVENANCE_PROFILE_REPAIR_UNAUTHORIZED. Beta and other test
    // requests stop in durableProfiles and never reach a profile batch.
    if (!scopedFinalRepair && !retained && !isRevenueCostLedgerRequest(request)) {
        return resume;
    }
    // A completed repair is terminal for the batch, so a retried job never starts a second
    // paid repair run.
    if (resume.repairCapturedAt !== null) return resume;
    // Repair is triggered by the single shared 90% predicate only: if the merged primary+fallback
    // evidence already clears the gate there is nothing to repair and nothing to spend.
    if (evaluateProfileBatchCompleteness(finalCheckpointResults(resume), usernames).satisfied) {
        return resume;
    }
    // The still-failed frozen-unresolved subset. `unavailable` is never admitted, so a shortfall
    // made entirely of settled-unavailable accounts yields an empty set and no run.
    const repairUsernames = deriveRepairUsernames(resume);
    if (scopedFinalRepair && (
        !request.paidBasicProfileShortfall || claim.jobKey !== 'track:profiles:batch:2'
        || usernames.length !== 4 || repairUsernames.length !== 1
        || resume.fallbackCapturedAt === null || resume.fallbackResults.length !== 2
        || !resume.fallbackResults.some(({ outcome }) => outcome.requestedUsername === repairUsernames[0]
            && outcome.status === 'failed' && outcome.failureCategory === 'incomplete')
    )) throw new Error('PAID_BASIC_PROFILE_FINAL_REPAIR_EVIDENCE_DRIFT');
    if (retained && (
        claim.jobKey !== retained.jobKey || usernames.length !== retained.collected + retained.missing
        || repairUsernames.length !== retained.missing
        || resume.primaryResults.filter(({ outcome }) => outcome.status === 'success').length !== retained.collected
        || resume.fallbackCapturedAt === null || resume.fallbackResults.length !== retained.missing
        || resume.fallbackResults.some(({ outcome }, index) => outcome.requestedUsername !== repairUsernames[index]
            || outcome.status !== 'failed' || outcome.failureCategory !== 'incomplete' || outcome.requestCount !== 0)
    )) throw new Error('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
    if (repairUsernames.length === 0) return resume;
    if (isRevenueCostLedgerRequest(request)) {
        // The applied provider-cost SQL intentionally has no authorized fresh
        // profile-repair source mapping. Do not widen it implicitly here.
        throw new Error('FRESH_PROVENANCE_PROFILE_REPAIR_UNAUTHORIZED');
    }

    const identity = profileIdentity(claim);
    const actorBuild = request.paidBasicProfileBuildRecovery || retained
        ? PAID_RETAINED_PROFILE_RECOVERY_BUILD : undefined;
    const settledRepair = request.paidStandard235047RearmedProfile === 'settled_repair';
    const residualRepair = request.paidStandard235008RearmedProfile === 'residual_repair';
    let retainedResults: readonly ProfileAttemptResult[] = [];
    if (settledRepair || residualRepair) {
        const previousInput = profileRepairIdentity(repairUsernames, actorBuild);
        const outcomes = await dependencies.loadRetainedAbortedProfile({
            claim, usernames: repairUsernames, collectedCount: residualRepair ? 5 : repairUsernames.length,
            operationKey: createAnalysisV2ProviderOperationKey('profile-repair', previousInput),
            providerInputHash: createAnalysisV2ProviderInputHash(previousInput), env: dependencies.env,
            rearmedProfile: residualRepair ? 'residual_repair' : 'settled_repair',
        });
        if (settledRepair) {
            return dependencies.profileCheckpointStore.checkpointRepair({
                ...identity,
                results: checkpointAttemptResults(outcomes).map(row => ({
                    ...row, outcome: { ...row.outcome, requestCount: 0 },
                })),
            });
        }
        if (outcomes.length !== 26 || outcomes.some(({ outcome }, index) =>
            outcome.requestedUsername !== repairUsernames[index]
            || (outcome.status !== 'success' && !(outcome.status === 'failed' && outcome.failureCategory === 'incomplete')))) {
            throw new Error('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
        }
        retainedResults = outcomes.filter(row => 'profile' in row)
            .map(row => ({
                ...row, outcome: { ...row.outcome, requestCount: 0 },
            }));
        if (retainedResults.length !== 5) throw new Error('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
    }
    const retainedNames = new Set(retainedResults.map(({ outcome }) => outcome.requestedUsername));
    const repairTargets = repairUsernames.filter(name => !retainedNames.has(name));
    const canonicalInput = profileRepairIdentity(repairTargets, actorBuild);
    const operationKey = createAnalysisV2ProviderOperationKey('profile-repair', canonicalInput);
    const providerInputHash = createAnalysisV2ProviderInputHash(canonicalInput);
    const mutableProviderRun: ProviderRunCheckpoint = {};
    const binding = await bindApifyRun({
        dependencies,
        claim,
        request,
        // Legacy seven-key policies intentionally alias this through the resolver; beta's frozen
        // eight-key map gets its own slot and reservation family.
        operation: 'profile-repair',
        operationKey,
        inputHash: providerInputHash,
        actorId: REPLACEMENT_PROFILE_ACTOR.actorId,
        maxChargeUsd: profileRepairMaximumCharge(repairTargets.length),
        requireCurrentProviderRun: scopedFinalRepair || retained !== null,
    });
    Object.assign(mutableProviderRun, binding.checkpoint);
    const credentialSlot = binding.checkpoint.credentialSlot;
    if (!credentialSlot) throw new Error('ANALYSIS_V2_PROFILE_REPAIR_SLOT_UNRESOLVED');

    // The adapter throws on a RESTRICTED-pin failure or a still-pending run, so the checkpoint
    // write below is reached only with a durable, terminal outcome set — never sealing a barrier
    // as synthetic failures.
    let outcomes: Awaited<ReturnType<typeof dependencies.runProfileRepair>>;
    try {
        outcomes = await dependencies.runProfileRepair({
            usernames: repairTargets,
            credentialSlot,
            providerRunCheckpoint: mutableProviderRun,
            env: dependencies.env,
            ...(actorBuild ? { actorBuild } : {}),
            ...(retained ? { retainedProfileRepairCount: residualRepair ? 21 : retained.missing } : {}),
        });
    } catch (error) {
        if (binding.evidenceRun) throw adoptionDatasetUnavailable(error);
        throw error;
    }
    if (scopedFinalRepair || retained) {
        await requireSucceededRun(dependencies.providerRunStore, { ...claim, operationKey });
    }
    if (residualRepair) {
        const byUsername = new Map([...retainedResults, ...outcomes].map(row => [row.outcome.requestedUsername, row]));
        if (outcomes.length !== 21 || byUsername.size !== 26 || repairUsernames.some(name => !byUsername.has(name))) {
            throw new Error('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
        }
        return dependencies.profileCheckpointStore.checkpointRepair({
            ...identity, results: checkpointAttemptResults(repairUsernames.map(name => byUsername.get(name)!)),
        });
    }
    return dependencies.profileCheckpointStore.checkpointRepair({
        ...identity,
        results: checkpointAttemptResults(outcomes),
    });
}

function durableSuccessfulProfiles(
    resume: AnalysisV2ProfileFetchResume,
    requestedUsernames: readonly string[]
): AnalysisV2CheckpointProfile[] {
    const final = durableTerminalProfileResults(resume, requestedUsernames);
    if (final.some(result => result.outcome.status !== 'success' || !('profile' in result))) {
        throw new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
    }
    return final.map(result => {
        if (!('profile' in result)) throw new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
        return result.profile;
    });
}

export function evaluateProfileBatchCompleteness(
    final: readonly AnalysisV2CheckpointResult[],
    requestedUsernames: readonly string[]
): {
    satisfied: boolean;
    /** Every account has an outcome and each failure is one the 10% allowance covers. */
    tolerable: boolean;
    failedUsernames: readonly string[];
    allowedFailures: number;
} {
    const failed = final.filter(result => result.outcome.status === 'failed');
    const allowedFailures = requestedUsernames.length - Math.ceil(0.9 * requestedUsernames.length);
    const tolerable = final.length === requestedUsernames.length
        // A malformed external profile row is never used as evidence.  It is safe to
        // classify that one candidate as unavailable, subject to the same 90% coverage
        // floor as an omitted row; retryable transport/auth failures remain terminal.
        && failed.every(result => (
            result.outcome.failureCategory === 'incomplete'
            || result.outcome.failureCategory === 'schema'
        ));
    return {
        satisfied: tolerable && failed.length <= allowedFailures,
        tolerable,
        failedUsernames: failed.map(result => result.outcome.requestedUsername),
        allowedFailures,
    };
}

function durableTerminalProfileResults(
    resume: AnalysisV2ProfileFetchResume,
    requestedUsernames: readonly string[],
    allowSettledSingleOmission = false,
    orderWithinLimit: boolean | null = null,
): AnalysisV2CheckpointResult[] {
    if (
        resume.requestedUsernames.length !== requestedUsernames.length
        || resume.requestedUsernames.some((username, index) => username !== requestedUsernames[index])
    ) {
        throw new Error('ANALYSIS_V2_PROFILE_BATCH_IDENTITY_DRIFT');
    }
    const final = finalCheckpointResults(resume);
    const coverage = evaluateProfileBatchCompleteness(final, requestedUsernames);
    const repaired = resume.repairResults[0]?.outcome;
    // The exact recovery scope already proved 63 of 64 collected profiles.
    // Keep its one settled omission in the batch as unavailable to analysis.
    const settledSingleOmission = allowSettledSingleOmission
        && requestedUsernames.length === 4
        && final.length === requestedUsernames.length
        && final.filter(result => result.outcome.status === 'success').length === 3
        && coverage.failedUsernames.length === 1
        && resume.repairResults.length === 1
        && repaired?.source === 'apify'
        && repaired.status === 'failed'
        && repaired.failureCategory === 'incomplete'
        && repaired.requestedUsername === coverage.failedUsernames[0];
    // Unreadable accounts cluster, so the 10% allowance is counted over the whole order when the
    // store can count it; a small last batch no longer stops an order that is almost complete.
    const satisfied = orderWithinLimit === null
        ? coverage.satisfied
        : coverage.tolerable && orderWithinLimit;
    if (!satisfied && !settledSingleOmission) {
        throw new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
    }
    return final;
}

function profileBatchResultHash(
    requestedUsernames: readonly string[],
    results: readonly AnalysisV2CheckpointResult[]
): string {
    return sha256([
        'analysis-v2-profile-batch-result-v1',
        ...requestedUsernames.map((username, index) => [
            index + 1,
            lengthPrefixed(username),
            lengthPrefixed(JSON.stringify(results[index])),
        ].join('|')),
    ].join('\n'));
}

function interactionContext(
    checkpoint: ProviderRunCheckpoint,
    startCancellationSignal: AbortSignal
): ProviderCallContext {
    return { ...checkpoint, startCancellationSignal, recordUsage: () => undefined };
}

async function restorePaidStandardTargetProfile(
    dependencies: ResolvedDependencies,
    claim: AnalysisV2CollectionJobClaim,
    request: AnalysisV2CollectionRequestContext,
): Promise<AnalysisV2ProfileFetchResume> {
    const identity = profileIdentity(claim);
    const target = request.targetUsername;
    const usernames = [target];
    const resume = await dependencies.profileCheckpointStore.load(identity);
    const primary = resume?.primaryResults[0]?.outcome;
    if (!resume || resume.requestedUsernames.length !== 1 || resume.requestedUsernames[0] !== target
        || resume.frozenUnresolvedUsernames.length !== 1 || resume.frozenUnresolvedUsernames[0] !== target
        || resume.repairCapturedAt !== null || resume.primaryResults.length !== 1
        || primary?.status !== 'failed' || primary.source !== 'apify' || primary.failureCategory !== 'incomplete') {
        throw new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
    }
    const validTarget = (outcome: AnalysisV2CheckpointResult | ProfileAttemptResult | undefined): boolean => {
        const profile = outcome && 'profile' in outcome ? outcome.profile : undefined;
        return outcome?.outcome.status === 'success' && outcome.outcome.source === 'apify'
            && outcome.outcome.requestedUsername === target && profile?.username.toLowerCase() === target
            && profile.isPrivate === false && profile.postsCount === 2 && profile.latestPosts?.length === 2
            && new Set(profile.latestPosts.map(post => post.id)).size === 2
            && selectRecentInteractionPosts([...profile.latestPosts], 2).length === 2;
    };
    if (resume.fallbackCapturedAt !== null) {
        if (resume.fallbackResults.length !== 1
            || !validTarget(resume.fallbackResults[0])) {
            throw new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
        }
        return resume;
    }

    const originalInput = freshProfileOperation({ claim, request, usernames }).canonicalInput;
    const originalRun = await requireSucceededRun(dependencies.providerRunStore, {
        ...claim, operationKey: createAnalysisV2ProviderOperationKey('target-profile', originalInput),
    });
    if (originalRun.inputHash !== createAnalysisV2ProviderInputHash(originalInput)
        || originalRun.logicalProvider !== 'apify' || originalRun.actorId !== PROFILE_ACTOR_ID
        || originalRun.credentialSlot !== 'secondary') {
        throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
    }
    const missing = request.paidStandardSungMissingPost;
    if (missing) {
        if (request.paidStandardSungTargetRecovery !== 'repair' || missing.shortcodeSha === missing.retainedShortcodeSha
            || sha256(missing.shortcode) !== missing.shortcodeSha) {
            throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
        }
        // Only the pinned Details actor explicitly restricted its retained resources.
        const retainedInput = profileRepairIdentity(usernames, PAID_RETAINED_PROFILE_RECOVERY_BUILD);
        const retainedRun = await requireSucceededRun(dependencies.providerRunStore, {
            ...claim, operationKey: createAnalysisV2ProviderOperationKey('profile-repair', retainedInput),
        });
        if (!isReconciledSucceededRun(retainedRun) || retainedRun.logicalProvider !== 'apify'
            || retainedRun.actorId !== REPLACEMENT_PROFILE_ACTOR.actorId || retainedRun.credentialSlot !== 'secondary'
            || retainedRun.inputHash !== createAnalysisV2ProviderInputHash(retainedInput)
            || retainedRun.maxChargeUsd !== profileRepairMaximumCharge(1) || retainedRun.actualUsageUsd !== 0.0019) {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
        }
        const retained = await dependencies.readPaidTargetSinglePostProfile({
            target, retainedRunId: retainedRun.runId, env: dependencies.env,
        });
        const first = retained.latestPosts?.[0];
        if (retained.username.toLowerCase() !== target || retained.isPrivate || retained.postsCount !== 2
            || retained.latestPosts?.length !== 1 || !first?.shortCode
            || sha256(first.shortCode) !== missing.retainedShortcodeSha) {
            throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
        }
        const canonical = canonicalProviderInput([
            'paid-standard-2040-single-target-post-v1', PAID_TARGET_POST_ACTOR, PAID_TARGET_POST_BUILD,
            target, missing.kind, missing.shortcodeSha,
        ]);
        const operationKey = createAnalysisV2ProviderOperationKey('profile-repair', canonical);
        const key = { ...claim, operationKey };
        const binding = await bindApifyRun({
            dependencies, claim, request, operation: 'profile-repair', operationKey,
            inputHash: createAnalysisV2ProviderInputHash(canonical), actorId: PAID_TARGET_POST_ACTOR,
            maxChargeUsd: PAID_TARGET_POST_CAP, requireCurrentProviderRun: true,
        });
        const startedAt = Date.now();
        const post = await dependencies.runPaidTargetSinglePost({
            target, reference: missing, checkpoint: binding.checkpoint, env: dependencies.env,
        });
        const proof = await requireSucceededRun(dependencies.providerRunStore, key);
        if (proof.inputHash !== createAnalysisV2ProviderInputHash(canonical)
            || proof.logicalProvider !== 'apify' || proof.actorId !== PAID_TARGET_POST_ACTOR
            || proof.credentialSlot !== 'secondary' || proof.maxChargeUsd !== PAID_TARGET_POST_CAP
            || (binding.checkpoint.resumeRunId && binding.checkpoint.resumeRunId !== proof.runId)
            || (proof.actualUsageUsd !== null && (!Number.isFinite(proof.actualUsageUsd)
                || proof.actualUsageUsd < 0 || proof.actualUsageUsd > PAID_TARGET_POST_CAP))
            || first.id === post.id || post.shortCode !== missing.shortcode) {
            throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
        }
        if (!isReconciledSucceededRun(proof)) {
            throw new AnalysisV2ProviderRunReconciliationNotReadyError();
        }
        const merged = successfulProfileAttempt({
            requestedUsername: target, source: 'apify', requestCount: 1, latencyMs: Date.now() - startedAt,
            profile: { ...retained, latestPosts: [first, post], returnedPostCount: 2 },
        });
        if (!validTarget(merged)) throw new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
        return dependencies.profileCheckpointStore.checkpointFallback({
            ...identity, results: checkpointAttemptResults([merged]),
        });
    }

    // Read the original run without cost callbacks. Its existing ledger owner is untouched.
    const retained = await dependencies.getProfilesBatchV2(usernames, {
        requestId: claim.requestId,
        providerRun: {
            resumeRunId: originalRun.runId,
            logicalProvider: 'apify',
            actorId: originalRun.actorId,
            credentialSlot: originalRun.credentialSlot,
            maxChargeUsd: originalRun.maxChargeUsd,
        },
        persistAttemptOutcomes: async () => {},
    });
    const original = retained.results[0];
    if (retained.results.length === 1 && validTarget(original)) {
        return dependencies.profileCheckpointStore.checkpointFallback({
            ...identity, results: [{ ...original, outcome: { ...original.outcome, requestCount: 0 } }],
        });
    }
    if (request.paidStandardSungTargetRecovery !== 'repair' || retained.results.length !== 1
        || original?.outcome.status !== 'failed' || original.outcome.failureCategory !== 'incomplete'
        || original.outcome.requestedUsername !== target || original.outcome.source !== 'apify') {
        throw new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
    }

    const canonicalInput = profileRepairIdentity(usernames, PAID_RETAINED_PROFILE_RECOVERY_BUILD);
    const operationKey = createAnalysisV2ProviderOperationKey('profile-repair', canonicalInput);
    const binding = await bindApifyRun({
        dependencies, claim, request, operation: 'profile-repair', operationKey,
        inputHash: createAnalysisV2ProviderInputHash(canonicalInput), actorId: REPLACEMENT_PROFILE_ACTOR.actorId,
        maxChargeUsd: profileRepairMaximumCharge(1), requireCurrentProviderRun: true,
    });
    if (binding.checkpoint.credentialSlot !== 'secondary') {
        throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
    }
    const repaired = await dependencies.runProfileRepair({
        usernames, credentialSlot: 'secondary', providerRunCheckpoint: binding.checkpoint,
        env: dependencies.env, actorBuild: PAID_RETAINED_PROFILE_RECOVERY_BUILD,
    });
    if (repaired.length !== 1 || !validTarget(repaired[0])) {
        throw new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
    }
    await requireSucceededRun(dependencies.providerRunStore, { ...claim, operationKey });
    return dependencies.profileCheckpointStore.checkpointFallback({
        ...identity, results: checkpointAttemptResults(repaired),
    });
}

function targetProfilePosts(profile: AnalysisV2CheckpointProfile): InstagramPost[] {
    const posts = profile.latestPosts ?? [];
    if (posts.length === 0 && profile.postsCount > 0) {
        throw new Error('ANALYSIS_V2_TARGET_POST_SNAPSHOT_INCOMPLETE');
    }
    return posts as InstagramPost[];
}

function canonicalTargetInteractionInput(
    kind: 'likers' | 'comments',
    targetUsername: string,
    limitPerPost: number,
    postUrls: readonly string[],
): string {
    return canonicalProviderInput([`target-${kind}-v2`, targetUsername, String(limitPerPost), ...postUrls]);
}

async function collectedTargetSource(input: {
    dependencies: ResolvedDependencies;
    claim: AnalysisV2CollectionJobClaim;
    request: AnalysisV2CollectionRequestContext;
    targetUsername: string;
    kind: 'likers' | 'comments';
    posts: readonly InstagramPost[];
    startCancellationSignal: AbortSignal;
}) {
    const limitPerPost = input.kind === 'likers' ? TARGET_LIKER_LIMIT : TARGET_COMMENT_LIMIT;
    const postUrls = input.posts.map(instagramPostUrl);
    const apifyCanonicalInput = canonicalTargetInteractionInput(
        input.kind, input.targetUsername, limitPerPost, postUrls,
    );
    const operation = input.kind === 'likers' ? 'target-likers' : 'target-comments';
    const executeApify = async () => {
        const operationKey = createAnalysisV2ProviderOperationKey(
            operation,
            apifyCanonicalInput
        );
        const inputHash = createAnalysisV2ProviderInputHash(apifyCanonicalInput);
        const binding = await bindApifyRun({
            dependencies: input.dependencies,
            claim: input.claim,
            request: input.request,
            operation,
            operationKey,
            inputHash,
            actorId: input.kind === 'likers' ? APIFY_LIKERS_ACTOR_ID : APIFY_COMMENTS_ACTOR_ID,
            maxChargeUsd: interactionMaximumCharge(
                input.kind,
                postUrls.length,
                limitPerPost,
                input.dependencies.env
            ),
        });
        let rows: Awaited<ReturnType<ApifyInteractionAdapter['getPostLikers']>>
            | Awaited<ReturnType<ApifyInteractionAdapter['getPostComments']>>;
        try {
            rows = input.kind === 'likers'
                ? await input.dependencies.interactionAdapter.getPostLikers(
                    postUrls,
                    limitPerPost,
                    interactionContext(binding.checkpoint, input.startCancellationSignal)
                )
                : await input.dependencies.interactionAdapter.getPostComments(
                    postUrls,
                    limitPerPost,
                    interactionContext(binding.checkpoint, input.startCancellationSignal)
                );
        } catch (error) {
            if (binding.evidenceRun) throw adoptionDatasetUnavailable(error);
            throw error;
        }
        const run = binding.evidenceRun ?? await requireSucceededRun(
            input.dependencies.providerRunStore,
            {
                requestId: input.claim.requestId,
                jobKey: input.claim.jobKey,
                operationKey,
            }
        );
        return {
            rows,
            provider: 'apify' as const,
            providerRunId: run.runId,
            providerCredentialSlot: run.credentialSlot,
            operationKey,
            inputHash,
        };
    };
    return executeApify();
}

export function createAnalysisV2TargetEvidenceExecutor(
    input: AnalysisV2CollectionExecutorDependencies = {}
): AnalysisV2StageExecutor<'target_evidence'> {
    const dependencies = deps(input);
    return async (context) => {
        const claim = collectionClaim(context);
        const request = await dependencies.requestContextStore.load(claim);
        assertFreshRevenueCollectionRuntime(request, dependencies);
        assertScopeMatchesState(request, context.state);
        if (request.paidBasicRetainedRelationships === 'blocked') {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
        }
        const targetRecovery = request.paidStandardSungTargetRecovery;
        if (targetRecovery === 'blocked' || targetRecovery === 'waiting_target' || targetRecovery === 'relationships') {
            throw new Error('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
        }
        const targetResume = targetRecovery
            ? await restorePaidStandardTargetProfile(dependencies, claim, request)
            : await durableProfiles({ dependencies, claim, request, usernames: [request.targetUsername] });
        // A settled miss on the target's own profile (no row or a malformed row) no
        // longer stops the order: the analysis proceeds with no target interactions.
        // Transient failures still stop here, and recovery-pinned orders keep their
        // exact contracts.
        if (!targetRecovery && !request.paidBasicRetainedRelationships
            && isSettledUnavailableTargetProfile(targetResume, request.targetUsername)
            && !currentDevStandardArchive()) {
            const proofHash = sha256([
                'analysis-v2-target-profile-unavailable-v1',
                request.targetUsername,
                profileBatchResultHash([request.targetUsername], finalCheckpointResults(targetResume)),
            ].join('\n'));
            return checkpointTargetEvidenceResult(dependencies, claim, request, {
                likerSource: { status: 'not_applicable', inputHash: proofHash },
                commentSource: { status: 'not_applicable', inputHash: proofHash },
                rows: [],
            });
        }
        const [targetProfile] = durableSuccessfulProfiles(targetResume, [request.targetUsername]);
        if (!targetProfile || targetProfile.isPrivate) {
            throw new Error('ANALYSIS_V2_TARGET_PROFILE_UNAVAILABLE');
        }
        if (request.paidBasicRetainedRelationships
            && (targetProfile.postsCount !== 0 || targetProfile.followersCount !== 380
                || targetProfile.followingCount !== 378 || (targetProfile.latestPosts?.length ?? 0) !== 0)) {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        const posts = targetProfilePosts(targetProfile);
        const likerPosts = selectRecentInteractionPosts([...posts], TARGET_LIKER_POST_LIMIT);
        const commentPosts = selectRecentInteractionPosts([...posts], TARGET_COMMENT_POST_LIMIT);
        if ((likerPosts.length === 0 || commentPosts.length === 0) && posts.length > 0) {
            throw new Error('ANALYSIS_V2_TARGET_POST_IDENTITY_INCOMPLETE');
        }

        const archive = currentDevStandardArchive();
        if (archive?.mode === 'capture') {
            const storedTarget = finalCheckpointResults(targetResume).find(result =>
                result.outcome.requestedUsername === request.targetUsername && result.outcome.status === 'success',
            );
            if (!storedTarget || !('profile' in storedTarget)) return archive.fail();
            await archive.capture('formal-target-profile-v2', [request.targetUsername], {
                outcome: storedTarget.outcome,
                profile: projectDevStandardArchiveProfile(targetProfile),
            });
        }

        const likerPostUrls = likerPosts.map(instagramPostUrl);
        const commentPostUrls = commentPosts.map(instagramPostUrl);
        const archiveEvidenceKey = [
            request.targetUsername, request.excludedUsername,
            TARGET_LIKER_LIMIT, likerPostUrls.length, ...likerPostUrls,
            TARGET_COMMENT_LIMIT, commentPostUrls.length, ...commentPostUrls,
        ];
        const noPostsProof = sha256([
            'analysis-v2-target-not-applicable-v1',
            request.targetUsername,
            String(targetProfile.postsCount),
            lengthPrefixed(JSON.stringify(targetProfile.latestPosts ?? [])),
        ].join('\n'));
        let likerSource: AnalysisV2TargetEvidenceSourceInput;
        let commentSource: AnalysisV2TargetEvidenceSourceInput;
        let likerRows: Awaited<ReturnType<ApifyInteractionAdapter['getPostLikers']>> = [];
        let commentRows: Awaited<ReturnType<ApifyInteractionAdapter['getPostComments']>> = [];
        let archivedEvidence: AnalysisV2TargetEvidenceRowInput[] | undefined;
        if (archive?.mode === 'replay') {
            if (request.accessMode !== 'test_entitlement' || request.planId !== 'standard') return archive.fail();
            const liker = canonicalTargetInteractionInput('likers', request.targetUsername, TARGET_LIKER_LIMIT, likerPostUrls);
            const commenter = canonicalTargetInteractionInput('comments', request.targetUsername, TARGET_COMMENT_LIMIT, commentPostUrls);
            const replayed = await readDevStandardArchivedTargetEvidence({
                claim, key: archiveEvidenceKey,
                likerHash: posts.length === 0 ? noPostsProof : createAnalysisV2ProviderInputHash(liker),
                commenterHash: posts.length === 0 ? noPostsProof : createAnalysisV2ProviderInputHash(commenter),
                likerOperationKey: posts.length === 0 ? null : createAnalysisV2ProviderOperationKey('target-likers', liker),
                commenterOperationKey: posts.length === 0 ? null : createAnalysisV2ProviderOperationKey('target-comments', commenter),
            });
            likerSource = replayed.likerSource;
            commentSource = replayed.commentSource;
            archivedEvidence = replayed.rows;
        } else if (posts.length === 0) {
            const proofHash = noPostsProof;
            likerSource = { status: 'not_applicable', inputHash: proofHash };
            commentSource = { status: 'not_applicable', inputHash: proofHash };
        } else {
            const [likers, comments] = await awaitSettledBranches([
                signal => collectedTargetSource({
                    dependencies,
                    claim,
                    request,
                    targetUsername: request.targetUsername,
                    kind: 'likers',
                    posts: likerPosts,
                    startCancellationSignal: signal,
                }),
                signal => collectedTargetSource({
                    dependencies,
                    claim,
                    request,
                    targetUsername: request.targetUsername,
                    kind: 'comments',
                    posts: commentPosts,
                    startCancellationSignal: signal,
                }),
            ] as const);
            likerRows = likers.rows as ApifyPostLiker[];
            commentRows = comments.rows as ApifyPostComment[];

            const raw = extractRawTargetInteractions({
                targetPosts: posts,
                likers: likerRows,
                comments: commentRows,
                excludedUsernames: [
                    request.targetUsername,
                    ...(request.excludedUsername ? [request.excludedUsername] : []),
                ],
            });
            likerSource = {
                status: 'collected',
                inputHash: likers.inputHash,
                provider: likers.provider,
                providerRunId: likers.providerRunId,
                providerOperationKey: likers.operationKey,
                providerCredentialSlot: likers.providerCredentialSlot,
                coverage: raw.likerCoverage,
            };
            commentSource = {
                status: 'collected',
                inputHash: comments.inputHash,
                provider: comments.provider,
                providerRunId: comments.providerRunId,
                providerOperationKey: comments.operationKey,
                providerCredentialSlot: comments.providerCredentialSlot,
                coverage: raw.commentCoverage,
            };
        }

        const raw = extractRawTargetInteractions({
            targetPosts: posts,
            likers: likerRows,
            comments: commentRows,
            excludedUsernames: [
                request.targetUsername,
                ...(request.excludedUsername ? [request.excludedUsername] : []),
            ],
        });
        const result = await checkpointTargetEvidenceResult(dependencies, claim, request, {
            likerSource,
            commentSource,
            rows: archivedEvidence ?? raw.evidence,
        });
        if (archive?.mode === 'capture') {
            // Source references point to the original receipts. Archived input
            // never carries a credential slot or copies a provider ledger row.
            const archivedSource = (source: AnalysisV2TargetEvidenceSourceInput) => ({
                status: source.status,
                inputHash: source.inputHash,
                provider: source.status === 'collected' ? source.provider : null,
                providerRunId: source.status === 'collected' ? source.providerRunId : null,
                providerOperationKey: source.status === 'collected' ? source.providerOperationKey : null,
                coverage: source.status === 'collected' ? source.coverage : [],
            });
            await archive.capture('target-evidence-v1', archiveEvidenceKey, {
                likerSource: archivedSource(likerSource),
                commentSource: archivedSource(commentSource),
                rows: canonicalizeAnalysisV2TargetEvidenceRows({
                    rows: raw.evidence,
                    targetUsername: request.targetUsername,
                    excludedUsername: request.excludedUsername,
                }).map(projectDevStandardArchiveTargetEvidence),
            });
        }
        return result;
    };
}

function isSettledUnavailableTargetProfile(
    resume: AnalysisV2ProfileFetchResume,
    targetUsername: string,
): boolean {
    if (resume.requestedUsernames.length !== 1 || resume.requestedUsernames[0] !== targetUsername) {
        return false;
    }
    const final = finalCheckpointResults(resume);
    const outcome = final[0]?.outcome;
    return final.length === 1
        && outcome?.requestedUsername === targetUsername
        && (outcome.status === 'unavailable' || (
            outcome.status === 'failed'
            && (outcome.failureCategory === 'incomplete' || outcome.failureCategory === 'schema')
        ));
}

async function checkpointTargetEvidenceResult(
    dependencies: ResolvedDependencies,
    claim: AnalysisV2CollectionJobClaim,
    request: AnalysisV2CollectionRequestContext,
    evidence: {
        likerSource: AnalysisV2TargetEvidenceSourceInput;
        commentSource: AnalysisV2TargetEvidenceSourceInput;
        rows: readonly AnalysisV2TargetEvidenceRowInput[];
    },
) {
    const inputHash = sha256([
        'analysis-v2-target-evidence-checkpoint-v1',
        request.targetUsername,
        request.excludedUsername ?? '',
        evidence.likerSource.inputHash,
        evidence.commentSource.inputHash,
    ].join('\n'));
    const manifest = await dependencies.evidenceStore.checkpointTargetEvidence({
        ...claim,
        targetUsername: request.targetUsername,
        excludedUsername: request.excludedUsername,
        inputHash,
        likerSource: evidence.likerSource,
        commentSource: evidence.commentSource,
        rows: evidence.rows,
    });
    return Object.freeze({
        checkpoint: Object.freeze({
            kind: 'target_evidence' as const,
            manifest: Object.freeze({
                revision: manifest.revision,
                resultHash: manifest.resultHash,
                interactorCount: manifest.interactorCount,
            }),
        }),
    });
}

export function createAnalysisV2ProfileFetchExecutor(
    input: AnalysisV2CollectionExecutorDependencies = {}
): AnalysisV2StageExecutor<'profile_fetch'> {
    const dependencies = deps(input);
    return async (context) => {
        const claim = collectionClaim(context);
        const request = await dependencies.requestContextStore.load(claim);
        assertFreshRevenueCollectionRuntime(request, dependencies);
        assertScopeMatchesState(request, context.state);
        if (context.job.batch === null || context.job.batch < 0) {
            throw new Error('ANALYSIS_V2_PROFILE_BATCH_MISMATCH');
        }
        const offset = context.job.batch * ANALYSIS_V2_PROFILE_BATCH_LIMIT;
        const routedRequest = isRevenueGenderRoutingRequest(request);
        const loadBatchUsernames = dependencies.evidenceStore.loadProfileBatchUsernames;
        let usernames: readonly string[];
        if (!routedRequest && loadBatchUsernames) {
            usernames = await loadBatchUsernames(claim);
        } else {
            const staging = await dependencies.evidenceStore.loadRelationshipStaging({
                requestId: claim.requestId,
                jobKey: 'track:relationships:collect',
            });
            if (!staging) throw new Error('ANALYSIS_V2_RELATIONSHIP_STAGING_MISSING');
            usernames = staging.detailedPublicUsernames.slice(offset, offset + ANALYSIS_V2_PROFILE_BATCH_LIMIT);
            if (routedRequest) {
                const relationship = context.state.relationships;
                if (!relationship) {
                    throw new Error('ANALYSIS_V2_GENDER_ROUTING_MANIFEST_MISSING');
                }
                const cap = GENDER_ROUTING_CAPS[request.planId];
                const publicMutualRows = staging.mutualRows
                    .filter(row => !row.isPrivate)
                    .sort((left, right) => left.mutualOrdinal - right.mutualOrdinal);
                if (
                    publicMutualRows.length !== relationship.publicCount
                    || publicMutualRows.length > cap.population
                    || new Set(publicMutualRows.map(row => row.mutualOrdinal)).size !== publicMutualRows.length
                ) throw new Error('ANALYSIS_V2_GENDER_ROUTING_POPULATION_DRIFT');
                const selectedRows = await dependencies.genderRoutingManifestStore.loadSelectedUsernames({
                    requestId: claim.requestId,
                    relationshipCheckpointId: relationship.resultHash,
                    policyVersion: 'gender-routing-v1',
                    planId: request.planId,
                });
                const publicByOrdinal = new Map(publicMutualRows.map(row => [row.mutualOrdinal, row]));
                if (
                    selectedRows.length !== relationship.detailedSelectedPublicCount
                    || selectedRows.length > cap.detailed
                    || selectedRows.some((row, index) => (
                        row.ordinal !== index + 1
                        || row.candidateKey !== `mutual:${row.mutualOrdinal}`
                        || publicByOrdinal.get(row.mutualOrdinal)?.username !== row.username
                    ))
                    || relationship.profileBatches.reduce((total, batch) => total + batch.itemCount, 0)
                        !== selectedRows.length
                ) throw new Error('ANALYSIS_V2_GENDER_ROUTING_SELECTION_DRIFT');
                usernames = selectedRows.slice(offset, offset + ANALYSIS_V2_PROFILE_BATCH_LIMIT).map(row => row.username);
            }
        }
        const topology = context.state.relationships?.profileBatches.find(
            batch => batch.batch === context.job.batch
        );
        if (
            usernames.length === 0
            || !topology
            || topology.itemCount !== usernames.length
            || topology.inputHash !== topologyInputHash('profiles', usernames)
        ) {
            throw new Error('ANALYSIS_V2_PROFILE_BATCH_MISMATCH');
        }
        if (
            request.excludedUsername
            && usernames.includes(request.excludedUsername)
        ) {
            throw new Error('ANALYSIS_V2_GIRLFRIEND_EXCLUSION_LEAK');
        }

        const profileOrdinal = (username: string) => {
            const ordinal = usernames.indexOf(username) + 1;
            return ordinal > 0 ? ordinal : 0;
        };
        const reportProfileStart = context.reportActiveProfile
            ? async (username: string) => {
                await context.reportActiveProfile!(username, undefined, {
                    currentOrdinal: profileOrdinal(username),
                    totalCount: usernames.length,
                    callPhase: 'fetching',
                });
            }
            : undefined;
        const reportProfileResolved = context.reportActiveProfile
            ? async (profile: InstagramProfile) => {
                if (profile.isPrivate) return;
                let preview;
                try {
                    preview = selectAnalysisV2ProgressCandidateMedia(profile);
                } catch {
                    preview = undefined;
                }
                await context.reportActiveProfile!(profile.username, preview, {
                    currentOrdinal: profileOrdinal(profile.username),
                    totalCount: usernames.length,
                    callPhase: 'persisting',
                });
            }
            : undefined;
        const resume = await durableProfiles({
            dependencies,
            claim,
            request,
            usernames,
            onProfileStart: reportProfileStart,
            onProfileResolved: reportProfileResolved,
        });
        const recovered = await completeRetainedBasicProfileBatch({
            dependencies, claim, request, usernames, resume,
        });
        const repaired = currentDevStandardArchive()?.mode === 'replay' ? recovered : await repairProfileBatch({
            dependencies, claim, request, usernames, resume: recovered,
        });
        const allowSettledSingleOmission = request.paidBasicProfileBuildRecovery === true
            && context.claim.generation >= 4
            && resume.repairCapturedAt !== null;
        // This batch's outcomes are already saved, so the last batch to finish counts every failure.
        const orderWithinLimit = finalCheckpointResults(repaired).some(result => result.outcome.status === 'failed')
            ? await dependencies.profileCheckpointStore.orderFailuresWithinLimit?.(claim.requestId) ?? null
            : null;
        const results = durableTerminalProfileResults(
            repaired, usernames, allowSettledSingleOmission, orderWithinLimit,
        );
        const archive = currentDevStandardArchive();
        if (archive?.mode === 'capture') {
            await archive.capture(
                'candidate-profile-batch-v1',
                [request.targetUsername, context.job.batch, ...usernames],
                results.map(projectDevStandardArchiveProfileResult),
            );
        }
        return Object.freeze({
            checkpoint: Object.freeze({
                kind: 'profile_fetch_batch' as const,
                manifest: Object.freeze({
                    batch: context.job.batch,
                    itemCount: usernames.length,
                    producerInputHash: context.job.inputHash,
                    revision: 1,
                    resultHash: profileBatchResultHash(usernames, results),
                }),
            }),
        });
    };
}

export function createAnalysisV2CollectionExecutorRegistry(
    input: AnalysisV2CollectionExecutorDependencies = {}
): AnalysisV2StageExecutorRegistry {
    return Object.freeze({
        relationships: createAnalysisV2RelationshipsExecutor(input),
        target_evidence: createAnalysisV2TargetEvidenceExecutor(input),
        profile_fetch: createAnalysisV2ProfileFetchExecutor(input),
    });
}

export const analysisV2CollectionExecutorRegistry =
    createAnalysisV2CollectionExecutorRegistry();
