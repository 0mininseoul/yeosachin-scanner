import { createHash } from 'node:crypto';
import { captureDevStandardReverseLikes, replayDevStandardReverseLikes } from './v2-standard-archive-reverse-likes';
import { z } from 'zod';
import type { SelectedAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import {
    createAnalysisV2SelectedMediaNormalizer,
    type AnalysisV2SelectedMediaNormalizerDependencies,
} from '@/lib/services/ai/image-preprocessing';
import {
    APIFY_LIKERS_ACTOR_ID,
    apifyInteractionAdapter,
    type ApifyInteractionAdapter,
} from '@/lib/services/instagram/providers/apify-interactions';
import type {
    ProviderCallContext,
    SelfHostedAuthRunReceipt,
} from '@/lib/services/instagram/providers/types';
import { APIFY_CREDENTIAL_SLOTS } from '@/lib/services/instagram/providers/types';
import { selfHostedAuthInteractionAdapter } from '@/lib/services/instagram/providers/selfhosted-auth';
import { parseSelfHostedAuthLikerItems } from '@/lib/services/instagram/providers/selfhosted-auth/client';
import {
    assertAnalysisV2FreshProvenanceConfiguration,
    getAnalysisV2PaidCollectionProvider,
} from '@/lib/services/instagram/config';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { currentDevStandardArchive } from '@/lib/services/dev-ui/standard-archive-runtime';
import { isPostgresStatementTimeout } from '@/lib/supabase/rpc-retry';
import {
    AnalysisV2SchedulerContinuationError,
    PROFILE_CONSUMER_READ_TIMEOUT,
} from './v2-ai-scheduler-continuation';
import {
    analysisV2ProfileFetchResumeSchema,
    type AnalysisV2CheckpointResult,
    type AnalysisV2ProfileFetchResume,
} from './v2-profile-fetch-store';
import {
    analysisV2CollectionRequestContextStore,
    type AnalysisV2CollectionRequestContextStore,
} from './v2-request-context';
import {
    ANALYSIS_V2_RELATIONSHIPS_JOB_KEY,
    ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY,
} from './v2-coordinator';
import {
    analysisV2EvidenceStore,
    type AnalysisV2EvidenceStore,
} from './v2-evidence-store';
import {
    analysisV2ProviderRunStore,
    createAnalysisV2ProviderInputHash,
    createAnalysisV2ProviderOperationKey,
    type AnalysisV2ProviderRunStore,
} from './v2-provider-run-store';
import {
    adoptedProviderCheckpoint,
    analysisV2ProviderRunAdoptionStore,
    type AnalysisV2ProviderRunAdoptionStore,
} from './v2-provider-run-adoption-store';
import type {
    AnalysisV2ProfileBatchReadModel,
    AnalysisV2RelationshipEvidenceReadModel,
    AnalysisV2ReverseLikeCollector,
    AnalysisV2StageReadClaim,
    AnalysisV2TargetProfileReadModel,
} from './v2-ai-scoring-executors';
import { resolveAnalysisV2ApifyProviderBinding } from './authorized-test-provider-policy';
import {
    ANALYSIS_V2_MAX_REVERSE_CANDIDATES as MAX_REVERSE_CANDIDATES,
    ANALYSIS_V2_REVERSE_LIKE_LIMIT as REVERSE_LIKE_LIMIT,
    reverseLikeMaximumCharge,
} from './v2-apify-operation-costs';
import {
    analysisV2SelfHostedAuthRunStore,
    createAnalysisV2SelfHostedAuthWorkerIdentity,
    type AnalysisV2SelfHostedAuthRunStore,
} from './v2-selfhosted-auth-run-store';
import {
    analysisRevenueFreshProvenanceStore,
    type FreshProvenanceStore,
} from './fresh-provenance-store';
import { RevenueCostOperationStore } from './revenue-cost-operation-store';
import { withAnalysisProviderAdmissionCheckpoint } from './provider-admission-checkpoint';
import type { AnalysisProviderAdmissionStore } from './provider-admission-store';
export {
    ANALYSIS_V2_MAX_REVERSE_CANDIDATES as MAX_REVERSE_CANDIDATES,
    ANALYSIS_V2_REVERSE_LIKE_LIMIT as REVERSE_LIKE_LIMIT,
    reverseLikeMaximumCharge,
} from './v2-apify-operation-costs';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const JOB_KEY_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,159}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const PROFILE_JOB_PREFIX = 'track:profiles:batch:';
const PROFILE_AI_JOB_PREFIX = 'track:profile-ai:batch:';
const REVERSE_LIKE_JOB_KEY = 'track:reverse-likes:collect';
const analysisV2RevenueCostOperationStore = new RevenueCostOperationStore(supabaseAdmin);

export const ANALYSIS_V2_PROFILE_CONSUMER_DATABASE_NAMES = Object.freeze({
    loadRpc: 'load_analysis_v2_profile_fetch_for_consumer',
});

interface RpcResult {
    data: unknown;
    error: null | { code?: string; message?: string };
}

export interface AnalysisV2ProfileConsumerSupabaseClient {
    rpc(name: string, params: Record<string, unknown>): PromiseLike<RpcResult>;
}

