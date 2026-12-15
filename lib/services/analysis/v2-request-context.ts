import { z } from 'zod';
import { RELATIONSHIP_COVERAGE_POLICIES, type RelationshipCoveragePolicy } from '@/lib/analysis/relationship-coverage-policy';
import {
    DETAILED_MUTUAL_LIMITS,
    getAnalysisPlan,
    MAX_RELATIONSHIP_SIDE_COUNT,
    PLAN_ACCESS_MODES,
    PLAN_IDS,
    type PlanId,
    type PlanAccessMode,
} from '@/lib/domain/analysis/plan-catalog';
import { supabaseAdmin } from '@/lib/supabase/admin';
import {
    ANALYSIS_BETA_POOL_BUDGET_DRIFT,
    assertBetaProviderExecutionBudgetCatalog,
    providerExecutionPolicySchema,
    type ProviderExecutionPolicy,
} from './authorized-test-provider-policy';
import { APIFY_CREDENTIAL_SLOTS, type ApifyCredentialSlot } from '@/lib/services/instagram/providers/types';
import { getRequiredBetaApifyOperationBudgetCatalog } from './beta-apify-operation-budget';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const JOB_KEY_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,159}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const contextSchema = z.object({
    requestId: z.string().regex(UUID_PATTERN),
    targetUsername: z.string().regex(/^[a-z0-9._]{1,30}$/),
    excludedUsername: z.string().regex(/^[a-z0-9._]{1,30}$/).nullable(),
    accessMode: z.enum(PLAN_ACCESS_MODES),
    providerExecutionPolicy: providerExecutionPolicySchema.nullable(),
    orderScopedCredentialSlot: z.enum(APIFY_CREDENTIAL_SLOTS).nullable().default(null),
    paidCouponProfileReplay: z.literal(true).optional(),
    paidCouponScoreRecovery: z.literal(true).optional(),
    paidVertexIncidentRecovery: z.literal(true).optional(),
    paidStandardProfileReverseLikes: z.literal(true).optional(),
    paidBasicProfileBuildRecovery: z.literal(true).optional(),
    paidBasicProfileShortfall: z.literal(true).optional(),
    paidBasicFollowerPair: z.literal(true).optional(),
    paidBasicCoregentFollowers: z.literal(true).optional(),
    paidBasicCoregentRetainedFollowers: z.enum(['awaiting_target', 'ready']).optional(),
    paidBasicCoregentExhaustedFollowerPair: z.enum(['blocked', 'ready']).optional(),
    paidBasicCoregentDual: z.enum(['blocked', 'waiting_target', 'ready']).optional(),
    paidBasic1746OfficialFollowers: z.literal(true).optional(),
    paidBasic0251CoregentFollowers: z.literal(true).optional(),
    paidBasic0251RetainedPair: z.literal(true).optional(),
    paidBasic1850FollowerWaiver: z.literal(true).optional(),
    paidStandardCoregentDual: z.enum(['blocked', 'ready']).optional(),
    paidStandard0416CoderXFollowing: z.enum(['blocked', 'ready']).optional(),
    paidStandard0416OfficialArchive: z.enum(['blocked', 'ready']).optional(),
    paidStandard1053CoderXFollowers: z.enum(['blocked', 'ready']).optional(),
    paidStandard1053FollowerUnion: z.enum(['blocked', 'ready']).optional(),
    paidPlus1037FollowerUnion: z.enum(['blocked', 'ready']).optional(),
    paidBasic170053FollowingArchives: z.enum(['blocked', 'ready']).optional(),
    paidBasicRetainedRelationships: z.enum(['blocked', 'waiting_target', 'ready']).optional(),
    paidBasicRetainedToleranceRepair: z.literal(true).optional(),
    paidBasic1843FollowingShortfall: z.literal(true).optional(),
    paidBasic1719RelationshipCorrection: z.literal(true).optional(),
    paidBasic0501CoregentArchive: z.enum(['blocked', 'ready']).optional(),
    paidBasic1332CoregentArchive: z.enum(['blocked', 'ready']).optional(),
    paidBasic1920FollowingRecovery: z.enum(['waiting_target', 'blocked', 'ready']).optional(),
    paidStandardSungTargetRecovery: z.enum(['waiting_target', 'blocked', 'archive', 'repair', 'relationships']).optional(),
    paidStandardSungMissingPost: z.object({
        kind: z.enum(['p', 'reel']),
        shortcode: z.string().regex(/^[A-Za-z0-9_-]{5,64}$/),
        shortcodeSha: z.string().regex(/^[a-f0-9]{64}$/),
        retainedShortcodeSha: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict().optional(),
    paidBasicCoderXFollowing: z.enum(['blocked', 'ready']).optional(),
    paidBasic1700FollowingRepair: z.literal(true).optional(),
    paidBasic1700PublicSignalFollowing: z.literal(true).optional(),
    paidBasicNologinRelationshipRepair: z.literal(true).optional(),
    paidBasicParallelRelationshipRepair: z.literal(true).optional(),
    paidStandardCoregentFollowers: z.literal(true).optional(),
    paidPlusCoregentFollowers: z.literal(true).optional(),
    paidBasicProfileFinalRepair: z.literal(true).optional(),
    paidBasicPrivateNameRecoveryKey: z.string().regex(/^private-account-name:[a-f0-9]{64}$/).optional(),
    paidBasic003013PrivateNameKey: z.string().regex(/^private-account-name:[a-f0-9]{64}$/).optional(),
    paidBasic003013AbortedProfile: z.literal(true).optional(),
    paidBasic001626PrivateNameDigests: z.tuple([
        z.string().regex(/^[a-f0-9]{64}$/),
        z.string().regex(/^[a-f0-9]{64}$/),
    ]).optional(),
    paidBasic001626AbortedProfile: z.literal(true).optional(),
    paidStandard005408PrivateNameDigests: z.tuple([
        z.string().regex(/^[a-f0-9]{64}$/),
        z.string().regex(/^[a-f0-9]{64}$/),
    ]).optional(),
    paidBasic010351PrivateNameDigests: z.tuple([
        z.string().regex(/^[a-f0-9]{64}$/),
        z.string().regex(/^[a-f0-9]{64}$/),
    ]).optional(),
    paidBasic001015PrivateNameKey: z.string().regex(/^private-account-name:[a-f0-9]{64}$/).optional(),
    paidBasic001015AbortedProfile: z.literal(true).optional(),
    paidStandard000454AbortedProfile: z.literal(true).optional(),
    paidStandard000454PrivateNameKeys: z.tuple([
        z.string().regex(/^private-account-name:[a-f0-9]{64}$/),
        z.string().regex(/^private-account-name:[a-f0-9]{64}$/),
    ]).optional(),
    paidStandardRetainedPrivateNameKey: z.string().regex(/^private-account-name:[a-f0-9]{64}$/).optional(),
    paidStandardRetainedAbortedProfile: z.literal(true).optional(),
    paidStandard235047RearmedProfile: z.enum(['empty_source', 'settled_repair']).optional(),
    paidStandard235008AbortedProfile: z.literal(true).optional(),
    paidStandard235008RearmedProfile: z.enum(['partial_source', 'residual_repair']).optional(),
    paidStandard235008PrivateNameKeys: z.tuple([
        z.string().regex(/^private-account-name:[a-f0-9]{64}$/),
        z.string().regex(/^private-account-name:[a-f0-9]{64}$/),
    ]).optional(),
    planId: z.enum(PLAN_IDS),
    followersDeclaredCount: z.number().int().min(0).max(MAX_RELATIONSHIP_SIDE_COUNT),
    followingDeclaredCount: z.number().int().min(0).max(MAX_RELATIONSHIP_SIDE_COUNT),
    relationshipCoveragePolicy: z.enum(RELATIONSHIP_COVERAGE_POLICIES).optional(),
    detailedMutualLimit: z.union([
        z.literal(DETAILED_MUTUAL_LIMITS[0]),
        z.literal(DETAILED_MUTUAL_LIMITS[1]),
        z.literal(DETAILED_MUTUAL_LIMITS[2]),
        z.literal(DETAILED_MUTUAL_LIMITS[3]),
    ]),
}).strict();

export interface AnalysisV2CollectionJobClaim {
    requestId: string;
    jobKey: string;
    claimToken: string;
    jobInputHash: string;
}

export interface AnalysisV2CollectionRequestContext {
    requestId: string;
    targetUsername: string;
    excludedUsername: string | null;
    accessMode: PlanAccessMode;
    providerExecutionPolicy: ProviderExecutionPolicy | null;
    orderScopedCredentialSlot?: ApifyCredentialSlot | null;
    paidCouponProfileReplay?: true;
    paidCouponScoreRecovery?: true;
    paidVertexIncidentRecovery?: true;
    paidStandardProfileReverseLikes?: true;
    paidBasicProfileBuildRecovery?: true;
    paidBasicProfileShortfall?: true;
    paidBasicFollowerPair?: true;
    paidBasicCoregentFollowers?: true;
    paidBasicCoregentRetainedFollowers?: 'awaiting_target' | 'ready';
    paidBasicCoregentExhaustedFollowerPair?: 'blocked' | 'ready';
    paidBasicCoregentDual?: 'blocked' | 'waiting_target' | 'ready';
    paidBasic1746OfficialFollowers?: true;
    paidBasic0251CoregentFollowers?: true;
    paidBasic0251RetainedPair?: true;
    paidBasic1850FollowerWaiver?: true;
    paidStandardCoregentDual?: 'blocked' | 'ready';
    paidStandard0416CoderXFollowing?: 'blocked' | 'ready';
    paidStandard0416OfficialArchive?: 'blocked' | 'ready';
    paidStandard1053CoderXFollowers?: 'blocked' | 'ready';
    paidStandard1053FollowerUnion?: 'blocked' | 'ready';
    paidPlus1037FollowerUnion?: 'blocked' | 'ready';
    paidBasic170053FollowingArchives?: 'blocked' | 'ready';
    paidBasicRetainedRelationships?: 'blocked' | 'waiting_target' | 'ready';
    paidBasicRetainedToleranceRepair?: true;
    /** Operator-approved saved following list (193 of 209) for one Basic order whose target went private. */
    paidBasic1843FollowingShortfall?: true;
    paidBasic1719RelationshipCorrection?: true;
    paidBasic0501CoregentArchive?: 'blocked' | 'ready';
    paidBasic1332CoregentArchive?: 'blocked' | 'ready';
    paidBasic1920FollowingRecovery?: 'waiting_target' | 'blocked' | 'ready';
    paidStandardSungTargetRecovery?: 'waiting_target' | 'blocked' | 'archive' | 'repair' | 'relationships';
    paidStandardSungMissingPost?: {
        kind: 'p' | 'reel';
        shortcode: string;
        shortcodeSha: string;
        retainedShortcodeSha: string;
    };
    paidBasicCoderXFollowing?: 'blocked' | 'ready';
    paidBasic1700FollowingRepair?: true;
    paidBasic1700PublicSignalFollowing?: true;
    paidBasicNologinRelationshipRepair?: true;
    paidBasicParallelRelationshipRepair?: true;
    paidStandardCoregentFollowers?: true;
    paidPlusCoregentFollowers?: true;
    paidBasicProfileFinalRepair?: true;
    paidBasicPrivateNameRecoveryKey?: string;
    paidBasic003013PrivateNameKey?: string;
    paidBasic003013AbortedProfile?: true;
    paidBasic001626PrivateNameDigests?: readonly [string, string];
    paidBasic001626AbortedProfile?: true;
    paidBasic010351PrivateNameDigests?: readonly [string, string];
    paidStandard005408PrivateNameDigests?: readonly [string, string];
    paidBasic001015PrivateNameKey?: string;
    paidBasic001015AbortedProfile?: true;
    paidStandard000454AbortedProfile?: true;
    paidStandard000454PrivateNameKeys?: readonly [string, string];
    paidStandardRetainedPrivateNameKey?: string;
    paidStandardRetainedAbortedProfile?: true;
    paidStandard235047RearmedProfile?: 'empty_source' | 'settled_repair';
    paidStandard235008AbortedProfile?: true;
    paidStandard235008RearmedProfile?: 'partial_source' | 'residual_repair';
    paidStandard235008PrivateNameKeys?: readonly [string, string];
    planId: PlanId;
    followersDeclaredCount: number;
    followingDeclaredCount: number;
    relationshipCoveragePolicy?: RelationshipCoveragePolicy;
    detailedMutualLimit: (typeof DETAILED_MUTUAL_LIMITS)[number];
}

export interface AnalysisV2CollectionRequestContextStore {
    load(claim: AnalysisV2CollectionJobClaim): Promise<AnalysisV2CollectionRequestContext>;
}

interface RpcResult {
    data: unknown;
    error: null | { code?: string; message?: string };
}

export interface AnalysisV2CollectionRequestContextSupabaseClient {
    rpc(name: string, params: Record<string, unknown>): PromiseLike<RpcResult>;
}

export const ANALYSIS_V2_COLLECTION_CONTEXT_DATABASE_NAMES = Object.freeze({
    loadRpc: 'load_analysis_v2_collection_context_with_policy_v2',
});

export const ANALYSIS_V2_COLLECTION_CONTEXT_FAILURE_CODES = Object.freeze({
    invalidResult: 'ANALYSIS_V2_COLLECTION_CONTEXT_INVALID_RESULT',
    rpc: 'ANALYSIS_V2_COLLECTION_CONTEXT_RPC_PERSISTENCE_ERROR',
    snapshotDrift: 'ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT',
});

export class AnalysisV2CollectionContextFenceError extends Error {
    constructor() {
        super('ANALYSIS_V2_COLLECTION_CONTEXT_FENCE_MISMATCH');
        this.name = 'AnalysisV2CollectionContextFenceError';
    }
}

function validateClaim(claim: AnalysisV2CollectionJobClaim): void {
    if (
        !UUID_PATTERN.test(claim.requestId)
        || !JOB_KEY_PATTERN.test(claim.jobKey)
        || !UUID_PATTERN.test(claim.claimToken)
        || !SHA256_PATTERN.test(claim.jobInputHash)
    ) {
        throw new Error('ANALYSIS_V2_COLLECTION_CONTEXT_VALIDATION_ERROR');
    }
}

export function createAnalysisV2CollectionRequestContextStore(
    client: AnalysisV2CollectionRequestContextSupabaseClient = supabaseAdmin,
    env: Record<string, string | undefined> = process.env
): AnalysisV2CollectionRequestContextStore {
    return {
        async load(claim) {
            validateClaim(claim);
            const { data, error } = await client.rpc(
                ANALYSIS_V2_COLLECTION_CONTEXT_DATABASE_NAMES.loadRpc,
                {
                    p_request_id: claim.requestId.toLowerCase(),
                    p_job_key: claim.jobKey,
                    p_claim_token: claim.claimToken.toLowerCase(),
                    p_job_input_hash: claim.jobInputHash,
                }
            );
            if (error?.message === 'ANALYSIS_V2_COLLECTION_CONTEXT_FENCE_MISMATCH') {
                throw new AnalysisV2CollectionContextFenceError();
            }
            if (error?.message === 'ANALYSIS_V2_COLLECTION_CONTEXT_INVALID') {
                throw new Error('ANALYSIS_V2_COLLECTION_CONTEXT_VALIDATION_ERROR');
            }
            if (error) {
                throw new Error(ANALYSIS_V2_COLLECTION_CONTEXT_FAILURE_CODES.rpc);
            }
            const parsed = contextSchema.safeParse(
                Array.isArray(data) && data.length === 1 ? data[0] : data
            );
            if (!parsed.success || parsed.data.requestId !== claim.requestId.toLowerCase()) {
                throw new Error(ANALYSIS_V2_COLLECTION_CONTEXT_FAILURE_CODES.invalidResult);
            }
            const plan = getAnalysisPlan(parsed.data.planId);
            const retainedToleranceRepair = parsed.data.paidBasicRetainedToleranceRepair === true;
            const retainedBasicRelationshipPair = parsed.data.accessMode === 'production'
                && parsed.data.providerExecutionPolicy === null
                && (parsed.data.followersDeclaredCount === 380 && parsed.data.followingDeclaredCount === 357
                    || parsed.data.followersDeclaredCount === 292 && parsed.data.followingDeclaredCount === 285);
            if (
                (parsed.data.providerExecutionPolicy?.mode === 'test_operation_split'
                    && parsed.data.accessMode !== 'test_entitlement')
                || (parsed.data.providerExecutionPolicy?.mode === 'betatest_free_pool'
                    && parsed.data.accessMode !== 'production')
                || parsed.data.detailedMutualLimit !== plan.detailedMutualLimit
                || parsed.data.followersDeclaredCount > plan.relationshipCapacity.followers
                || parsed.data.followingDeclaredCount > plan.relationshipCapacity.following
                || parsed.data.excludedUsername === parsed.data.targetUsername
                || (parsed.data.relationshipCoveragePolicy
                    && (claim.jobKey !== 'track:relationships:collect'
                        || parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null))
                || (parsed.data.paidBasic0501CoregentArchive
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'basic'
                        || parsed.data.providerExecutionPolicy !== null || !parsed.data.relationshipCoveragePolicy
                        || parsed.data.orderScopedCredentialSlot !== 'secondary' || !parsed.data.excludedUsername
                        || parsed.data.followersDeclaredCount !== 363 || parsed.data.followingDeclaredCount !== 381
                        || retainedToleranceRepair || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic1332CoregentArchive
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'basic'
                        || parsed.data.providerExecutionPolicy !== null || !parsed.data.relationshipCoveragePolicy
                        || parsed.data.orderScopedCredentialSlot !== 'secondary' || parsed.data.excludedUsername !== null
                        || parsed.data.followersDeclaredCount !== 175 || parsed.data.followingDeclaredCount !== 158
                        || parsed.data.paidBasic0501CoregentArchive
                        || retainedToleranceRepair || claim.jobKey !== 'track:relationships:collect'))
                || (retainedToleranceRepair
                    && (!parsed.data.relationshipCoveragePolicy || parsed.data.planId !== 'basic'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.paidBasic1850FollowerWaiver || parsed.data.paidBasic0251RetainedPair
                        || !(parsed.data.followersDeclaredCount === 137 && parsed.data.followingDeclaredCount === 159
                            || parsed.data.followersDeclaredCount === 50 && parsed.data.followingDeclaredCount === 50
                            || parsed.data.followersDeclaredCount === 83 && parsed.data.followingDeclaredCount === 136
                            || parsed.data.followersDeclaredCount === 263 && parsed.data.followingDeclaredCount === 375)))
                || (parsed.data.paidCouponScoreRecovery && !parsed.data.paidCouponProfileReplay)
                || (parsed.data.paidVertexIncidentRecovery
                    && (parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null))
                || (parsed.data.paidStandardProfileReverseLikes
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.planId !== 'standard'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || !((parsed.data.followersDeclaredCount === 426 && parsed.data.followingDeclaredCount === 431)
                            || (parsed.data.followersDeclaredCount === 539 && parsed.data.followingDeclaredCount === 499)
                            || (parsed.data.followersDeclaredCount === 534 && parsed.data.followingDeclaredCount === 527)
                            || (parsed.data.followersDeclaredCount === 420 && parsed.data.followingDeclaredCount === 368))
                        || claim.jobKey !== 'track:reverse-likes:collect'))
                || (parsed.data.paidBasicProfileBuildRecovery && !parsed.data.paidBasicProfileFinalRepair)
                || (parsed.data.paidBasicProfileShortfall
                    && (!parsed.data.paidVertexIncidentRecovery
                        || parsed.data.planId !== 'basic'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'))
                || (parsed.data.paidBasicFollowerPair
                    && (parsed.data.accessMode !== 'production'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.planId !== 'basic'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasicCoregentFollowers
                    && (!parsed.data.paidVertexIncidentRecovery
                        || parsed.data.planId !== 'basic'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || !(parsed.data.followersDeclaredCount === 363 && parsed.data.followingDeclaredCount === 263
                            || parsed.data.followersDeclaredCount === 358 && parsed.data.followingDeclaredCount === 331)
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasicCoregentRetainedFollowers
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.planId !== 'basic'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 313 || parsed.data.followingDeclaredCount !== 297
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasicCoregentExhaustedFollowerPair
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'basic'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 193 || parsed.data.followingDeclaredCount !== 343
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic1850FollowerWaiver
                    && parsed.data.paidBasicCoregentExhaustedFollowerPair !== 'ready')
                || (parsed.data.paidBasicRetainedRelationships
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'basic' || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 380 || parsed.data.followingDeclaredCount !== 378
                        || !['track:relationships:collect', 'track:target-evidence:collect'].includes(claim.jobKey)))
                || (parsed.data.paidBasicCoregentDual
                    && (parsed.data.planId !== 'basic'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || !(retainedBasicRelationshipPair || parsed.data.paidVertexIncidentRecovery
                            && (parsed.data.followersDeclaredCount === 113 && parsed.data.followingDeclaredCount === 295
                            || parsed.data.followersDeclaredCount === 137 && parsed.data.followingDeclaredCount === 159
                            || parsed.data.followersDeclaredCount === 50 && parsed.data.followingDeclaredCount === 50))
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic0251CoregentFollowers
                    && (!retainedBasicRelationshipPair || parsed.data.paidBasicCoregentDual !== 'ready'
                        || parsed.data.planId !== 'basic' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic1746OfficialFollowers
                    && (parsed.data.paidBasicCoregentDual !== 'ready'
                        || !parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.providerExecutionPolicy !== null || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 113 || parsed.data.followingDeclaredCount !== 295
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic0251RetainedPair
                    && (!parsed.data.paidBasic0251CoregentFollowers
                        || parsed.data.followersDeclaredCount !== 380 || parsed.data.followingDeclaredCount !== 357))
                || (parsed.data.paidStandard0416CoderXFollowing
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'standard'
                        || parsed.data.providerExecutionPolicy !== null || parsed.data.relationshipCoveragePolicy
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 428 || parsed.data.followingDeclaredCount !== 357
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidStandard0416OfficialArchive
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'standard'
                        || parsed.data.providerExecutionPolicy !== null || !parsed.data.relationshipCoveragePolicy
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 428 || parsed.data.followingDeclaredCount !== 357
                        || parsed.data.paidStandard0416CoderXFollowing || parsed.data.paidStandardCoregentDual
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidStandardCoregentDual
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'standard'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 428 || parsed.data.followingDeclaredCount !== 357
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidStandardSungTargetRecovery
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'standard'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || (claim.jobKey !== 'track:target-evidence:collect' && claim.jobKey !== 'track:relationships:collect')
                        || (claim.jobKey === 'track:relationships:collect'
                            && !['waiting_target', 'blocked', 'relationships'].includes(parsed.data.paidStandardSungTargetRecovery))
                        || (claim.jobKey === 'track:target-evidence:collect'
                            && ['waiting_target', 'relationships'].includes(parsed.data.paidStandardSungTargetRecovery))
                        || (parsed.data.paidStandardSungTargetRecovery === 'relationships'
                            && (parsed.data.relationshipCoveragePolicy !== 'allow_missing_10_v1'
                                || parsed.data.followersDeclaredCount !== 523
                                || parsed.data.followingDeclaredCount !== 328))))
                || (parsed.data.paidStandardSungMissingPost
                    && (parsed.data.paidStandardSungTargetRecovery !== 'repair'
                        || claim.jobKey !== 'track:target-evidence:collect'
                        || parsed.data.followersDeclaredCount !== 523 || parsed.data.followingDeclaredCount !== 328))
                || (parsed.data.paidBasic1920FollowingRecovery
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'basic'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 267 || parsed.data.followingDeclaredCount !== 267
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic1700FollowingRepair && parsed.data.paidBasicCoderXFollowing !== 'ready')
                || (parsed.data.paidBasic1700PublicSignalFollowing && !parsed.data.paidBasic1700FollowingRepair)
                || (parsed.data.paidBasicParallelRelationshipRepair
                    && (!parsed.data.paidBasicNologinRelationshipRepair || parsed.data.planId !== 'basic'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasicNologinRelationshipRepair
                    && (parsed.data.paidBasicCoregentDual !== 'ready'
                        || parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null
                        || !(parsed.data.followersDeclaredCount === 50 && parsed.data.followingDeclaredCount === 50
                            || parsed.data.followersDeclaredCount === 137 && parsed.data.followingDeclaredCount === 159)))
                || (parsed.data.paidBasicCoderXFollowing
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'basic'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 331 || parsed.data.followingDeclaredCount !== 358
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidStandard1053CoderXFollowers
                    && (parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || !parsed.data.relationshipCoveragePolicy || parsed.data.paidStandardCoregentFollowers
                        || parsed.data.followersDeclaredCount !== 694 || parsed.data.followingDeclaredCount !== 318
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic170053FollowingArchives
                    && (parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.planId !== 'basic' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || !parsed.data.relationshipCoveragePolicy || parsed.data.paidBasicCoderXFollowing
                        || parsed.data.followersDeclaredCount !== 331 || parsed.data.followingDeclaredCount !== 358
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidPlus1037FollowerUnion
                    && (parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.planId !== 'plus' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.excludedUsername !== null || !parsed.data.relationshipCoveragePolicy
                        || parsed.data.paidPlusCoregentFollowers
                        || parsed.data.followersDeclaredCount !== 1080 || parsed.data.followingDeclaredCount !== 340
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidStandard1053FollowerUnion
                    && (parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || !parsed.data.relationshipCoveragePolicy || parsed.data.paidStandardCoregentFollowers
                        || parsed.data.paidStandard1053CoderXFollowers
                        || parsed.data.followersDeclaredCount !== 694 || parsed.data.followingDeclaredCount !== 318
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidStandardCoregentFollowers
                    && (parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || !(parsed.data.followersDeclaredCount === 302 && parsed.data.followingDeclaredCount === 448
                            || parsed.data.followersDeclaredCount === 694 && parsed.data.followingDeclaredCount === 318)
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidPlusCoregentFollowers
                    && (parsed.data.accessMode !== 'production' || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.planId !== 'plus' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 1080 || parsed.data.followingDeclaredCount !== 340
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasicProfileFinalRepair
                    && (!parsed.data.paidBasicProfileShortfall || claim.jobKey !== 'track:profiles:batch:2'))
                || (parsed.data.paidBasicPrivateNameRecoveryKey
                    && (!parsed.data.paidVertexIncidentRecovery
                        || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'basic' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || claim.jobKey !== 'track:relationships:collect'))
                || ((parsed.data.paidBasic001015PrivateNameKey || parsed.data.paidBasic001015AbortedProfile)
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'basic' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 386 || parsed.data.followingDeclaredCount !== 313
                        || (parsed.data.paidBasic001015PrivateNameKey && claim.jobKey !== 'track:relationships:collect')
                        || (parsed.data.paidBasic001015AbortedProfile && claim.jobKey !== 'track:profiles:batch:1')))
                || ((parsed.data.paidBasic001626PrivateNameDigests || parsed.data.paidBasic001626AbortedProfile)
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'basic' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 297 || parsed.data.followingDeclaredCount !== 316
                        || (parsed.data.paidBasic001626PrivateNameDigests && claim.jobKey !== 'track:relationships:collect')
                        || (parsed.data.paidBasic001626AbortedProfile && claim.jobKey !== 'track:profiles:batch:0')))
                || (parsed.data.paidStandard005408PrivateNameDigests
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 420 || parsed.data.followingDeclaredCount !== 368
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic010351PrivateNameDigests
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'basic' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 329 || parsed.data.followingDeclaredCount !== 355
                        || claim.jobKey !== 'track:relationships:collect'))
                || ((parsed.data.paidBasic003013PrivateNameKey || parsed.data.paidBasic003013AbortedProfile)
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'basic' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 154 || parsed.data.followingDeclaredCount !== 134
                        || (parsed.data.paidBasic003013PrivateNameKey && claim.jobKey !== 'track:relationships:collect')
                        || (parsed.data.paidBasic003013AbortedProfile && claim.jobKey !== 'track:profiles:batch:1')))
                || ((parsed.data.paidStandardRetainedPrivateNameKey || parsed.data.paidStandardRetainedAbortedProfile)
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 411 || parsed.data.followingDeclaredCount !== 216
                        || (parsed.data.paidStandardRetainedPrivateNameKey && claim.jobKey !== 'track:relationships:collect')
                        || (parsed.data.paidStandardRetainedAbortedProfile && claim.jobKey !== 'track:profiles:batch:4')))
                || (parsed.data.paidStandard235047RearmedProfile
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 411 || parsed.data.followingDeclaredCount !== 216
                        || (parsed.data.paidStandard235047RearmedProfile === 'empty_source'
                            ? claim.jobKey !== 'track:profiles:batch:3'
                            : claim.jobKey !== 'track:profiles:batch:4' || !parsed.data.paidStandardRetainedAbortedProfile)))
                || ((parsed.data.paidStandard235008PrivateNameKeys || parsed.data.paidStandard235008AbortedProfile)
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 694 || parsed.data.followingDeclaredCount !== 600
                        || (parsed.data.paidStandard235008PrivateNameKeys && claim.jobKey !== 'track:relationships:collect')
                        || (parsed.data.paidStandard235008AbortedProfile && claim.jobKey !== 'track:profiles:batch:0')))
                || (parsed.data.paidStandard235008RearmedProfile
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 694 || parsed.data.followingDeclaredCount !== 600
                        || (parsed.data.paidStandard235008RearmedProfile === 'partial_source'
                            ? claim.jobKey !== 'track:profiles:batch:3'
                            : claim.jobKey !== 'track:profiles:batch:0' || !parsed.data.paidStandard235008AbortedProfile)))
                || ((parsed.data.paidStandard000454PrivateNameKeys || parsed.data.paidStandard000454AbortedProfile)
                    && (!parsed.data.paidVertexIncidentRecovery || parsed.data.accessMode !== 'production'
                        || parsed.data.planId !== 'standard' || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null
                        || parsed.data.followersDeclaredCount !== 630 || parsed.data.followingDeclaredCount !== 255
                        || (parsed.data.paidStandard000454PrivateNameKeys && claim.jobKey !== 'track:relationships:collect')
                        || (parsed.data.paidStandard000454AbortedProfile && claim.jobKey !== 'track:profiles:batch:2')))
                || (parsed.data.paidBasic1843FollowingShortfall
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'basic'
                        || parsed.data.providerExecutionPolicy !== null || !parsed.data.relationshipCoveragePolicy
                        || parsed.data.orderScopedCredentialSlot !== 'secondary' || !parsed.data.paidVertexIncidentRecovery
                        || parsed.data.followersDeclaredCount !== 204 || parsed.data.followingDeclaredCount !== 209
                        || retainedToleranceRepair || parsed.data.paidBasic1850FollowerWaiver
                        || parsed.data.paidBasic0251RetainedPair || parsed.data.paidBasicRetainedRelationships
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidBasic1719RelationshipCorrection
                    && (parsed.data.accessMode !== 'production' || parsed.data.planId !== 'basic'
                        || parsed.data.providerExecutionPolicy !== null || !parsed.data.relationshipCoveragePolicy
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.followersDeclaredCount !== 123 || parsed.data.followingDeclaredCount !== 145
                        || claim.jobKey !== 'track:relationships:collect'))
                || (parsed.data.paidCouponProfileReplay === true
                    && (parsed.data.planId !== 'plus'
                        || parsed.data.accessMode !== 'production'
                        || parsed.data.orderScopedCredentialSlot !== 'secondary'
                        || parsed.data.providerExecutionPolicy !== null))
            ) {
                throw new Error(ANALYSIS_V2_COLLECTION_CONTEXT_FAILURE_CODES.snapshotDrift);
            }
            if (parsed.data.providerExecutionPolicy?.mode === 'betatest_free_pool') {
                try {
                    assertBetaProviderExecutionBudgetCatalog({
                        policy: parsed.data.providerExecutionPolicy,
                        requiredBudgets: getRequiredBetaApifyOperationBudgetCatalog(
                            parsed.data.planId,
                            env
                        ),
                    });
                } catch {
                    throw new Error(ANALYSIS_BETA_POOL_BUDGET_DRIFT);
                }
            }
            return Object.freeze(parsed.data);
        },
    };
}

export const analysisV2CollectionRequestContextStore =
    createAnalysisV2CollectionRequestContextStore();