function validateClaim(claim: AnalysisV2StageReadClaim): AnalysisV2StageReadClaim {
    if (
        !UUID_PATTERN.test(claim.requestId)
        || !JOB_KEY_PATTERN.test(claim.jobKey)
        || !UUID_PATTERN.test(claim.claimToken)
        || !SHA256_PATTERN.test(claim.jobInputHash)
    ) {
        throw new Error('ANALYSIS_V2_RUNTIME_DEPENDENCY_VALIDATION_ERROR: invalid claim.');
    }
    return {
        requestId: claim.requestId.toLowerCase(),
        jobKey: claim.jobKey,
        claimToken: claim.claimToken.toLowerCase(),
        jobInputHash: claim.jobInputHash,
    };
}

function safeRpcCode(error: { code?: string }): string {
    return typeof error.code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(error.code)
        ? error.code
        : 'unknown';
}

function profileRpcError(error: NonNullable<RpcResult['error']>): never {
    // This RPC reads the producer checkpoint before this delivery enters any
    // provider work. A confirmed DB timeout can defer the current job claim.
    if (isPostgresStatementTimeout(error)) {
        throw new AnalysisV2SchedulerContinuationError(PROFILE_CONSUMER_READ_TIMEOUT, 5);
    }
    const known = [
        'ANALYSIS_V2_PROFILE_CONSUMER_FENCE_MISMATCH',
        'ANALYSIS_V2_PROFILE_CONSUMER_NOT_READY',
        'ANALYSIS_V2_PROFILE_CONSUMER_SCOPE_MISMATCH',
    ].find(message => error.message === message);
    if (known) throw new Error(known);
    throw new Error(
        `ANALYSIS_V2_PROFILE_CONSUMER_PERSISTENCE_ERROR (${safeRpcCode(error)}).`
    );
}

function finalResults(resume: AnalysisV2ProfileFetchResume): AnalysisV2CheckpointResult[] {
    const fallback = new Map(resume.fallbackResults.map(result => [
        result.outcome.requestedUsername,
        result,
    ]));
    const repair = new Map(resume.repairResults.map(result => [
        result.outcome.requestedUsername,
        result,
    ]));
    return resume.primaryResults.map(primary => primary.outcome.status === 'success'
        ? primary
        : repair.get(primary.outcome.requestedUsername)
            ?? fallback.get(primary.outcome.requestedUsername)
            ?? primary);
}

function parseConsumerResume(data: unknown): AnalysisV2ProfileFetchResume {
    const parsed = analysisV2ProfileFetchResumeSchema.safeParse(
        Array.isArray(data) && data.length === 1 ? data[0] : data
    );
    if (!parsed.success) {
        throw new Error('ANALYSIS_V2_PROFILE_CONSUMER_PERSISTENCE_ERROR: invalid result.');
    }
    return parsed.data;
}

function projectTerminalResults(resume: AnalysisV2ProfileFetchResume) {
    return finalResults(resume).map(result => {
        if (
            result.outcome.status === 'failed'
            && result.outcome.failureCategory !== 'incomplete'
            && result.outcome.failureCategory !== 'schema'
        ) {
            throw new Error('ANALYSIS_V2_PROFILE_CONSUMER_RETRYABLE_OUTCOME');
        }
        if (result.outcome.status === 'success') {
            if (!('profile' in result)) {
                throw new Error('ANALYSIS_V2_PROFILE_CONSUMER_PERSISTENCE_ERROR: missing profile.');
            }
            return {
                username: result.outcome.requestedUsername,
                status: 'success' as const,
                profile: result.profile,
            };
        }
        return {
            username: result.outcome.requestedUsername,
            status: 'unavailable' as const,
        };
    });
}

async function loadConsumerResume(input: {
    client: AnalysisV2ProfileConsumerSupabaseClient;
    claim: AnalysisV2StageReadClaim;
    producerJobKey: string;
    expectedProducerInputHash: string | null;
    expectedItemCount: number;
}) {
    const claim = validateClaim(input.claim);
    if (
        !JOB_KEY_PATTERN.test(input.producerJobKey)
        || (input.expectedProducerInputHash !== null
            && !SHA256_PATTERN.test(input.expectedProducerInputHash))
        || !Number.isSafeInteger(input.expectedItemCount)
        || input.expectedItemCount < 1
        || input.expectedItemCount > 30
    ) {
        throw new Error('ANALYSIS_V2_RUNTIME_DEPENDENCY_VALIDATION_ERROR: invalid profile scope.');
    }
    const { data, error } = await input.client.rpc(
        ANALYSIS_V2_PROFILE_CONSUMER_DATABASE_NAMES.loadRpc,
        {
            p_request_id: claim.requestId,
            p_consumer_job_key: claim.jobKey,
            p_consumer_claim_token: claim.claimToken,
            p_consumer_input_hash: claim.jobInputHash,
            p_producer_job_key: input.producerJobKey,
            p_expected_producer_input_hash: input.expectedProducerInputHash,
            p_expected_item_count: input.expectedItemCount,
        }
    );
    if (error) profileRpcError(error);
    return data === null ? null : parseConsumerResume(data);
}

export function createAnalysisV2ProfileBatchReadModel(
    client: AnalysisV2ProfileConsumerSupabaseClient = supabaseAdmin
): AnalysisV2ProfileBatchReadModel {
    return {
        async loadExactBatch(input) {
            if (
                !Number.isSafeInteger(input.batch)
                || input.batch < 0
                || input.batch > 100_000
                || input.producerJobKey !== `${PROFILE_JOB_PREFIX}${input.batch}`
                || input.consumerJobKey !== `${PROFILE_AI_JOB_PREFIX}${input.batch}`
            ) {
                throw new Error('ANALYSIS_V2_PROFILE_CONSUMER_SCOPE_MISMATCH');
            }
            const resume = await loadConsumerResume({
                client,
                claim: {
                    requestId: input.requestId,
                    jobKey: input.consumerJobKey,
                    claimToken: input.consumerClaimToken,
                    jobInputHash: input.consumerInputHash,
                },
                producerJobKey: input.producerJobKey,
                expectedProducerInputHash: input.expectedProducerInputHash,
                expectedItemCount: input.expectedItemCount,
            });
            if (resume === null) return null;
            if (
                resume.jobKey !== input.producerJobKey
                || resume.requestedUsernames.length !== input.expectedItemCount
            ) {
                throw new Error('ANALYSIS_V2_PROFILE_CONSUMER_SCOPE_MISMATCH');
            }
            return Object.freeze({
                requestedUsernames: Object.freeze([...resume.requestedUsernames]),
                results: Object.freeze(projectTerminalResults(resume)),
            });
        },
    };
}

export function createAnalysisV2TargetProfileReadModel(
    client: AnalysisV2ProfileConsumerSupabaseClient = supabaseAdmin
): AnalysisV2TargetProfileReadModel {
    return {
        async loadTargetProfile(rawClaim) {
            const claim = validateClaim(rawClaim);
            const resume = await loadConsumerResume({
                client,
                claim,
                producerJobKey: ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY,
                expectedProducerInputHash: null,
                expectedItemCount: 1,
            });
            if (!resume || resume.requestedUsernames.length !== 1) {
                throw new Error('ANALYSIS_V2_TARGET_PROFILE_NOT_READY');
            }
            const [result] = projectTerminalResults(resume);
            if (result.status !== 'success') {
                // Target evidence proceeds without a settled-unavailable target profile.
                // Every consumer tolerates an empty identity-only profile.
                return Object.freeze({
                    username: result.username,
                    followersCount: 0,
                    followingCount: 0,
                    postsCount: 0,
                    isPrivate: false,
                    isVerified: false,
                    latestPosts: [],
                });
            }
            return result.profile;
        },
    };
}

export function createAnalysisV2RelationshipEvidenceReadModel(input: {
    contextStore?: AnalysisV2CollectionRequestContextStore;
    evidenceStore?: AnalysisV2EvidenceStore;
} = {}): AnalysisV2RelationshipEvidenceReadModel {
    const contextStore = input.contextStore ?? analysisV2CollectionRequestContextStore;
    const evidenceStore = input.evidenceStore ?? analysisV2EvidenceStore;
    return {
        async loadRelationships(rawClaim) {
            const claim = validateClaim(rawClaim);
            const context = await contextStore.load(claim);
            const snapshot = await evidenceStore.loadRelationshipStaging({
                requestId: claim.requestId,
                jobKey: ANALYSIS_V2_RELATIONSHIPS_JOB_KEY,
            });
            if (
                !snapshot
                || snapshot.requestId !== claim.requestId
                || snapshot.excludedUsername !== context.excludedUsername
                || snapshot.detailedMutualLimit !== context.detailedMutualLimit
            ) {
                throw new Error('ANALYSIS_V2_RELATIONSHIP_EVIDENCE_NOT_READY');
            }
            return snapshot;
        },

        async loadTargetEvidence(rawClaim) {
            const claim = validateClaim(rawClaim);
            const context = await contextStore.load(claim);
            const snapshot = await evidenceStore.loadTargetEvidence({
                requestId: claim.requestId,
                jobKey: ANALYSIS_V2_TARGET_EVIDENCE_JOB_KEY,
            });
            if (
                !snapshot
                || snapshot.requestId !== claim.requestId
                || snapshot.targetUsername !== context.targetUsername
                || snapshot.excludedUsername !== context.excludedUsername
            ) {
                throw new Error('ANALYSIS_V2_TARGET_EVIDENCE_NOT_READY');
            }
            return snapshot;
        },
    };
}

function canonicalPostUrl(value: string): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new Error('ANALYSIS_V2_REVERSE_LIKE_INVALID_POST_URL');
    }
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const segments = url.pathname.split('/').filter(Boolean);
    const kind = segments[0] === 'p' ? 'p' : 'reel';
    if (
        url.protocol !== 'https:'
        || host !== 'instagram.com'
        || !['p', 'reel', 'reels'].includes(segments[0])
        || segments.length !== 2
        || !/^[A-Za-z0-9_-]+$/.test(segments[1])
    ) {
        throw new Error('ANALYSIS_V2_REVERSE_LIKE_INVALID_POST_URL');
    }
    return `https://www.instagram.com/${kind}/${segments[1]}/`;
}

function lengthPrefixed(value: string): string {
    return `${Buffer.byteLength(value, 'utf8')}:${value}`;
}

const retainedReverseLikeOperation = z.object({
    operationKey: z.string().regex(/^candidate-likers:[a-f0-9]{64}$/),
    inputHash: z.string().regex(SHA256_PATTERN),
});
const retainedBasic1939ReverseReceipt = retainedReverseLikeOperation.extend({
    actorId: z.string().min(3),
    credentialSlot: z.enum(APIFY_CREDENTIAL_SLOTS),
    runId: z.string().regex(/^[A-Za-z0-9]{8,64}$/),
    maxChargeUsd: z.coerce.number().min(0).max(100_000),
}).strict();

const savedCurrentReverseReceipt = retainedBasic1939ReverseReceipt.extend({
    savedCurrentCollection: z.literal(true),
    datasetIdHash: z.string().regex(SHA256_PATTERN),
    likerRowsHash: z.string().regex(SHA256_PATTERN),
});

async function loadRetainedBasic1939ReverseReceipt(claim: AnalysisV2StageReadClaim) {
    const { data, error } = await supabaseAdmin.rpc('load_paid_basic_1939_reverse_archive_v1', {
        p_request_id: claim.requestId,
        p_job_key: claim.jobKey,
        p_claim_token: claim.claimToken,
        p_job_input_hash: claim.jobInputHash,
    });
    if (error) throw new Error(`PAID_BASIC_1939_REVERSE_ARCHIVE_UNAVAILABLE: ${safeRpcCode(error)}`);
    return data === null ? null : z.union([
        retainedBasic1939ReverseReceipt,
        savedCurrentReverseReceipt,
        z.object({ firstCollection: z.literal(true) }).strict(),
    ]).parse(data);
}
const retainedReverseLikeSources = retainedReverseLikeOperation.extend({
    sources: z.array(retainedReverseLikeOperation.extend({
        postUrls: z.array(z.string().url()).min(1).max(MAX_REVERSE_CANDIDATES),
        coveredUrls: z.array(z.string().url()).min(1).max(MAX_REVERSE_CANDIDATES),
    }).strict()).length(2),
}).strict();

async function loadRetainedReverseLikeSources(claim: AnalysisV2StageReadClaim) {
    const { data, error } = await supabaseAdmin.rpc('load_earlybird_standard_reverse_like_sources', {
        p_request_id: claim.requestId,
        p_job_key: claim.jobKey,
        p_claim_token: claim.claimToken,
        p_job_input_hash: claim.jobInputHash,
    });
    if (error) throw new Error(`ANALYSIS_V2_PROVIDER_RUN_ADOPTION_PERSISTENCE_ERROR: retained scope failed (${safeRpcCode(error)}).`);
    return data === null ? null : retainedReverseLikeSources.parse(data);
}

async function canRetryPaidBasicReverseLikes(
    claim: AnalysisV2StageReadClaim,
    operationKey: string,
    inputHash: string
): Promise<boolean> {
    const { data, error } = await supabaseAdmin.rpc('can_retry_paid_basic_reverse_likes', {
        p_request_id: claim.requestId,
        p_job_key: claim.jobKey,
        p_claim_token: claim.claimToken,
        p_operation_key: operationKey,
        p_input_hash: inputHash,
    });
    if (error) throw new Error(`PAID_BASIC_REVERSE_LIKE_SCOPE_UNAVAILABLE: ${safeRpcCode(error)}`);
    return data === true;
}

function providerContext(
    checkpoint: Awaited<ReturnType<AnalysisV2ProviderRunStore['bindAdapterCheckpoint']>>['checkpoint']
): ProviderCallContext {
    return { ...checkpoint, recordUsage: () => undefined };
}

function isRevenueCostLedgerRequest(input: {
    accessMode: string;
    planId: string;
    providerExecutionPolicy: {
        mode?: unknown;
        policyVersion?: unknown;
    } | null;
}): boolean {
    return input.accessMode === 'test_entitlement'
        && (input.planId === 'basic' || input.planId === 'standard')
        && input.providerExecutionPolicy?.mode === 'test_operation_split'
        && input.providerExecutionPolicy.policyVersion === 'authorized-free-e2e-v1';
}

export function createAnalysisV2ReverseLikeCollector(input: {
    adapter?: ApifyInteractionAdapter;
    selfHostedAuthAdapter?: ApifyInteractionAdapter;
    providerRunStore?: AnalysisV2ProviderRunStore;
    adoptionStore?: AnalysisV2ProviderRunAdoptionStore;
    loadRetainedReverseLikeSources?: typeof loadRetainedReverseLikeSources;
    canRetryPaidBasicReverseLikes?: typeof canRetryPaidBasicReverseLikes;
    loadRetainedBasic1939ReverseReceipt?: typeof loadRetainedBasic1939ReverseReceipt;
    providerAdmissionStore?: AnalysisProviderAdmissionStore;
    revenueCostOperationStore?: RevenueCostOperationStore;
    /** Injected only for the strict Basic/Standard test-entitlement cohort. */
    freshProvenanceStore?: FreshProvenanceStore;
    selfHostedAuthRunStore?: AnalysisV2SelfHostedAuthRunStore;
    contextStore?: AnalysisV2CollectionRequestContextStore;
    env?: Record<string, string | undefined>;
} = {}): AnalysisV2ReverseLikeCollector {
    const adapter = input.adapter ?? apifyInteractionAdapter;
    const authenticatedAdapter = input.selfHostedAuthAdapter ?? selfHostedAuthInteractionAdapter;
    const providerRunStore = input.providerRunStore ?? analysisV2ProviderRunStore;
    const providerAdmissionStore = input.providerAdmissionStore;
    const revenueCostOperationStore = input.revenueCostOperationStore
        ?? analysisV2RevenueCostOperationStore;
    const injectedFreshProvenanceStore = input.freshProvenanceStore;
    const selfHostedAuthRunStore = input.selfHostedAuthRunStore
        ?? analysisV2SelfHostedAuthRunStore;
    const contextStore = input.contextStore ?? analysisV2CollectionRequestContextStore;
    const adoptionStore = input.adoptionStore ?? analysisV2ProviderRunAdoptionStore;
    const loadRetainedSources = input.loadRetainedReverseLikeSources ?? loadRetainedReverseLikeSources;
    const canRetryReverseLikes = input.canRetryPaidBasicReverseLikes ?? canRetryPaidBasicReverseLikes;
    const loadBasic1939Receipt = input.loadRetainedBasic1939ReverseReceipt ?? loadRetainedBasic1939ReverseReceipt;
    const env = input.env ?? process.env;
    return {
        async collect(rawInput) {
            const claim = validateClaim({
                requestId: rawInput.requestId,
                jobKey: rawInput.jobKey,
                claimToken: rawInput.claimToken,
                jobInputHash: rawInput.jobInputHash,
            });
            if (
                claim.jobKey !== REVERSE_LIKE_JOB_KEY
                || rawInput.limitPerPost !== REVERSE_LIKE_LIMIT
                || rawInput.candidates.length > MAX_REVERSE_CANDIDATES
            ) {
                throw new Error('ANALYSIS_V2_REVERSE_LIKE_SCOPE_MISMATCH');
            }
            const archive = currentDevStandardArchive();
            if (rawInput.candidates.length === 0 && !archive) {
                return Object.freeze({ operationKey: null, results: Object.freeze([]) });
            }
            const requestContext = await contextStore.load(claim);
            const targetUsername = z.string().trim().toLowerCase()
                .regex(/^[a-z0-9._]{1,30}$/)
                .parse(rawInput.targetUsername);
            const parseCandidate = (candidate: (typeof rawInput.candidates)[number]) => ({
                candidateId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/)
                    .parse(candidate.candidateId),
                postUrl: canonicalPostUrl(candidate.postUrl),
                declaredLikesCount: z.number().int().min(0).max(2_000_000_000)
                    .parse(candidate.declaredLikesCount),
                declaredLikesCountKnown: z.boolean().default(true)
                    .parse(candidate.declaredLikesCountKnown),
            });
            const candidates = rawInput.candidates.map(parseCandidate);
            if (
                new Set(candidates.map(row => row.candidateId)).size !== candidates.length
                || new Set(candidates.map(row => row.postUrl)).size !== candidates.length
            ) {
                throw new Error('ANALYSIS_V2_REVERSE_LIKE_SCOPE_MISMATCH');
            }
            if (archive && (
                archive.target !== targetUsername || requestContext.planId !== 'standard'
                || requestContext.accessMode !== 'test_entitlement'
                || requestContext.targetUsername !== targetUsername
            )) return archive.fail();
            const shortlist = archive ? (rawInput.archiveShortlistIds ?? candidates.map(row => row.candidateId)) : [];
            if (archive && (shortlist.length > MAX_REVERSE_CANDIDATES || new Set(shortlist).size !== shortlist.length
                || shortlist.some(id => typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(id))
                || candidates.some(row => !shortlist.includes(row.candidateId)))) return archive.fail();
            if (archive?.mode === 'replay') {
                const legacy = rawInput.legacyArchiveInputs;
                return replayDevStandardReverseLikes(archive, targetUsername, candidates, shortlist, legacy ? ids => {
                    try { return legacy(ids).map(parseCandidate); } catch { return archive.fail(); }
                } : undefined);
            }
            if (candidates.length === 0) {
                if (archive) await captureDevStandardReverseLikes(archive, targetUsername, candidates, shortlist, []);
                return Object.freeze({ operationKey: null, results: Object.freeze([]) });
            }
            const isStrictFreshRequest = isRevenueCostLedgerRequest(requestContext);
            // Live strict revenue work must still prove its provider configuration.
            if (isStrictFreshRequest) assertAnalysisV2FreshProvenanceConfiguration(env);
            const canonicalInputFor = (rows: typeof candidates) => [
                'candidate-likers-v3',
                targetUsername,
                String(REVERSE_LIKE_LIMIT),
                ...rows.flatMap(row => [
                    row.candidateId,
                    row.postUrl,
                    String(row.declaredLikesCount),
                    String(row.declaredLikesCountKnown),
                ]),
            ].map(lengthPrefixed).join('\n');
            const apifyCanonicalInput = canonicalInputFor(candidates);
            const retainedBasic = requestContext.paidVertexIncidentRecovery && requestContext.planId === 'basic'
                ? await loadBasic1939Receipt(claim)
                : null;
            const firstCollection = rawInput.paidPlus010417FirstReverseLikes === true
                || (retainedBasic !== null && 'firstCollection' in retainedBasic);
            const savedCurrentCollection = retainedBasic !== null && 'savedCurrentCollection' in retainedBasic;
            const executeRetainedBasic = async (receipt: NonNullable<Awaited<ReturnType<typeof loadRetainedBasic1939ReverseReceipt>>>
                & z.infer<typeof retainedBasic1939ReverseReceipt>) => {
                // Signed decisions can change shortlist order. The six exact
                // original post/owner/count tuples must still reproduce both hashes.
                const matches = (prefix: typeof candidates, remaining: typeof candidates): boolean => {
                    if (remaining.length === 0) {
                        const canonical = canonicalInputFor(prefix);
                        return createAnalysisV2ProviderInputHash(canonical) === receipt.inputHash
                            && createAnalysisV2ProviderOperationKey('candidate-likers', canonical) === receipt.operationKey;
                    }
                    return remaining.some((row, index) => matches(
                        [...prefix, row], remaining.filter((_, other) => other !== index)
                    ));
                };
                const sameOperation = savedCurrentCollection
                    ? createAnalysisV2ProviderInputHash(apifyCanonicalInput) === receipt.inputHash
                        && createAnalysisV2ProviderOperationKey('candidate-likers', apifyCanonicalInput) === receipt.operationKey
                    : candidates.length === 6 && matches([], candidates);
                if (!sameOperation) {
                    throw new Error(savedCurrentCollection
                        ? 'ANALYSIS_V2_REVERSE_LIKE_ARCHIVE_SCOPE_MISMATCH' : 'PAID_BASIC_1939_REVERSE_ARCHIVE_SCOPE_DRIFT');
                }
                const pinnedDataset = 'savedCurrentCollection' in receipt
                    ? savedCurrentReverseReceipt.parse(receipt) : undefined;
                let verifiedDataset = false;
                const likers = await adapter.getPostLikers(candidates.map(row => row.postUrl), REVERSE_LIKE_LIMIT, {
                    resumeRunId: receipt.runId,
                    logicalProvider: 'apify',
                    actorId: receipt.actorId,
                    credentialSlot: receipt.credentialSlot,
                    maxChargeUsd: receipt.maxChargeUsd,
                    recordUsage: () => undefined,
                    ...(pinnedDataset ? { onProviderDatasetResolved(datasetId: string) {
                        if (createHash('sha256').update(datasetId).digest('hex') !== pinnedDataset.datasetIdHash) {
                            throw new Error('ANALYSIS_V2_REVERSE_LIKE_DATASET_ID_MISMATCH');
                        }
                        verifiedDataset = true;
                    } } : {}),
                });
                if (pinnedDataset) {
                    const rows = [...new Set(likers.map(liker =>
                        [canonicalPostUrl(liker.postUrl), liker.username.trim().replace(/^@/, '').toLowerCase()].join('\n')
                    ))].sort();
                    if (!verifiedDataset || createHash('sha256').update(JSON.stringify(rows)).digest('hex') !== pinnedDataset.likerRowsHash) {
                        throw new Error('ANALYSIS_V2_REVERSE_LIKE_DATASET_CONTENT_MISMATCH');
                    }
                }
                return { operationKey: receipt.operationKey, likers };
            };
            const executeApify = async () => {
                const operationKey = createAnalysisV2ProviderOperationKey(
                    'candidate-likers',
                    apifyCanonicalInput
                );
                const maxChargeUsd = reverseLikeMaximumCharge(candidates.length, env);
                const providerBinding = resolveAnalysisV2ApifyProviderBinding({
                    accessMode: requestContext.accessMode,
                    policy: requestContext.providerExecutionPolicy,
                    operation: 'candidate-likers',
                    maxChargeUsd,
                    orderScopedCredentialSlot: requestContext.orderScopedCredentialSlot,
                    env,
                });
                const providerRunIdentity = {
                    ...claim,
                    operationKey,
                    inputHash: createAnalysisV2ProviderInputHash(apifyCanonicalInput),
                    logicalProvider: 'apify',
                    actorId: APIFY_LIKERS_ACTOR_ID,
                    credentialSlot: providerBinding.credentialSlot,
                    maxChargeUsd,
                } as const;
                if ((requestContext.paidCouponScoreRecovery || requestContext.paidVertexIncidentRecovery)
                    && !isStrictFreshRequest && !firstCollection) {
                    let adoption;
                    try {
                        adoption = await adoptionStore.resolve(providerRunIdentity);
                    } catch (error) {
                        if (!(error instanceof Error) || error.message !== 'ADOPTION_DATASET_UNAVAILABLE'
                            || !requestContext.paidVertexIncidentRecovery || requestContext.planId !== 'standard') throw error;
                        const retained = await loadRetainedSources(claim);
                        if (!retained) throw error;
                        if (retained.operationKey !== operationKey || retained.inputHash !== providerRunIdentity.inputHash) {
                            throw new Error('ANALYSIS_V2_REVERSE_LIKE_SCOPE_MISMATCH');
                        }
                        const remaining = new Set(candidates.map(row => row.postUrl));
                        for (const source of retained.sources) {
                            const posts = new Set(source.postUrls.map(canonicalPostUrl));
                            if (posts.size !== source.postUrls.length
                                || source.coveredUrls.map(canonicalPostUrl).some(url => !posts.has(url) || !remaining.delete(url))) {
                                throw new Error('ANALYSIS_V2_REVERSE_LIKE_SCOPE_MISMATCH');
                            }
                        }
                        if (remaining.size !== 0) throw new Error('ANALYSIS_V2_REVERSE_LIKE_SCOPE_MISMATCH');

                        const likers: Awaited<ReturnType<typeof adapter.getPostLikers>>[number][] = [];
                        for (const source of retained.sources) {
                            const adopted = await adoptionStore.resolve({
                                ...providerRunIdentity,
                                operationKey: source.operationKey,
                                inputHash: source.inputHash,
                            });
                            if (!adopted || adopted.operationKey !== source.operationKey || adopted.inputHash !== source.inputHash) {
                                throw new Error('ADOPTION_DATASET_UNAVAILABLE');
                            }
                            const covered = new Set(source.coveredUrls.map(canonicalPostUrl));
                            const items = await adapter.getPostLikers(
                                source.postUrls, REVERSE_LIKE_LIMIT, providerContext(adoptedProviderCheckpoint(adopted))
                            );
                            likers.push(...items.filter(item => covered.has(canonicalPostUrl(item.postUrl))));
                        }
                        return { operationKey, likers };
                    }
                    if (adoption) {
                        const likers = await adapter.getPostLikers(
                            candidates.map(row => row.postUrl),
                            REVERSE_LIKE_LIMIT,
                            providerContext(adoptedProviderCheckpoint(adoption))
                        );
                        return { operationKey, likers };
                    }
                }
                let providerIdentity = providerRunIdentity;
                if (!firstCollection && (rawInput.dispatchGeneration ?? 1) > 1
                    && requestContext.accessMode === 'production'
                    && requestContext.planId === 'basic'
                    && requestContext.orderScopedCredentialSlot === 'secondary') {
                    // Inspect an interrupted receipt without rebinding it to the new lease.
                    const prior = await providerRunStore.load(providerRunIdentity);
                    if (prior?.status === 'aborted'
                        && await canRetryReverseLikes(claim, operationKey, providerRunIdentity.inputHash)) {
                        const retryInput = ['paid-basic-reverse-like-retry-v1', providerRunIdentity.inputHash]
                            .map(lengthPrefixed).join('\n');
                        providerIdentity = {
                            ...providerRunIdentity,
                            operationKey: createAnalysisV2ProviderOperationKey('candidate-likers', retryInput),
                            inputHash: createAnalysisV2ProviderInputHash(retryInput),
                        };
                    }
                }
                const activeOperationKey = providerIdentity.operationKey;
                const rawBinding = isStrictFreshRequest
                    ? await providerRunStore.bindAdapterCheckpoint(providerIdentity, {
                        revenueCostOperationStore,
                        freshProvenanceStore: injectedFreshProvenanceStore
                            ?? analysisRevenueFreshProvenanceStore,
                        jobInputHash: claim.jobInputHash,
                    })
                    : await providerRunStore.bindAdapterCheckpoint(providerIdentity);
                const binding = {
                    ...rawBinding,
                    checkpoint: await withAnalysisProviderAdmissionCheckpoint({
                        checkpoint: rawBinding.checkpoint,
                        storedStatus: rawBinding.stored?.status === 'starting'
                            || rawBinding.stored?.status === 'running'
                            ? rawBinding.stored.status
                            : null,
                        workloadRole: 'paid',
                        requestId: claim.requestId,
                        jobKey: claim.jobKey,
                        operationKey: activeOperationKey,
                        claimToken: claim.claimToken,
                        env,
                        store: providerAdmissionStore,
                        leaseSeconds: 30,
                    }),
                };
                const likers = await adapter.getPostLikers(
                    candidates.map(row => row.postUrl),
                    REVERSE_LIKE_LIMIT,
                    providerContext(binding.checkpoint)
                );
                const stored = await providerRunStore.load({
                    requestId: claim.requestId,
                    jobKey: claim.jobKey,
                    operationKey: activeOperationKey,
                });
                if (!stored || stored.status !== 'succeeded' || !stored.runId) {
                    throw new Error('ANALYSIS_V2_REVERSE_LIKE_PROVIDER_RUN_NOT_SUCCEEDED');
                }
                return { operationKey: activeOperationKey, likers };
            };
            const executeSelfHostedAuth = async () => {
                const canonicalInput = [
                    'candidate-likers-v3',
                    targetUsername,
                    String(REVERSE_LIKE_LIMIT),
                    ...candidates.flatMap(row => [
                        row.candidateId,
                        row.postUrl,
                        String(row.declaredLikesCount),
                        String(row.declaredLikesCountKnown),
                    ]),
                    'selfhosted-auth-v1',
                ].map(lengthPrefixed).join('\n');
                const operationKey = createAnalysisV2ProviderOperationKey(
                    'candidate-likers',
                    canonicalInput
                );
                const inputHash = createAnalysisV2ProviderInputHash(canonicalInput);
                const cached = await selfHostedAuthRunStore.load({
                    ...claim,
                    operationKey,
                    inputHash,
                });
                if (cached) {
                    return {
                        operationKey,
                        likers: parseSelfHostedAuthLikerItems(cached.items),
                    };
                }
                const receiptHolder: { current: SelfHostedAuthRunReceipt | null } = {
                    current: null,
                };
                const likers = await authenticatedAdapter.getPostLikers(
                    candidates.map(row => row.postUrl),
                    REVERSE_LIKE_LIMIT,
                    {
                        recordUsage: () => undefined,
                        selfHostedAuthIdentity: createAnalysisV2SelfHostedAuthWorkerIdentity({
                            requestId: claim.requestId,
                            jobKey: claim.jobKey,
                            operationKey,
                            inputHash,
                        }),
                        onSelfHostedAuthRunFinished: run => {
                            receiptHolder.current = run;
                        },
                    }
                );
                if (receiptHolder.current === null) {
                    throw new Error('ANALYSIS_V2_SELFHOSTED_AUTH_RECEIPT_MISSING');
                }
                await selfHostedAuthRunStore.checkpoint({
                    ...claim,
                    operationKey,
                    inputHash,
                    runId: receiptHolder.current.runId,
                    accountSlot: receiptHolder.current.accountSlot,
                    items: likers.map(row => ({ ...row })),
                });
                return { operationKey, likers };
            };
            let collected: Awaited<ReturnType<typeof executeApify>>
                | Awaited<ReturnType<typeof executeSelfHostedAuth>>;
            if (retainedBasic && !('firstCollection' in retainedBasic)) {
                collected = await executeRetainedBasic(retainedBasic);
            } else if (firstCollection || isStrictFreshRequest || requestContext.paidCouponProfileReplay || requestContext.paidStandardProfileReverseLikes) {
                // Strict revenue work is Apify-only. Do not allow the normal
                // authenticated-worker selector or its receipt cache to become
                // a paid-run fallback/adoption path.
                collected = await executeApify();
            } else if (requestContext.providerExecutionPolicy?.mode === 'betatest_free_pool') {
                collected = await executeApify();
            } else if (getAnalysisV2PaidCollectionProvider(env) === 'selfhosted_auth') {
                collected = await executeSelfHostedAuth();
            } else {
                collected = await executeApify();
            }
            const { operationKey, likers } = collected;
            const candidateByUrl = new Map(candidates.map(row => [row.postUrl, row]));
            const usernamesByCandidate = new Map(candidates.map(row => [
                row.candidateId,
                new Set<string>(),
            ]));
            if (likers.length > candidates.length * REVERSE_LIKE_LIMIT) {
                throw new Error('ANALYSIS_V2_REVERSE_LIKE_RESULT_LIMIT_EXCEEDED');
            }
            for (const liker of likers) {
                const url = canonicalPostUrl(liker.postUrl);
                const candidate = candidateByUrl.get(url);
                const username = liker.username.trim().replace(/^@/, '').toLowerCase();
                if (!candidate || !/^[a-z0-9._]{1,30}$/.test(username)) {
                    throw new Error('ANALYSIS_V2_REVERSE_LIKE_RESULT_SCOPE_MISMATCH');
                }
                const usernames = usernamesByCandidate.get(candidate.candidateId)!;
                usernames.add(username);
                if (usernames.size > REVERSE_LIKE_LIMIT) {
                    throw new Error('ANALYSIS_V2_REVERSE_LIKE_RESULT_LIMIT_EXCEEDED');
                }
            }
            const results = Object.freeze(candidates.map(candidate => {
                const likerUsernames = usernamesByCandidate.get(candidate.candidateId)!;
                const targetObserved = likerUsernames.has(targetUsername);
                const globalAbsenceConfirmed = candidate.declaredLikesCountKnown
                    && candidate.declaredLikesCount <= REVERSE_LIKE_LIMIT
                    && likerUsernames.size >= candidate.declaredLikesCount;
                return Object.freeze({
                    candidateId: candidate.candidateId,
                    status: targetObserved
                        ? 'observed' as const
                        : globalAbsenceConfirmed
                            ? 'not_observed' as const
                            : 'not_collected' as const,
                });
            }));
            if (retainedBasic && !firstCollection && !savedCurrentCollection
                && results.filter(row => row.status === 'not_collected').length !== 4) {
                throw new Error('PAID_BASIC_1939_REVERSE_ARCHIVE_RESULT_DRIFT');
            }
            if (archive) {
                await captureDevStandardReverseLikes(archive, targetUsername, candidates, shortlist, results);
            }
            return Object.freeze({ operationKey, results });
        },
    };
}

/** Uses the shared process-wide eight-slot preparation semaphore and the secure image fetcher. */
export function createAnalysisV2MediaNormalizer(
    input: AnalysisV2SelectedMediaNormalizerDependencies = {}
): (media: SelectedAnalysisMedia) => Promise<Buffer> {
    return createAnalysisV2SelectedMediaNormalizer(input);
}

export const analysisV2ProfileBatchReadModel = createAnalysisV2ProfileBatchReadModel();
export const analysisV2TargetProfileReadModel = createAnalysisV2TargetProfileReadModel();
export const analysisV2RelationshipEvidenceReadModel =
    createAnalysisV2RelationshipEvidenceReadModel();
export const analysisV2ReverseLikeCollector = createAnalysisV2ReverseLikeCollector();
export const analysisV2MediaNormalizer = createAnalysisV2MediaNormalizer();
