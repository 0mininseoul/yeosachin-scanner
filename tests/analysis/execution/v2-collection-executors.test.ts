import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { RELATIONSHIP_COVERAGE_POLICY } from '@/lib/analysis/relationship-coverage-policy';
import { BASIC_0501_COREGENT_ARCHIVE_RECEIPT, BASIC_1332_COREGENT_ARCHIVE_RECEIPT } from '@/lib/services/analysis/v2-paid-basic-0501-coregent-archive';
import { archiveMediaUrlAnchor } from '@/lib/services/dev-ui/standard-archive-media-identity';
import { currentDevStandardArchive } from '@/lib/services/dev-ui/standard-archive-runtime';
import { createPrivateNameBatchIdentity } from '@/lib/services/ai/private-name-analysis';
import { AI_STAGE_POLICY_V211_VERSION } from '@/lib/services/ai/stage-policy';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { RelationshipCoverageIncompleteError } from '@/lib/services/instagram/completeness';
import { mergeFollowerSnapshots } from '@/lib/services/instagram/follower-supplement';
import type {
    ProfileAttemptResult,
    ScrapeRequestOptions,
} from '@/lib/services/instagram/providers/types';
import type {
    ApifyPostComment,
    ApifyPostLiker,
} from '@/lib/services/instagram/providers/apify-interactions';
import type { InstagramFollower, InstagramPost, InstagramProfile } from '@/lib/types/instagram';
import { CODERX_RELATIONSHIP_ACTOR_ID } from '@/lib/services/instagram/providers/coderx';
import * as apifyRelationship from '@/lib/services/instagram/providers/apify-relationship';
import { PAID_BASIC_PROFILE_RECOVERY_BUILD, PAID_RETAINED_PROFILE_RECOVERY_BUILD } from '@/lib/services/instagram/providers/apify-profile-details';
import { profileRepairIdentity } from '@/lib/services/analysis/v2-profile-repair';
import { createAnalysisV2ProviderInputHash, createAnalysisV2ProviderOperationKey } from '@/lib/services/analysis/v2-provider-run-store';
import { canonicalProviderInput } from '@/lib/services/analysis/v2-provider-identity';
import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
    APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID,
    APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID,
    APIFY_RELATIONSHIP_ACTOR_ID,
} from '@/lib/services/instagram/providers/apify';
import {
    buildAnalysisV2DagPlan,
    type AnalysisV2DagState,
} from '../../../lib/services/analysis/v2-dag-planner';
import type { AnalysisV2EvidenceStore } from '../../../lib/services/analysis/v2-evidence-store';
import type { AnalysisV2TargetEvidenceCheckpointInput } from '../../../lib/services/analysis/v2-evidence-store';
import type {
    AnalysisV2CheckpointResult,
    AnalysisV2ProfileAttemptResultInput,
    AnalysisV2ProfileFetchCheckpointStore,
    AnalysisV2ProfileFetchResume,
} from '../../../lib/services/analysis/v2-profile-fetch-store';
import type {
    AnalysisV2ProviderRunReservationInput,
    AnalysisV2ProviderRunStore,
    StoredAnalysisV2ProviderRun,
} from '../../../lib/services/analysis/v2-provider-run-store';
import type { AnalysisV2ProviderRunAdoptionStore } from '../../../lib/services/analysis/v2-provider-run-adoption-store';
import type { AnalysisV2TargetProfileReuseStore } from '../../../lib/services/analysis/v2-target-profile-reuse';
import type { AnalysisV2SelfHostedAuthRunReceipt } from '../../../lib/services/analysis/v2-selfhosted-auth-run-store';
import { RevenueCostOperationStore } from '../../../lib/services/analysis/revenue-cost-operation-store';
import type { FreshProvenanceStore } from '../../../lib/services/analysis/fresh-provenance-store';
import type {
    AnalysisV2GenderRoutingManifestPublishInput,
    AnalysisV2GenderRoutingManifestStore,
} from '../../../lib/services/analysis/gender-routing-manifest-store';
import type { RevenueGenderRoutingModelCandidate } from '../../../lib/services/analysis/revenue-routing-runtime';
import { SelfHostedAuthWorkerError } from '@/lib/services/instagram/providers/selfhosted-auth/client';
import {
    AnalysisV2CollectionContextFenceError,
    type AnalysisV2CollectionRequestContext,
    type AnalysisV2CollectionRequestContextStore,
} from '../../../lib/services/analysis/v2-request-context';
import {
    analysisProviderAdmissionId,
    createAnalysisProviderAdmissionStore,
} from '../../../lib/services/analysis/provider-admission-store';
import type { AnalysisV2StageExecutorContext } from '../../../lib/services/analysis/v2-worker';
import { analysisV2CandidateId } from '../../../lib/services/analysis/v2-candidate-identity';
import {
    createAnalysisV2CollectionTopology,
    createAnalysisV2ProfileFetchExecutor,
    createAnalysisV2RelationshipsExecutor,
    createAnalysisV2TargetEvidenceExecutor,
    evaluateProfileBatchCompleteness,
} from '../../../lib/services/analysis/v2-collection-executors';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: vi.fn() } }));
vi.mock('@/lib/services/dev-ui/standard-archive-runtime', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/services/dev-ui/standard-archive-runtime')>(),
    currentDevStandardArchive: vi.fn(() => null),
}));

function captureNextInput(invocations = 1) {
    const capture = vi.fn<NonNullable<ReturnType<typeof currentDevStandardArchive>>['capture']>()
        .mockResolvedValue(undefined);
    for (let index = 0; index < invocations; index += 1) {
        vi.mocked(currentDevStandardArchive).mockReturnValueOnce({
            mode: 'capture', capture, load: vi.fn(), seal: vi.fn(), find: vi.fn(),
            ready: () => true, beginPreflightCapture: vi.fn(),
            fail: () => { throw new Error('capture failed'); },
        });
    }
    return capture;
}

// gitleaks:allow -- deterministic UUID fixture
const requestId = '7df77338-2672-4ef2-93fe-13a0683ec9b4';
// gitleaks:allow -- deterministic UUID fixture
const claimToken = '51b42f42-204d-4dfb-86f8-9658d21c78f1';
// gitleaks:allow -- deterministic UUID fixture
const reservationToken = 'f920fd7c-5091-42e8-9623-78be7a57dc88';
const inputHash = 'a'.repeat(64);
const resultHash = 'b'.repeat(64);
const capturedAt = '2026-07-13T07:30:00.000Z';

const authorizedProviderPolicy = {
    mode: 'test_operation_split',
    policyVersion: 'authorized-free-e2e-v1',
    operationSlots: {
        'target-profile': 'tertiary',
        'relationship-followers': 'primary',
        'relationship-following': 'secondary',
        'profile-fallback': 'tertiary',
        'target-likers': 'quaternary',
        'target-comments': 'tertiary',
        'candidate-likers': 'quinary',
    },
} as const;

const authorizedProviderEnv = {
    SELFHOSTED_AUTH_ENABLED: 'false',
    SCRAPER_FALLBACK: 'false',
    SCRAPER_PROFILE: 'apify',
    SCRAPER_PROFILES_BATCH: 'apify',
    SCRAPER_FOLLOWERS: 'apify',
    SCRAPER_FOLLOWING: 'apify',
    SCRAPER_LIKERS: 'apify',
    SCRAPER_COMMENTS: 'apify',
    APIFY_PRIMARY_API_TOKEN: 'primary-test-token',
    APIFY_SECONDARY_API_TOKEN: 'secondary-test-token',
    APIFY_TERTIARY_API_TOKEN: 'tertiary-test-token',
    APIFY_QUATERNARY_API_TOKEN: 'quaternary-test-token',
    APIFY_QUINARY_API_TOKEN: 'quinary-test-token',
};

const betaProviderPolicy = {
    mode: 'betatest_free_pool',
    policyVersion: 'betatest-free-pool-v1',
    operationSlots: {
        'target-profile': 'primary',
        'relationship-followers': 'tertiary',
        'relationship-following': 'quaternary',
        'profile-fallback': 'quinary',
        'profile-repair': 'senary',
        'target-likers': 'septenary',
        'target-comments': 'primary',
        'candidate-likers': 'tertiary',
    },
    operationBudgets: {
        'target-profile': 0.0052,
        'relationship-followers': 0.02,
        'relationship-following': 0.02,
        'profile-fallback': 1,
        'profile-repair': 1,
        'target-likers': 1,
        'target-comments': 1,
        'candidate-likers': 1,
    },
} as const;

const betaProviderEnv = {
    APIFY_PRIMARY_API_TOKEN: 'primary-test-token',
    APIFY_TERTIARY_API_TOKEN: 'tertiary-test-token',
    APIFY_QUATERNARY_API_TOKEN: 'quaternary-test-token',
    APIFY_QUINARY_API_TOKEN: 'quinary-test-token',
    APIFY_SENARY_API_TOKEN: 'senary-test-token',
    APIFY_SEPTENARY_API_TOKEN: 'septenary-test-token',
};

function requestContext(
    overrides: Partial<AnalysisV2CollectionRequestContext> = {}
): AnalysisV2CollectionRequestContext {
    return {
        requestId,
        targetUsername: 'target',
        excludedUsername: 'girlfriend',
        accessMode: 'production',
        providerExecutionPolicy: null,
        planId: 'basic',
        followersDeclaredCount: 2,
        followingDeclaredCount: 2,
        detailedMutualLimit: 300,
        ...overrides,
    };
}

function betaRequestContext(
    overrides: Partial<AnalysisV2CollectionRequestContext> = {}
): AnalysisV2CollectionRequestContext {
    return requestContext({
        providerExecutionPolicy: betaProviderPolicy,
        ...overrides,
    });
}

function contextStore(
    value: AnalysisV2CollectionRequestContext
): AnalysisV2CollectionRequestContextStore {
    return { load: vi.fn(async () => value) };
}

function state(
    overrides: Partial<AnalysisV2DagState> = {}
): AnalysisV2DagState {
    return {
        schemaVersion: 2,
        requestSnapshotHash: 'c'.repeat(64),
        planId: 'basic',
        planSnapshotHash: 'd'.repeat(64),
        girlfriendExclusion: {
            decisionHash: 'e'.repeat(64),
            excludedCount: 1,
        },
        ...overrides,
    };
}

function stageContext<S extends 'relationships' | 'target_evidence' | 'profile_fetch'>(
    stage: S,
    dagState: AnalysisV2DagState,
    batch: number | null = null,
    jobInputHash = inputHash
): AnalysisV2StageExecutorContext<S> {
    const jobKey = stage === 'relationships'
        ? 'track:relationships:collect'
        : stage === 'target_evidence'
          ? 'track:target-evidence:collect'
          : `track:profiles:batch:${batch}`;
    const track = stage === 'target_evidence'
        ? 'target_evidence'
        : stage === 'profile_fetch'
          ? 'profiles'
          : 'relationships';
    const kind = stage === 'profile_fetch' ? 'profile_fetch' : 'collection';
    return {
        stage,
        claim: {
            requestId,
            jobKey,
            track,
            kind,
            batch,
            inputHash: jobInputHash,
            generation: 1,
            reservationToken,
            claimToken,
            attemptCount: 1,
        },
        job: {
            requestId,
            jobKey,
            track,
            kind,
            batch,
            inputHash: jobInputHash,
            requiredJobKeys: stage === 'profile_fetch'
                ? ['track:relationships:collect']
                : [],
        },
        state: dagState,
        aiStagePolicyVersion: null,
        riskPolicyVersion: null,
    } as AnalysisV2StageExecutorContext<S>;
}

function post(index: number, type: InstagramPost['type'] = 'image'): InstagramPost {
    return {
        id: `post-${index}`,
        shortCode: `code_${index}`,
        ...(type === 'image'
            ? { imageUrl: `https://images.example/${index}.jpg` }
            : { thumbnailUrl: `https://images.example/${index}.jpg` }),
        type,
        likesCount: 100 + index,
        commentsCount: 20 + index,
        timestamp: new Date(Date.UTC(2026, 6, 13, 7, index)).toISOString(),
        taggedUsers: [],
        mentionedUsers: [],
    };
}

function profile(username: string, posts: InstagramPost[] = [post(0)]): InstagramProfile {
    return {
        username,
        fullName: `${username} name`,
        bio: `${username} bio`,
        profilePicUrl: `https://images.example/${username}.jpg`,
        followersCount: 20,
        followingCount: 10,
        postsCount: posts.length,
        isPrivate: false,
        isVerified: false,
        latestPosts: posts,
    };
}

function success(username: string, source: 'selfhosted' | 'apify' = 'selfhosted') {
    return {
        outcome: {
            requestedUsername: username,
            source,
            status: 'success' as const,
            failureCategory: null,
            httpStatus: null,
            requestCount: 1,
            latencyMs: 10,
            capturedAt,
        },
        profile: profile(username),
    };
}

function failure(username: string, source: 'selfhosted' | 'apify' = 'selfhosted') {
    return {
        outcome: {
            requestedUsername: username,
            source,
            status: 'failed' as const,
            failureCategory: 'timeout' as const,
            httpStatus: 504,
            requestCount: 1,
            latencyMs: 10,
            capturedAt,
        },
    };
}

function incompleteFailure(username: string, source: 'selfhosted' | 'apify' = 'apify') {
    return {
        outcome: {
            requestedUsername: username,
            source,
            status: 'failed' as const,
            failureCategory: 'incomplete' as const,
            httpStatus: null,
            requestCount: 1,
            latencyMs: 10,
            capturedAt,
        },
    };
}

function schemaFailure(username: string, source: 'selfhosted' | 'apify' = 'apify') {
    return {
        outcome: {
            requestedUsername: username,
            source,
            status: 'failed' as const,
            failureCategory: 'schema' as const,
            httpStatus: null,
            requestCount: 1,
            latencyMs: 10,
            capturedAt,
        },
    };
}

function unavailable(username: string) {
    return {
        outcome: {
            requestedUsername: username,
            source: 'apify' as const,
            status: 'unavailable' as const,
            failureCategory: 'not_found' as const,
            httpStatus: 404,
            requestCount: 1,
            latencyMs: 10,
            capturedAt,
        },
    };
}

/** No repair attempt was made, which is the shape every snapshot below still has. */
function unrepaired() {
    return { repairResults: [], repairUsernames: null, repairCapturedAt: null };
}

function completedResume(
    usernames: readonly string[],
    profiles: AnalysisV2ProfileFetchResume['primaryResults'] =
        usernames.map(username => success(username))
): AnalysisV2ProfileFetchResume {
    return {
        requestId,
        jobKey: 'track:profiles:batch:0',
        requestedUsernames: [...usernames],
        frozenUnresolvedUsernames: [],
        primaryResults: profiles,
        fallbackResults: [],
        primaryCapturedAt: capturedAt,
        fallbackCapturedAt: null,
        ...unrepaired(),
    };
}

function completedFallbackResume(
    usernames: readonly string[],
    finalFailures: readonly AnalysisV2ProfileFetchResume['fallbackResults'][number][]
): AnalysisV2ProfileFetchResume {
    const failedUsernames = new Set(finalFailures.map(result => result.outcome.requestedUsername));
    return {
        ...completedResume(usernames, usernames.map(username => (
            failedUsernames.has(username) ? failure(username) : success(username)
        ))),
        frozenUnresolvedUsernames: usernames.filter(username => failedUsernames.has(username)),
        fallbackResults: [...finalFailures],
        fallbackCapturedAt: capturedAt,
    };
}

/**
 * A repair attempt exactly as the resume carries it: the server-derived rows, the frozen
 * repair username set, and the completion timestamp. The merge under test must read these
 * rows rather than re-deriving the repair set from the primary and fallback outcomes.
 */
function withRepair(
    resume: AnalysisV2ProfileFetchResume,
    repairResults: readonly AnalysisV2ProfileFetchResume['repairResults'][number][]
): AnalysisV2ProfileFetchResume {
    return {
        ...resume,
        repairResults: [...repairResults],
        repairUsernames: repairResults.map(result => result.outcome.requestedUsername),
        repairCapturedAt: capturedAt,
    };
}

/** An Apify success whose profile is distinguishable from the primary attempt's. */
function repairSuccess(username: string) {
    return {
        ...success(username, 'apify'),
        profile: { ...profile(username), followersCount: 999 },
    };
}

/**
 * The one durable observable of the merge: the batch result hash is taken over the merged
 * results in requested order, so a different winner for any username is a different hash.
 */
async function profileBatchResultHashOf(
    resume: AnalysisV2ProfileFetchResume
): Promise<string> {
    const usernames = resume.requestedUsernames;
    const topology = createAnalysisV2CollectionTopology('profiles', usernames);
    const outcome = await createAnalysisV2ProfileFetchExecutor({
        requestContextStore: contextStore(betaRequestContext()),
        evidenceStore: relationshipEvidence(usernames),
        profileCheckpointStore: inMemoryProfileStore(resume).store,
        // The merge is what is under test, not the seam. A resume that already carries a repair
        // attempt short-circuits before the runner; one that does not and fails the gate would
        // trigger a real paid run, so a runner that resolves nothing keeps the gate observable.
        runProfileRepair: repairRunner(),
        providerRunStore: providerStore().value,
        env: betaProviderEnv,
    })(stageContext(
        'profile_fetch',
        state({ relationships: relationshipManifest(topology) }),
        0
    ));
    return outcome.checkpoint.manifest.resultHash;
}

function inMemoryProfileStore(initial: AnalysisV2ProfileFetchResume | null) {
    let current = initial;
    const store: AnalysisV2ProfileFetchCheckpointStore = {
        load: vi.fn(async () => current),
        checkpointPrimary: vi.fn(async (input: {
            requestId: string;
            jobKey: string;
            claimToken: string;
            jobInputHash: string;
            requestedUsernames: readonly string[];
            results: readonly AnalysisV2ProfileAttemptResultInput[];
        }) => {
            const unresolved = input.results
                .filter(result => result.outcome.status !== 'success')
                .map(result => result.outcome.requestedUsername);
            current = {
                requestId: input.requestId,
                jobKey: input.jobKey,
                requestedUsernames: [...input.requestedUsernames],
                frozenUnresolvedUsernames: unresolved,
                primaryResults: input.results as AnalysisV2ProfileFetchResume['primaryResults'],
                fallbackResults: [],
                primaryCapturedAt: capturedAt,
                fallbackCapturedAt: null,
                ...unrepaired(),
            };
            return current;
        }),
        checkpointFreshApify: vi.fn(async (input: {
            requestId: string;
            jobKey: string;
            requestedUsernames: readonly string[];
            results: readonly AnalysisV2ProfileAttemptResultInput[];
        }) => {
            const unresolved = input.results
                .filter(result => result.outcome.status !== 'success')
                .map(result => result.outcome.requestedUsername);
            current = {
                requestId: input.requestId,
                jobKey: input.jobKey,
                requestedUsernames: [...input.requestedUsernames],
                frozenUnresolvedUsernames: unresolved,
                primaryResults: input.results as AnalysisV2ProfileFetchResume['primaryResults'],
                fallbackResults: [],
                primaryCapturedAt: capturedAt,
                fallbackCapturedAt: null,
                ...unrepaired(),
            };
            return current;
        }),
        checkpointFallback: vi.fn(async (input: {
            results: readonly AnalysisV2ProfileAttemptResultInput[];
        }) => {
            if (!current) throw new Error('missing primary');
            current = {
                ...current,
                fallbackResults: input.results as AnalysisV2ProfileFetchResume['fallbackResults'],
                fallbackCapturedAt: capturedAt,
            };
            return current;
        }),
        checkpointRepair: vi.fn(async (input: {
            results: readonly AnalysisV2ProfileAttemptResultInput[];
        }) => {
            if (!current || current.fallbackCapturedAt === null) {
                throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_NOT_READY');
            }
            const results = input.results as AnalysisV2ProfileFetchResume['repairResults'];
            current = {
                ...current,
                repairResults: [...results],
                repairUsernames: results.map(result => result.outcome.requestedUsername),
                repairCapturedAt: capturedAt,
            };
            return current;
        }),
        purgeTerminal: vi.fn(async () => 0),
    };
    return { store, current: () => current };
}

/**
 * A repair runner fake that returns caller-supplied outcomes for the repair set. Default is one
 * apify failure per requested username — a repair that resolved nothing — so the batch gate is
 * exercised exactly as it was before the seam existed unless a test asks for successes.
 */
function repairRunner(
    outcomeFor: (username: string) => AnalysisV2ProfileFetchResume['repairResults'][number]
        = username => failure(username, 'apify') as AnalysisV2ProfileFetchResume['repairResults'][number]
) {
    return vi.fn(async (input: { usernames: readonly string[] }) => (
        input.usernames.map(outcomeFor) as unknown as ProfileAttemptResult[]
    ));
}

function storedRun(
    input: AnalysisV2ProviderRunReservationInput,
    status: StoredAnalysisV2ProviderRun['status'] = 'succeeded'
): StoredAnalysisV2ProviderRun {
    return {
        requestId: input.requestId,
        jobKey: input.jobKey,
        operationKey: input.operationKey,
        inputHash: input.inputHash,
        logicalProvider: 'apify',
        actorId: input.actorId,
        credentialSlot: input.credentialSlot,
        maxChargeUsd: input.maxChargeUsd,
        reservationToken,
        status,
        runId: status === 'starting' ? null : `run${input.operationKey.slice(-8)}`,
        actualUsageUsd: status === 'succeeded' ? 0.01 : null,
        reservedAt: capturedAt,
        runStartedAt: status === 'starting' ? null : capturedAt,
        terminalizedAt: status === 'succeeded' ? capturedAt : null,
        usageReconciledAt: status === 'succeeded' ? capturedAt : null,
    };
}

function providerStore(callOrder: string[] = []) {
    const runs = new Map<string, StoredAnalysisV2ProviderRun>();
    const bindAdapterCheckpoint = vi.fn<AnalysisV2ProviderRunStore['bindAdapterCheckpoint']>(async input => {
        callOrder.push(`bind:${input.operationKey.split(':', 1)[0]}`);
        runs.set(input.operationKey, storedRun(input));
        return {
            stored: null,
            checkpoint: {
                logicalProvider: input.logicalProvider,
                actorId: input.actorId,
                credentialSlot: input.credentialSlot,
                maxChargeUsd: input.maxChargeUsd,
                onBeforeRunStart: vi.fn(),
                onRunStarted: vi.fn(),
            },
        };
    });
    const load = vi.fn(async (input: { operationKey: string }) => runs.get(input.operationKey) ?? null);
    return {
        bindAdapterCheckpoint,
        load,
        value: {
            bindAdapterCheckpoint,
            load,
        } as unknown as AnalysisV2ProviderRunStore,
    };
}

function reusableTargetProfileRunStore(
    value: Awaited<ReturnType<AnalysisV2TargetProfileReuseStore['load']>> = {
        runId: 'FreshAdmissionRun123',
        inputHash: 'f'.repeat(64),
        logicalProvider: 'apify',
        actorId: 'apify/instagram-profile-scraper',
        credentialSlot: 'quinary',
        maxChargeUsd: 0.0026,
    }
) {
    const load = vi.fn(async () => value);
    return { load, value: { load } as AnalysisV2TargetProfileReuseStore };
}

describe('analysis V2 concrete collection executors', () => {
    it('holds the scoped Standard relationship track until target evidence is complete', async () => {
        const provider = providerStore();
        const getFollowers = vi.fn();
        const getFollowing = vi.fn();
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                planId: 'standard', detailedMutualLimit: 600, orderScopedCredentialSlot: 'secondary',
                paidStandardSungTargetRecovery: 'waiting_target',
            })),
            providerRunStore: provider.value,
            getFollowers, getFollowing,
        });

        await expect(executor(stageContext('relationships', state({ planId: 'standard' }))))
            .rejects.toThrow('ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY');
        expect(getFollowers).not.toHaveBeenCalled();
        expect(getFollowing).not.toHaveBeenCalled();
        expect(provider.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });


    it.each(['exact', 'below-floor', 'wrong-denominator'] as const)(
        'uses only the scoped current official relationship runs with unchanged delivery keys (%s)', async scenario => {
            const providers = providerStore();
            const originalBind = providers.bindAdapterCheckpoint.getMockImplementation()!;
            const starts: string[] = [];
            providers.bindAdapterCheckpoint.mockImplementation(async requested => {
                const saved = await providers.load({ operationKey: requested.operationKey });
                if (!saved) {
                    starts.push(requested.operationKey);
                    return originalBind(requested);
                }
                return { stored: null, checkpoint: {
                    resumeRunId: saved.runId!,
                    logicalProvider: saved.logicalProvider,
                    actorId: saved.actorId,
                    credentialSlot: saved.credentialSlot,
                    maxChargeUsd: saved.maxChargeUsd,
                    onBeforeRunStart: vi.fn(),
                    onRunStarted: vi.fn(),
                } };
            });
            const rows = (size: number) => Array.from({ length: size }, (_, index) => ({
                username: `account${index}`, isPrivate: false, isVerified: false,
            }));
            const inspect = (cap: number, expected: number, size: number) => vi.fn(
                async (_name: string, limit?: number, options?: ScrapeRequestOptions) => {
                    expect(limit).toBe(expected);
                    expect(options).toMatchObject({ provider: 'apify', fallback: false,
                        relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
                        providerRun: { actorId: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
                            credentialSlot: 'secondary', maxChargeUsd: cap, serverStartErrorsAreAmbiguous: true } });
                    return rows(size);
                },
            );
            const getFollowers = inspect(1.046, 523, scenario === 'below-floor' ? 512 : 513);
            const getFollowing = inspect(0.656, 328, 318);
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'standard', detailedMutualLimit: 600, orderScopedCredentialSlot: 'secondary',
                    paidStandardSungTargetRecovery: 'relationships', relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
                    followersDeclaredCount: scenario === 'wrong-denominator' ? 522 : 523, followingDeclaredCount: 328,
                })),
                providerRunStore: providers.value, getFollowers, getFollowing,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });
            const context = stageContext('relationships', state({ planId: 'standard' }));
            if (scenario === 'wrong-denominator') {
                await expect(execute(context)).rejects.toThrow('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                expect(starts).toHaveLength(0);
                expect(getFollowers).not.toHaveBeenCalled();
                expect(getFollowing).not.toHaveBeenCalled();
                return;
            }
            const expected = scenario === 'exact' ? 'stop after freeze' : 'SCRAPING_INCOMPLETE_ERROR';
            await expect(execute(context)).rejects.toThrow(expected);
            expect(starts).toHaveLength(2);
            expect(starts).toEqual((['followers', 'following'] as const).map((side, index) =>
                createAnalysisV2ProviderOperationKey(`relationship-${side}`, canonicalProviderInput([
                    'relationship-paid-standard-2040-official-v1',
                    canonicalProviderInput(['relationship-v2', side, 'target', index === 0 ? '523' : '328', 'standard', 'apify-no-cookie']),
                ]))));
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(scenario === 'exact' ? 2 : 1);
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'exact' ? 1 : 0);
            await expect(execute(context)).rejects.toThrow(expected);
            expect(starts).toHaveLength(2);
            expect(getFollowers.mock.calls[1]?.[2]?.providerRun?.resumeRunId).toBeTruthy();
            expect(getFollowing.mock.calls[1]?.[2]?.providerRun?.resumeRunId).toBeTruthy();
        },
    );

    it.each([
        { mode: 'archive' as const, completeOriginal: true, startsRepair: false, finishes: true },
        { mode: 'archive' as const, completeOriginal: false, startsRepair: false, finishes: false },
        { mode: 'repair' as const, completeOriginal: true, startsRepair: false, finishes: true },
        { mode: 'repair' as const, completeOriginal: false, startsRepair: true, finishes: true },
    ])('uses the existing target outcome before any approved repair ($mode / $completeOriginal)', async (scenario) => {
        const stateForTarget = stageContext('target_evidence', state({ planId: 'standard' }));
        const failed = {
            outcome: { ...failure('target', 'apify').outcome, failureCategory: 'incomplete' as const, httpStatus: null },
        };
        const complete = { ...success('target', 'apify'), profile: profile('target', [post(0), post(1)]) };
        const initial = inMemoryProfileStore({
            requestId, jobKey: stateForTarget.job.jobKey,
            requestedUsernames: ['target'], frozenUnresolvedUsernames: ['target'],
            primaryResults: [failed], fallbackResults: [],
            primaryCapturedAt: capturedAt, fallbackCapturedAt: null, ...unrepaired(),
        });
        const providers = providerStore();
        const originalInput = canonicalProviderInput(['target-profile-fresh-v1', stateForTarget.job.inputHash, 'target']);
        const original = storedRun({
            requestId, jobKey: stateForTarget.job.jobKey, claimToken,
            operationKey: createAnalysisV2ProviderOperationKey('target-profile', originalInput),
            inputHash: createAnalysisV2ProviderInputHash(originalInput), logicalProvider: 'apify',
            actorId: 'apify/instagram-profile-scraper', credentialSlot: 'secondary', maxChargeUsd: 0.0026,
        });
        const baseLoad = providers.load.getMockImplementation()!;
        providers.load.mockImplementation(async input => input.operationKey === original.operationKey
            ? original : baseLoad(input));
        const getProfilesBatchV2 = vi.fn<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>(
            async () => {
                const results = scenario.completeOriginal ? [complete] : [failed];
                return { results, primaryResults: results, fallbackResults: [],
                    profiles: scenario.completeOriginal ? [complete.profile] : [],
                    frozenUnresolvedUsernames: scenario.completeOriginal ? [] : ['target'] };
            },
        );
        const runProfileRepair = vi.fn(async () => [complete]);
        const getPostComments = vi.fn(async () => []);
        const getPostLikers = vi.fn(async () => []);
        const bypassInteraction = vi.fn(() => { throw new Error('Unexpected authenticated worker dispatch.'); });
        const authReceiptLookup = vi.fn(async () => null);
        const checkpointTargetEvidence = vi.fn(async () => ({
            revision: 1, resultHash, interactorCount: 0,
        }));
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(requestContext({
                planId: 'standard', detailedMutualLimit: 600, orderScopedCredentialSlot: 'secondary',
                paidStandardSungTargetRecovery: scenario.mode,
            })),
            env: { ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1', SELFHOSTED_AUTH_ENABLED: 'true' },
            profileCheckpointStore: initial.store, providerRunStore: providers.value,
            getProfilesBatchV2, runProfileRepair,
            interactionAdapter: { getPostComments, getPostLikers },
            selfHostedAuthInteractionAdapter: { getPostLikers: bypassInteraction, getPostComments: bypassInteraction },
            selfHostedAuthRunStore: { load: authReceiptLookup, checkpoint: vi.fn() },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
        });

        if (scenario.finishes) {
            await expect(executor(stateForTarget)).resolves.toMatchObject({ checkpoint: { kind: 'target_evidence' } });
        } else {
            await expect(executor(stateForTarget)).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
        }
        expect(getProfilesBatchV2).toHaveBeenCalledExactlyOnceWith(['target'], expect.objectContaining({
            freshApifyOnly: true, allowApifyFallback: false, providerRun: {
                resumeRunId: original.runId, logicalProvider: 'apify', actorId: original.actorId,
                credentialSlot: 'secondary', maxChargeUsd: 0.0026,
            },
        }));
        expect(runProfileRepair).toHaveBeenCalledTimes(scenario.startsRepair ? 1 : 0);
        if (scenario.startsRepair) expect(runProfileRepair).toHaveBeenCalledWith(expect.objectContaining({
            usernames: ['target'], credentialSlot: 'secondary', actorBuild: '0.0.888',
        }));
        expect(initial.current()?.primaryResults).toEqual([failed]);
        expect(initial.store.checkpointFreshApify).not.toHaveBeenCalled();
        expect(initial.store.checkpointFallback).toHaveBeenCalledTimes(scenario.finishes ? 1 : 0);
        expect(getPostComments).toHaveBeenCalledTimes(scenario.finishes ? 1 : 0);
        expect(getPostLikers).toHaveBeenCalledTimes(scenario.finishes ? 1 : 0);
        expect(authReceiptLookup).not.toHaveBeenCalled();
        expect(bypassInteraction).not.toHaveBeenCalled();
        expect(providers.bindAdapterCheckpoint.mock.calls.map(([call]) => call.operationKey.split(':')[0]).sort())
            .toEqual(scenario.startsRepair ? ['profile-repair', 'target-comments', 'target-likers']
                : scenario.finishes ? ['target-comments', 'target-likers'] : []);
    });

    it.each(['settled', 'retained-drift', 'pending-reconciliation', 'over-cap', 'unsettled-retained'] as const)('keeps one bound target post run and the original paid profile unchanged (%s)', async scenario => {
        const matches = scenario !== 'retained-drift';
        const context = stageContext('target_evidence', state({ planId: 'standard' }));
        const failed = {
            outcome: { ...failure('target', 'apify').outcome, failureCategory: 'incomplete' as const, httpStatus: null },
        };
        const original = inMemoryProfileStore({
            requestId, jobKey: context.job.jobKey, requestedUsernames: ['target'], frozenUnresolvedUsernames: ['target'],
            primaryResults: [failed], fallbackResults: [], primaryCapturedAt: capturedAt, fallbackCapturedAt: null, ...unrepaired(),
        });
        const first = { ...post(0), shortCode: 'retainedCode' };
        const second = { ...post(1, 'reel'), shortCode: 'missingCode' };
        const hash = (value: string) => createHash('sha256').update(value).digest('hex');
        const missing = { kind: 'reel' as const, shortcode: second.shortCode, shortcodeSha: hash(second.shortCode),
            retainedShortcodeSha: hash(matches ? first.shortCode : 'differentCode') };
        const retained = { ...profile('target', [first]), postsCount: 2 };
        const providers = providerStore();
        const originalInput = canonicalProviderInput(['target-profile-fresh-v1', context.job.inputHash, 'target']);
        const oldRun = storedRun({
            requestId, jobKey: context.job.jobKey, claimToken,
            operationKey: createAnalysisV2ProviderOperationKey('target-profile', originalInput),
            inputHash: createAnalysisV2ProviderInputHash(originalInput), logicalProvider: 'apify',
            actorId: 'apify/instagram-profile-scraper', credentialSlot: 'secondary', maxChargeUsd: 0.0026,
        });
        const retainedInput = canonicalProviderInput(['profile-repair-v1', 'apify/instagram-scraper', '0.0.888', 'target']);
        const retainedRun = {
            ...storedRun({
                requestId, jobKey: context.job.jobKey, claimToken,
                operationKey: createAnalysisV2ProviderOperationKey('profile-repair', retainedInput),
                inputHash: createAnalysisV2ProviderInputHash(retainedInput), logicalProvider: 'apify',
                actorId: 'apify/instagram-scraper', credentialSlot: 'secondary', maxChargeUsd: 0.0027,
            }),
            actualUsageUsd: scenario === 'unsettled-retained' ? null : 0.0019,
        };
        let reconciled = scenario !== 'pending-reconciliation';
        const originalLoad = providers.load.getMockImplementation()!;
        providers.load.mockImplementation(async query => {
            if (query.operationKey === oldRun.operationKey) return oldRun;
            if (query.operationKey === retainedRun.operationKey) return retainedRun;
            const result = await originalLoad(query);
            return result && {
                ...result,
                actualUsageUsd: reconciled ? (scenario === 'over-cap' ? 0.0028 : 0.0019) : null,
                usageReconciledAt: reconciled ? capturedAt : null,
            };
        });
        const bindNew = providers.bindAdapterCheckpoint.getMockImplementation()!;
        providers.bindAdapterCheckpoint.mockImplementation(async input => {
            const existing = await originalLoad(input);
            if (!existing?.runId) return bindNew(input);
            return {
                stored: existing,
                checkpoint: {
                    logicalProvider: input.logicalProvider, actorId: input.actorId, credentialSlot: input.credentialSlot,
                    maxChargeUsd: input.maxChargeUsd, resumeRunId: existing.runId,
                },
            };
        });
        const readPaidTargetSinglePostProfile = vi.fn(async () => retained);
        const runPaidTargetSinglePost = vi.fn(async () => second);
        const runProfileRepair = vi.fn();
        const getProfilesBatchV2 = vi.fn();
        const checkpointTargetEvidence = vi.fn(async () => ({ revision: 1, resultHash, interactorCount: 0 }));
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(requestContext({
                planId: 'standard', detailedMutualLimit: 600, orderScopedCredentialSlot: 'secondary',
                paidStandardSungTargetRecovery: 'repair', paidStandardSungMissingPost: missing,
            })),
            profileCheckpointStore: original.store, providerRunStore: providers.value,
            getProfilesBatchV2, runProfileRepair, readPaidTargetSinglePostProfile, runPaidTargetSinglePost,
            interactionAdapter: { getPostComments: vi.fn(async () => []), getPostLikers: vi.fn(async () => []) },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
        });
        if (scenario === 'unsettled-retained') {
            await expect(executor(context)).rejects.toThrow('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
            expect(readPaidTargetSinglePostProfile).not.toHaveBeenCalled();
            expect(runPaidTargetSinglePost).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        } else if (scenario === 'pending-reconciliation') {
            await expect(executor(context)).rejects.toThrow('ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY');
            expect(original.current()?.fallbackResults).toEqual([]);
            expect(checkpointTargetEvidence).not.toHaveBeenCalled();

            const firstBinding = providers.bindAdapterCheckpoint.mock.calls[0]![0];
            const finished = await originalLoad(firstBinding);
            expect(finished?.runId).toBeTruthy();
            reconciled = true;
            await expect(executor(context)).resolves.toMatchObject({ checkpoint: { kind: 'target_evidence' } });
            expect(providers.bindAdapterCheckpoint.mock.calls[1]![0]).toEqual(firstBinding);
            expect(runPaidTargetSinglePost).toHaveBeenCalledTimes(2);
            expect(runPaidTargetSinglePost).toHaveBeenLastCalledWith(expect.objectContaining({
                checkpoint: expect.objectContaining({ resumeRunId: finished?.runId }),
            }));
            expect(original.current()?.fallbackResults[0]).toMatchObject({ profile: { latestPosts: [first, second] } });
            expect(checkpointTargetEvidence).toHaveBeenCalledOnce();
        } else if (scenario === 'over-cap') {
            await expect(executor(context)).rejects.toThrow('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
            expect(checkpointTargetEvidence).not.toHaveBeenCalled();
        } else if (matches) {
            await expect(executor(context)).resolves.toMatchObject({ checkpoint: { kind: 'target_evidence' } });
            expect(runPaidTargetSinglePost).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                target: 'target', reference: missing,
                checkpoint: expect.objectContaining({ credentialSlot: 'secondary', maxChargeUsd: 0.0027 }),
            }));
            expect(original.current()?.fallbackResults[0]).toMatchObject({
                outcome: { requestCount: 1 }, profile: { latestPosts: [first, second] },
            });
        } else {
            await expect(executor(context)).rejects.toThrow('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
            expect(runPaidTargetSinglePost).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        }
        if (scenario !== 'unsettled-retained') {
            expect(readPaidTargetSinglePostProfile).toHaveBeenCalledTimes(scenario === 'pending-reconciliation' ? 2 : 1);
            expect(readPaidTargetSinglePostProfile).toHaveBeenLastCalledWith(expect.objectContaining({ retainedRunId: retainedRun.runId }));
        }
        expect(getProfilesBatchV2).not.toHaveBeenCalled();
        expect(runProfileRepair).not.toHaveBeenCalled();
        expect(original.current()?.primaryResults).toEqual([failed]);
    });

    function adoptedRelationshipStore(relationshipSourceDeclaredCount?: number) {
        const resolve = vi.fn(async (input: AnalysisV2ProviderRunReservationInput) => ({
            sourceRequestId: '8df77338-2672-4ef2-93fe-13a0683ec9b4',
            sourceJobKey: input.jobKey,
            operationKey: input.operationKey,
            inputHash: input.inputHash,
            logicalProvider: input.logicalProvider,
            actorId: input.actorId,
            credentialSlot: input.credentialSlot,
            maxChargeUsd: input.maxChargeUsd,
            runId: `adopted${input.operationKey.slice(-8)}`,
            actualUsageUsd: 0.1,
            usageReconciledAt: capturedAt,
            ...(relationshipSourceDeclaredCount === undefined ? {} : {
                relationshipSourceDeclaredCount,
            }),
        }));
        return {
            resolve,
            value: { resolve } as AnalysisV2ProviderRunAdoptionStore,
        };
    }

    it('passes the paid relationship lease to the admission RPC caller', async () => {
        const providers = providerStore();
        const admissionRpc = vi.fn(async (
            _name: string,
            params: Record<string, unknown>,
        ) => {
            const admissionInput = {
                workloadRole: params.p_workload_role as 'paid',
                logicalProvider: params.p_logical_provider as 'apify',
                credentialSlot: params.p_credential_slot as string,
                budgetKey: params.p_budget_key as string,
                requestId: params.p_request_id as string,
                jobKey: params.p_job_key as string,
                operationKey: params.p_operation_key as string,
                claimToken: params.p_claim_token as string,
                jobClaimToken: params.p_job_claim_token as string,
                leaseSeconds: params.p_lease_seconds as number,
            };
            return {
                data: {
                    outcome: 'acquired',
                    admissionId: analysisProviderAdmissionId(admissionInput),
                    workloadRole: 'paid',
                    logicalProvider: 'apify',
                    credentialSlot: admissionInput.credentialSlot,
                    budgetKey: admissionInput.budgetKey,
                    requestId: admissionInput.requestId,
                    jobKey: admissionInput.jobKey,
                    operationKey: admissionInput.operationKey,
                    leaseToken: '423e4567-e89b-42d3-a456-426614174000',
                    fence: 1,
                    expiresAt: '2026-09-04T12:00:00.000Z',
                    activeCount: 1,
                    maxActive: 4,
                },
                error: null,
            };
        });
        const admission = createAnalysisProviderAdmissionStore({
            rpc: admissionRpc,
            randomUuid: () => '523e4567-e89b-42d3-a456-426614174000',
        });
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 1,
                followingDeclaredCount: 0,
            })),
            providerRunStore: providers.value,
            providerAdmissionStore: admission,
            getFollowers: vi.fn(async (
                _username: string,
                _limit: number | undefined,
                options?: ScrapeRequestOptions,
            ) => {
                if (options?.providerRun) {
                    await options.providerRun.onBeforeRunStart?.({
                        logicalProvider: options.providerRun.logicalProvider!,
                        actorId: options.providerRun.actorId!,
                        credentialSlot: options.providerRun.credentialSlot!,
                        maxChargeUsd: options.providerRun.maxChargeUsd!,
                    });
                }
                return [{
                    username: 'alice',
                    isPrivate: false,
                    isVerified: false,
                }];
            }),
            getFollowing: vi.fn(async () => []),
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(async () => ({})),
                freezeRelationships: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash,
                    followingResultHash: resultHash,
                    mutualCount: 1,
                    publicCount: 1,
                    privateCount: 0,
                    detailedPublicCount: 0,
                    unscreenedPublicCount: 1,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend',
                    detailedPublicUsernames: [],
                    privateMutualUsernames: [],
                    mutualRows: [],
                })),
            } as unknown as AnalysisV2EvidenceStore,
            env: {
                ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true',
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'apify_v1',
            },
        });

        await executor(stageContext('relationships', state()));

        expect(admissionRpc).toHaveBeenCalledWith(
            'acquire_analysis_provider_admission',
            expect.objectContaining({
                p_workload_role: 'paid',
                p_operation_key: expect.stringMatching(/^relationship-followers:[a-f0-9]{64}$/),
                p_lease_seconds: 12,
            }),
        );
    });

    it('rejects a beta family charge above its frozen budget before reserve or provider I/O', async () => {
        const providers = providerStore();
        const getFollowersMock = vi.fn(async () => []);
        const getFollowingMock = vi.fn(async () => []);
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                accessMode: 'production',
                providerExecutionPolicy: betaProviderPolicy,
                followersDeclaredCount: 1,
                followingDeclaredCount: 1,
            })),
            providerRunStore: providers.value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
            env: betaProviderEnv,
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(),
                freezeRelationships: vi.fn(),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state())))
            .rejects.toThrow('ANALYSIS_BETA_POOL_BUDGET_DRIFT');
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(getFollowersMock).not.toHaveBeenCalled();
        expect(getFollowingMock).not.toHaveBeenCalled();
    });

    it('resumes sufficient adopted relationship Datasets at the current declared count', async () => {
        const adoption = adoptedRelationshipStore();
        const providers = providerStore();
        const rows = [
            { username: 'alice', isPrivate: false, isVerified: false },
            { username: 'bob', isPrivate: false, isVerified: false },
        ];
        const getter = vi.fn(async (
            _username: string,
            _limit?: number,
            options?: ScrapeRequestOptions
        ) => {
            expect(options?.expectedResultCount).toBe(2);
            expect(options?.providerRun?.resumeRunId).toMatch(/^adopted/);
            expect(options?.providerRun).not.toHaveProperty(
                'allowAdoptedRelationshipTruncation'
            );
            return rows;
        });
        const checkpointRelationshipSide = vi.fn(async (input) => ({
            side: input.side,
            sourceStatus: input.source.status,
            revision: 1,
            declaredCount: input.declaredCount,
            collectedCount: input.rows.length,
            coverageBps: 10_000,
            inputHash: input.source.inputHash,
            resultHash,
        }));
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoption.value,
            getFollowers: getter,
            getFollowing: getter,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash,
                    followingResultHash: resultHash,
                    mutualCount: 2,
                    publicCount: 2,
                    privateCount: 0,
                    detailedPublicCount: 2,
                    unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend',
                    detailedPublicUsernames: ['alice', 'bob'],
                    privateMutualUsernames: [],
                })),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state()))).resolves.toBeDefined();
        expect(adoption.resolve).toHaveBeenCalledTimes(2);
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(checkpointRelationshipSide).toHaveBeenCalledTimes(2);
    });

    it('publishes recovery fan-out only when saved private-name input preserves the original key', async () => {
        const adoption = adoptedRelationshipStore(73);
        const providers = providerStore();
        const privateRows = Array.from({ length: 42 }, (_, index) => ({
            username: `priv_${index}`,
            fullName: `Fixture ${index}`,
            isPrivate: true,
            isVerified: false,
        }));
        const publicRows = Array.from({ length: 31 }, (_, index) => ({
            username: `pub_${index}`,
            isPrivate: false,
            isVerified: false,
        }));
        const rows = [...privateRows, ...publicRows];
        const key = createPrivateNameBatchIdentity(privateRows.map(row => ({
            id: analysisV2CandidateId(row.username), username: row.username, fullName: row.fullName,
        })), AI_STAGE_POLICY_V211_VERSION).operationKey;
        const loadRelationshipStaging = vi.fn(async () => ({
            excludedUsername: 'girlfriend',
            detailedPublicUsernames: publicRows.map(row => row.username),
            privateMutualUsernames: privateRows.map(row => row.username),
            privateMutualRows: privateRows,
            mutualRows: rows,
        }));
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                orderScopedCredentialSlot: 'secondary', paidVertexIncidentRecovery: true,
                paidBasicPrivateNameRecoveryKey: key, followersDeclaredCount: 73, followingDeclaredCount: 73,
            })),
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoption.value,
            getFollowers: vi.fn(async () => rows),
            getFollowing: vi.fn(async () => rows),
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(async () => ({ declaredCount: 73, coverageBps: 10_000 })),
                freezeRelationships: vi.fn(async () => ({
                    revision: 1, resultHash, exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash, followingResultHash: resultHash,
                    mutualCount: 73, publicCount: 31, privateCount: 42,
                    detailedPublicCount: 31, unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging,
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state()))).resolves.toBeDefined();
        privateRows.reverse();
        await expect(executor(stageContext('relationships', state())))
            .rejects.toThrow('PAID_BASIC_PRIVATE_NAME_RECOVERY_INPUT_DRIFT');
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it('passes the truncation allowance only through a cross-count adopted binding', async () => {
        const adoption = adoptedRelationshipStore(233);
        const providers = providerStore();
        const rows = Array.from({ length: 232 }, (_, index) => ({
            username: `user_${index.toString().padStart(3, '0')}`,
            isPrivate: false,
            isVerified: false,
        }));
        const getter = vi.fn(async (
            _username: string,
            limit?: number,
            options?: ScrapeRequestOptions
        ) => {
            expect(limit).toBe(232);
            expect(options?.providerRun).toMatchObject({
                resumeRunId: expect.stringMatching(/^adopted/),
                allowAdoptedRelationshipTruncation: true,
                adoptedRelationshipSourceDeclaredCount: 233,
            });
            return rows;
        });
        const checkpointRelationshipSide = vi.fn(async (value) => ({
            side: value.side,
            sourceStatus: value.source.status,
            revision: 1,
            declaredCount: value.declaredCount,
            collectedCount: value.rows.length,
            coverageBps: 10_000,
            inputHash: value.source.inputHash,
            resultHash,
        }));
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 232,
                followingDeclaredCount: 232,
            })),
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoption.value,
            getFollowers: getter,
            getFollowing: getter,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash,
                    followingResultHash: resultHash,
                    mutualCount: 0,
                    publicCount: 0,
                    privateCount: 0,
                    detailedPublicCount: 0,
                    unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend',
                    detailedPublicUsernames: [],
                    privateMutualUsernames: [],
                })),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state()))).resolves.toBeDefined();
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(checkpointRelationshipSide).toHaveBeenCalledTimes(2);
        expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
            declaredCount: 232,
            rows: expect.arrayContaining([expect.objectContaining({ username: 'user_000' })]),
        }));
        expect(checkpointRelationshipSide.mock.calls.map(([value]) => value.rows.length)).toEqual([
            232,
            232,
        ]);
    });

    it('fails closed without a paid fallback when an adopted Dataset is insufficient', async () => {
        const adoption = adoptedRelationshipStore();
        const providers = providerStore();
        const getter = vi.fn(async (
            _username: string,
            _limit?: number,
            options?: ScrapeRequestOptions
        ) => {
            expect(options?.providerRun?.resumeRunId).toMatch(/^adopted/);
            throw new Error(
                'SCRAPING_INCOMPLETE_ERROR: adopted Dataset is below current expected count.'
            );
        });
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoption.value,
            getFollowers: getter,
            getFollowing: getter,
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(),
                freezeRelationships: vi.fn(),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state())))
            .rejects.toThrow('ADOPTION_DATASET_UNAVAILABLE');
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it('collects both exact preflight relationship sides concurrently and builds frozen topology', async () => {
        const starts: string[] = [];
        let release: (() => void) | undefined;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const getter = (side: string) => vi.fn(async () => {
            starts.push(side);
            if (starts.length === 2) release?.();
            await gate;
            return side === 'followers'
                ? [
                    { username: 'alice', isPrivate: false, isVerified: false },
                    { username: 'private_a', isPrivate: true, isVerified: false },
                ]
                : [
                    { username: 'alice', isPrivate: false, isVerified: false },
                    { username: 'private_a', isPrivate: true, isVerified: false },
                ];
        });
        const getFollowersMock = getter('followers');
        const getFollowingMock = getter('following');
        const providers = providerStore();
        const checkpointRelationshipSide = vi.fn(async (input) => ({
            side: input.side,
            sourceStatus: input.source.status,
            revision: 1,
            declaredCount: input.declaredCount,
            collectedCount: input.rows.length,
            coverageBps: 10_000,
            inputHash: input.source.inputHash,
            resultHash,
        }));
        const evidence = {
            checkpointRelationshipSide,
            freezeRelationships: vi.fn(async () => ({
                revision: 1,
                resultHash,
                exclusionDecisionHash: 'f'.repeat(64),
                followersResultHash: resultHash,
                followingResultHash: resultHash,
                mutualCount: 2,
                publicCount: 1,
                privateCount: 1,
                detailedPublicCount: 1,
                unscreenedPublicCount: 0,
            })),
            loadRelationshipStaging: vi.fn(async () => ({
                excludedUsername: 'girlfriend',
                detailedPublicUsernames: ['alice'],
                privateMutualUsernames: ['private_a'],
            })),
        } as unknown as AnalysisV2EvidenceStore;
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            evidenceStore: evidence,
            providerRunStore: providers.value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
            env: {
                APIFY_API_TOKEN_SLOT: 'primary',
                ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'tertiary',
            },
        });

        const result = await executor(stageContext('relationships', state()));

        expect(starts).toEqual(['followers', 'following']);
        expect(getFollowersMock).toHaveBeenCalledWith('target', 2, expect.objectContaining({
            provider: 'apify',
            fallback: false,
            expectedResultCount: 2,
            // Policy-null production relationship work is always bound to the
            // shared secondary slot, even if a staging/global selector says
            // otherwise.  This is the DB admission contract being exercised.
            providerRun: expect.objectContaining({ credentialSlot: 'secondary' }),
        }));
        expect(getFollowingMock).toHaveBeenCalledWith('target', 2, expect.objectContaining({
            provider: 'apify',
            fallback: false,
            expectedResultCount: 2,
            providerRun: expect.objectContaining({ credentialSlot: 'secondary' }),
        }));
        expect(checkpointRelationshipSide).toHaveBeenCalledTimes(2);
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledWith(
            expect.objectContaining({ credentialSlot: 'secondary' })
        );
        expect(result.checkpoint.manifest.profileBatches).toHaveLength(1);
        expect(result.checkpoint.manifest.privateNameBatches).toHaveLength(1);
        const followerOptions = (
            getFollowersMock.mock.calls as unknown as Array<[
                string,
                number,
                Record<string, unknown>,
            ]>
        )[0]?.[2];
        expect(followerOptions).not.toHaveProperty('cookie');
        expect(followerOptions).not.toHaveProperty('cookies');
        expect(followerOptions).not.toHaveProperty('session');
    });

    it('reuses one cached selfhosted_auth result per relationship side without paid runs', async () => {
        const rows = [
            { username: 'alice', isPrivate: false, isVerified: false },
            { username: 'bob', isPrivate: false, isVerified: false },
        ];
        const receipts = new Map<string, AnalysisV2SelfHostedAuthRunReceipt>();
        const receiptStore = {
            load: vi.fn(async (value) => receipts.get(value.operationKey) ?? null),
            checkpoint: vi.fn(async (value) => {
                const receipt = {
                schemaVersion: 1 as const,
                provider: 'selfhosted_auth' as const,
                ...value,
                };
                receipts.set(value.operationKey, receipt);
                return receipt;
            }),
        };
        const getter = vi.fn(async (
            _username: string,
            _limit?: number,
            options?: ScrapeRequestOptions
        ) => {
            expect(options).toMatchObject({
                provider: 'selfhosted_auth',
                fallback: false,
                expectedResultCount: 2,
            });
            await options?.onSelfHostedAuthRunFinished?.({
                provider: 'selfhosted_auth',
                runId: options === undefined
                    ? 'unreachable'
                    : `0123456789abcdef0123456789abcde${getter.mock.calls.length}`,
                accountSlot: 'primary',
            });
            return rows;
        });
        const checkpointRelationshipSide = vi.fn(async (value) => ({
            side: value.side,
            sourceStatus: value.source.status,
            revision: 1,
            declaredCount: value.declaredCount,
            collectedCount: value.rows.length,
            coverageBps: 10_000,
            inputHash: value.source.inputHash,
            resultHash,
        }));
        const providers = providerStore();
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providers.value,
            selfHostedAuthRunStore: receiptStore,
            getFollowers: getter,
            getFollowing: getter,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash,
                    followingResultHash: resultHash,
                    mutualCount: 2,
                    publicCount: 2,
                    privateCount: 0,
                    detailedPublicCount: 2,
                    unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend',
                    detailedPublicUsernames: ['alice', 'bob'],
                    privateMutualUsernames: [],
                })),
            } as unknown as AnalysisV2EvidenceStore,
            env: {
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
        });

        await expect(executor(stageContext('relationships', state()))).resolves.toBeDefined();
        await expect(executor(stageContext('relationships', state()))).resolves.toBeDefined();
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(receiptStore.checkpoint).toHaveBeenCalledTimes(2);
        expect(getter).toHaveBeenCalledTimes(2);
        expect(getter.mock.calls.map(call => call[2]?.selfHostedAuthIdentity)).toEqual(expect.arrayContaining([
            expect.objectContaining({
                operationKey: expect.stringMatching(/^relationship-followers:[a-f0-9]{64}$/),
                inputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
            }),
            expect.objectContaining({
                operationKey: expect.stringMatching(/^relationship-following:[a-f0-9]{64}$/),
                inputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
            }),
        ]));
        expect(checkpointRelationshipSide).toHaveBeenCalledTimes(4);
        expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
            source: expect.objectContaining({ provider: 'selfhosted_auth' }),
        }));
    });

    it('does not spend Apify after a paid selfhosted_auth relationship failure', async () => {
        const getter = vi.fn(async (
            _username: string,
            _limit?: number,
            options?: ScrapeRequestOptions
        ) => {
            if (options?.provider === 'selfhosted_auth') {
                throw new SelfHostedAuthWorkerError('queue_timeout', true, 503);
            }
            throw new Error('paid selfhosted_auth must not call Apify');
        });
        const providers = providerStore();
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providers.value,
            selfHostedAuthRunStore: {
                load: vi.fn(async () => null),
                checkpoint: vi.fn(),
            },
            getFollowers: getter,
            getFollowing: getter,
            evidenceStore: {} as AnalysisV2EvidenceStore,
            env: {
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
        });

        await expect(executor(stageContext('relationships', state())))
            .rejects.toThrow('SELFHOSTED_AUTH_WORKER_ERROR: queue_timeout');
        expect(getter.mock.calls.filter(call => call[2]?.provider === 'apify')).toHaveLength(0);
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it('pins beta relationships to free Apify despite selfhosted_auth global selectors', async () => {
        const rows = [
            { username: 'alice', isPrivate: false, isVerified: false },
            { username: 'bob', isPrivate: false, isVerified: false },
        ];
        const getter = vi.fn(async (
            _username: string,
            _limit?: number,
            options?: ScrapeRequestOptions
        ) => {
            if (options?.provider === 'selfhosted_auth') {
                throw new SelfHostedAuthWorkerError('queue_timeout', true, 503);
            }
            return rows;
        });
        const providers = providerStore();
        const checkpointRelationshipSide = vi.fn(async (value) => ({
            side: value.side,
            sourceStatus: value.source.status,
            revision: 1,
            declaredCount: value.declaredCount,
            collectedCount: value.rows.length,
            coverageBps: 10_000,
            inputHash: value.source.inputHash,
            resultHash,
        }));
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                providerExecutionPolicy: {
                    ...betaProviderPolicy,
                    operationBudgets: {
                        ...betaProviderPolicy.operationBudgets,
                        'relationship-followers': 1,
                        'relationship-following': 1,
                    },
                },
            })),
            providerRunStore: providers.value,
            selfHostedAuthRunStore: {
                load: vi.fn(async () => null),
                checkpoint: vi.fn(),
            },
            getFollowers: getter,
            getFollowing: getter,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash,
                    followingResultHash: resultHash,
                    mutualCount: 2,
                    publicCount: 2,
                    privateCount: 0,
                    detailedPublicCount: 2,
                    unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend',
                    detailedPublicUsernames: ['alice', 'bob'],
                    privateMutualUsernames: [],
                })),
            } as unknown as AnalysisV2EvidenceStore,
            env: {
                ...betaProviderEnv,
                SCRAPER_FOLLOWERS: 'selfhosted_auth',
                SCRAPER_FOLLOWING: 'selfhosted_auth',
                SCRAPER_FALLBACK: 'true',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
        });

        await expect(executor(stageContext('relationships', state()))).resolves.toBeDefined();
        expect(getter.mock.calls.filter(call => call[2]?.provider === 'selfhosted_auth'))
            .toHaveLength(0);
        expect(getter.mock.calls.filter(call => call[2]?.provider === 'apify'))
            .toHaveLength(2);
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledTimes(2);
        expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
            source: expect.objectContaining({ provider: 'apify' }),
        }));
    });

    it('waits for settlement before starting one ledgered replacement for an incomplete relationship run', async () => {
        const rows = [{ username: 'alice', isPrivate: false, isVerified: false }];
        const providers = providerStore();
        const loadStoredRun = providers.load.getMockImplementation()!;
        let settled = false;
        providers.load.mockImplementation(async input => {
            const run = await loadStoredRun(input);
            return run && !settled && input.operationKey.startsWith('relationship-followers:')
                ? { ...run, actualUsageUsd: null, usageReconciledAt: null }
                : run;
        });
        const incomplete = new Error('SCRAPING_INCOMPLETE_ERROR: terminal Actor dataset is incomplete.');
        const getFollowersMock = vi.fn()
            .mockRejectedValueOnce(incomplete)
            .mockRejectedValueOnce(incomplete)
            .mockResolvedValueOnce(rows);
        const getFollowingMock = vi.fn(async () => rows);
        const checkpointRelationshipSide = vi.fn(async (input) => ({
            side: input.side,
            sourceStatus: input.source.status,
            revision: 1,
            declaredCount: input.declaredCount,
            collectedCount: input.rows.length,
            coverageBps: 10_000,
            inputHash: input.source.inputHash,
            resultHash,
        }));
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 1,
                followingDeclaredCount: 1,
            })),
            providerRunStore: providers.value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash,
                    followingResultHash: resultHash,
                    mutualCount: 1,
                    publicCount: 1,
                    privateCount: 0,
                    detailedPublicCount: 1,
                    unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend',
                    detailedPublicUsernames: ['alice'],
                    privateMutualUsernames: [],
                })),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state())))
            .rejects.toThrow('ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY');
        expect(getFollowersMock).toHaveBeenCalledOnce();
        expect(getFollowingMock).toHaveBeenCalledOnce();

        settled = true;
        await executor(stageContext('relationships', state()));

        expect(getFollowersMock).toHaveBeenCalledTimes(3);
        expect(getFollowingMock).toHaveBeenCalledTimes(2);
        const followerBindings = providers.bindAdapterCheckpoint.mock.calls
            .map(([binding]) => binding)
            .filter(binding => binding.operationKey.startsWith('relationship-followers:'));
        expect(followerBindings).toHaveLength(3);
        expect(followerBindings[1]?.operationKey).toBe(followerBindings[0]?.operationKey);
        expect(new Set(followerBindings.map(binding => binding.operationKey)).size).toBe(2);
        expect(new Set(followerBindings.map(binding => binding.inputHash)).size).toBe(2);
        expect(followerBindings[2]).toMatchObject({
            credentialSlot: followerBindings[0]?.credentialSlot,
            maxChargeUsd: followerBindings[0]?.maxChargeUsd,
        });
        expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
            side: 'followers',
            source: expect.objectContaining({
                providerOperationKey: followerBindings[2]?.operationKey,
            }),
        }));
    });

    it('opens the one fixed replacement for an explicitly authorized incomplete adopted Dataset', async () => {
        const rows = [{ username: 'alice', isPrivate: false, isVerified: false }];
        const providers = providerStore();
        let adoptionCalls = 0;
        const adoption: AnalysisV2ProviderRunAdoptionStore = {
            resolve: vi.fn(async (input: AnalysisV2ProviderRunReservationInput) => {
                adoptionCalls += 1;
                if (adoptionCalls !== 1) return null;
                return {
                    sourceRequestId: '8df77338-2672-4ef2-93fe-13a0683ec9b4',
                    sourceJobKey: input.jobKey,
                    operationKey: input.operationKey,
                    inputHash: input.inputHash,
                    logicalProvider: input.logicalProvider,
                    actorId: input.actorId,
                    credentialSlot: 'senary' as const,
                    maxChargeUsd: input.maxChargeUsd,
                    runId: 'AdoptedIncompleteRun123',
                    actualUsageUsd: 0.01,
                    usageReconciledAt: capturedAt,
                    allowRelationshipIncompleteReplacement: true as const,
                };
            }),
        };
        const getFollowersMock = vi.fn(async (
            _username: string,
            _limit?: number,
            options?: ScrapeRequestOptions,
        ): Promise<InstagramFollower[]> => {
            if (options?.providerRun?.resumeRunId === 'AdoptedIncompleteRun123') {
                throw new Error('SCRAPING_INCOMPLETE_ERROR: adopted Dataset is partial.');
            }
            return rows;
        });
        const checkpointRelationshipSide = vi.fn(async (input) => ({
            side: input.side,
            sourceStatus: input.source.status,
            revision: 1,
            declaredCount: input.declaredCount,
            collectedCount: input.rows.length,
            coverageBps: 10_000,
            inputHash: input.source.inputHash,
            resultHash,
        }));
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 1,
                followingDeclaredCount: 0,
                orderScopedCredentialSlot: 'tertiary',
            })),
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoption,
            getFollowers: getFollowersMock,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash,
                    followingResultHash: resultHash,
                    mutualCount: 1,
                    publicCount: 1,
                    privateCount: 0,
                    detailedPublicCount: 1,
                    unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend',
                    detailedPublicUsernames: ['alice'],
                    privateMutualUsernames: [],
                })),
            } as unknown as AnalysisV2EvidenceStore,
            env: {
                SELFHOSTED_AUTH_ENABLED: 'false',
                SCRAPER_FALLBACK: 'false',
                SCRAPER_FOLLOWERS: 'apify',
                SCRAPER_FOLLOWING: 'apify',
                APIFY_TERTIARY_API_TOKEN: 'tertiary-test-token',
                APIFY_SENARY_API_TOKEN: 'senary-test-token',
            },
        });

        await expect(executor(stageContext('relationships', state()))).resolves.toBeDefined();

        expect(getFollowersMock).toHaveBeenCalledTimes(2);
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledTimes(1);
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledWith(expect.objectContaining({
            credentialSlot: 'tertiary',
        }));
        expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
            side: 'followers',
        }));
    });

    it('does not replace an incomplete relationship call without a reconciled succeeded run', async () => {
        const providers = providerStore();
        providers.load.mockResolvedValue(null);
        const incomplete = new Error(
            'SCRAPING_INCOMPLETE_ERROR: provider result is not terminally complete.'
        );
        const getFollowersMock = vi.fn(async (): Promise<InstagramFollower[]> => {
            throw incomplete;
        });
        const getFollowingMock = vi.fn(async (): Promise<InstagramFollower[]> => {
            throw incomplete;
        });
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providers.value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(),
                freezeRelationships: vi.fn(),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state())))
            .rejects.toBe(incomplete);

        expect(getFollowersMock).toHaveBeenCalledOnce();
        expect(getFollowingMock).toHaveBeenCalledOnce();
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledTimes(2);
    });

    it('does not open an Apify replacement for a retained run in the named auth route', async () => {
        const providers = providerStore();
        const incomplete = new Error(
            'SCRAPING_INCOMPLETE_ERROR: legacy relationship dataset is incomplete.'
        );
        providers.load.mockResolvedValue({
            status: 'succeeded',
            runId: 'LEGACYRUN123',
            actualUsageUsd: 0.01,
            usageReconciledAt: capturedAt,
        } as unknown as StoredAnalysisV2ProviderRun);
        const getter = vi.fn(async (): Promise<InstagramFollower[]> => { throw incomplete; });
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providers.value,
            selfHostedAuthRunStore: {
                load: vi.fn(async () => null),
                checkpoint: vi.fn(),
            },
            getFollowers: getter,
            getFollowing: getter,
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(),
                freezeRelationships: vi.fn(),
            } as unknown as AnalysisV2EvidenceStore,
            env: {
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
        });

        await expect(executor(stageContext('relationships', state()))).rejects.toBe(incomplete);
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it.each([
        ['new', 'following'], ['existing', 'following'],
        ['new', 'followers'], ['existing', 'followers'],
    ] as const)(
        'binds the %s %s replacement to one durable identity',
        async (replacementState, side) => {
            const rows = [{ username: 'alice', isPrivate: false, isVerified: false }];
            const providers = providerStore();
            const incomplete = side === 'followers'
                ? new RelationshipCoverageIncompleteError(0, 1)
                : new Error('SCRAPING_INCOMPLETE_ERROR: collected fewer following rows.');
            const operationPrefix = `relationship-${side}:`;
            const originalLoad = providers.load.getMockImplementation()!;
            const bound = () => providers.bindAdapterCheckpoint.mock.calls
                .map(([binding]) => binding)
                .filter(binding => binding.operationKey.startsWith(operationPrefix));
            providers.load.mockImplementation(async (input) => {
                if (
                    replacementState === 'existing'
                    && input.operationKey.startsWith(operationPrefix)
                    && bound().length === 1
                    && bound()[0]?.operationKey !== input.operationKey
                ) {
                    return storedRun({
                        ...bound()[0]!,
                        operationKey: input.operationKey,
                        actorId: APIFY_RELATIONSHIP_ACTOR_ID,
                        maxChargeUsd: 0.02125,
                    });
                }
                return originalLoad(input);
            });
            const executor = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    followersDeclaredCount: 1,
                    followingDeclaredCount: 1,
                })),
                providerRunStore: providers.value,
                getFollowers: vi.fn(async () => { if (side === 'followers') throw incomplete; return rows; }),
                getFollowing: vi.fn(async () => { if (side === 'following') throw incomplete; return rows; }),
                evidenceStore: {
                    checkpointRelationshipSide: vi.fn(async (input) => input),
                    freezeRelationships: vi.fn(),
                } as unknown as AnalysisV2EvidenceStore,
            });

            await expect(executor(stageContext('relationships', state()))).rejects.toBe(incomplete);
            await expect(executor(stageContext('relationships', state()))).rejects.toBe(incomplete);

            const actorId = replacementState === 'new'
                ? APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID
                : APIFY_RELATIONSHIP_ACTOR_ID;
            const maximumCharge = replacementState === 'new' ? 0.002 : 0.02125;
            expect(bound()).toEqual([
                expect.objectContaining({ actorId: APIFY_RELATIONSHIP_ACTOR_ID }),
                expect.objectContaining({ actorId, maxChargeUsd: maximumCharge }),
                expect.objectContaining({ actorId: APIFY_RELATIONSHIP_ACTOR_ID }),
                expect.objectContaining({ actorId, maxChargeUsd: maximumCharge }),
            ]);
            expect(new Set(bound().map(binding => binding.operationKey)).size).toBe(2);
        }
    );

    it.each([
        'primary-complete', 'official-complete', 'both-incomplete',
        'official-unsettled', 'official-schema-error', 'order-scoped',
    ] as const)('fences the paid Coregent fallback for %s', async (scenario) => {
        const providers = providerStore();
        const load = providers.load.getMockImplementation()!;
        let officialSettled = scenario !== 'official-unsettled';
        providers.load.mockImplementation(async input => {
            const run = await load(input);
            if (!officialSettled
                && run?.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID) {
                return { ...run, actualUsageUsd: null, usageReconciledAt: null };
            }
            return run;
        });
        const incomplete = new RelationshipCoverageIncompleteError(98, 100);
        const schemaError = new Error('SCRAPING_SCHEMA_ERROR: invalid official relationship row.');
        const rows = Array.from({ length: 99 }, (_, index) => ({
            username: `account_${index}`,
            isPrivate: false,
            isVerified: false,
        }));
        const checkpointRelationshipSide = vi.fn(async input => input);
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 0, followingDeclaredCount: 100,
                ...(scenario === 'order-scoped' ? { orderScopedCredentialSlot: 'secondary' as const } : {}),
            })),
            providerRunStore: providers.value,
            getFollowing: async (_username, _count, options) => {
                expect(options?.expectedResultCount).toBe(100);
                const actor = options?.providerRun?.actorId;
                if (actor === APIFY_COREGENT_FOLLOWING_ACTOR_ID
                    || (actor === APIFY_RELATIONSHIP_ACTOR_ID && scenario === 'primary-complete')
                    || (actor === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID && scenario === 'official-complete')) {
                    return rows;
                }
                if (actor === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID && scenario === 'official-schema-error') {
                    throw schemaError;
                }
                throw incomplete;
            },
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
            } as unknown as AnalysisV2EvidenceStore,
            env: { ANALYSIS_V2_PAID_FOLLOWING_COREGENT_ENABLED: 'true' },
        });
        const expected = scenario === 'official-unsettled'
            ? 'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY'
            : scenario === 'official-schema-error' ? schemaError.message
                : scenario === 'order-scoped' ? incomplete.message : 'stop after checkpoint';
        const context = stageContext('relationships', state());
        await expect(executor(context)).rejects.toThrow(expected);
        await expect(executor(context)).rejects.toThrow(expected);
        const actors = [APIFY_RELATIONSHIP_ACTOR_ID];
        if (scenario !== 'primary-complete') actors.push(APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID);
        if (scenario === 'both-incomplete') actors.push(APIFY_COREGENT_FOLLOWING_ACTOR_ID);
        const bindings = providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input);
        expect(bindings.map(binding => binding.actorId)).toEqual([...actors, ...actors]);
        expect(new Set(bindings.map(binding => binding.operationKey)).size).toBe(actors.length);
        if (scenario === 'both-incomplete') {
            expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
                side: 'following',
                declaredCount: 100,
                source: expect.objectContaining({ providerOperationKey: bindings[2]?.operationKey }),
                rows: expect.arrayContaining([expect.objectContaining({ username: 'account_98' })]),
            }));
            expect(bindings[2]?.maxChargeUsd).toBe(0.225);
        }
        if (scenario === 'official-unsettled') {
            officialSettled = true;
            await expect(executor(context)).rejects.toThrow('stop after checkpoint');
            const attempts = providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input);
            expect(attempts.filter(input => input.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID))
                .toHaveLength(1);
        }
    });

    it.each(['approved', 'unapproved-official', 'untyped-shortfall'] as const)(
        'opens paid following recovery only with two approved, typed shortfalls (%s)', async scenario => {
            const rows = [{ username: 'alice', isPrivate: false, isVerified: false }];
            const providers = providerStore();
            const adoption: AnalysisV2ProviderRunAdoptionStore = {
                resolve: vi.fn(async input => ({
                    sourceRequestId: '8df77338-2672-4ef2-93fe-13a0683ec9b4',
                    sourceJobKey: input.jobKey,
                    operationKey: input.operationKey,
                    inputHash: input.inputHash,
                    logicalProvider: input.logicalProvider,
                    actorId: input.actorId,
                    credentialSlot: input.credentialSlot,
                    maxChargeUsd: input.maxChargeUsd,
                    runId: input.operationKey.startsWith('relationship-followers:')
                        ? 'SavedFollowers123' : input.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID
                            ? 'SavedOfficial123' : 'SavedFollowing123',
                    actualUsageUsd: 0.01,
                    usageReconciledAt: capturedAt,
                    ...(input.operationKey.startsWith('relationship-following:')
                        && (input.actorId === APIFY_RELATIONSHIP_ACTOR_ID || scenario !== 'unapproved-official')
                        ? { allowRelationshipIncompleteReplacement: true as const } : {}),
                })),
            };
            const executor = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    paidVertexIncidentRecovery: true, orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: 1, followingDeclaredCount: 1,
                })),
                providerRunStore: providers.value,
                providerRunAdoptionStore: adoption,
                getFollowers: async (_username, _count, options) => {
                    expect(options?.providerRun?.resumeRunId).toBe('SavedFollowers123');
                    return rows;
                },
                getFollowing: async (_username, _count, options) => {
                    expect(options?.expectedResultCount).toBe(1);
                    if (options?.providerRun?.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID) return rows;
                    expect(['SavedFollowing123', 'SavedOfficial123']).toContain(options?.providerRun?.resumeRunId);
                    if (scenario === 'untyped-shortfall' && options?.providerRun?.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID) {
                        throw new Error('SCRAPING_INCOMPLETE_ERROR: missing data without verified coverage.');
                    }
                    throw new RelationshipCoverageIncompleteError(0, 1);
                },
                evidenceStore: {
                    checkpointRelationshipSide: vi.fn(async input => input),
                    freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
                } as unknown as AnalysisV2EvidenceStore,
                env: { ANALYSIS_V2_PAID_FOLLOWING_COREGENT_ENABLED: 'true' },
            });
            const attempt = () => executor(stageContext('relationships', state()));
            const approved = scenario === 'approved';
            const expected = approved ? 'stop after checkpoint' : scenario === 'unapproved-official'
                ? 'ADOPTION_DATASET_UNAVAILABLE' : 'missing data without verified coverage';
            await expect(attempt()).rejects.toThrow(expected);
            await expect(attempt()).rejects.toThrow(expected);
            const fresh = providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input);
            expect(fresh.map(input => input.actorId)).toEqual(approved ? [
                APIFY_COREGENT_FOLLOWING_ACTOR_ID, APIFY_COREGENT_FOLLOWING_ACTOR_ID,
            ] : []);
            expect(new Set(fresh.map(input => input.operationKey)).size).toBe(approved ? 1 : 0);
        }
    );

    it.each([true, false])('resumes an approved follower shortfall with at most one official identity (typed=%s)', async typed => {
        const providers = providerStore();
        const adoptedKeys: string[] = [];
        const rows = [{ username: 'alice', isPrivate: false, isVerified: false }];
        const adoption: AnalysisV2ProviderRunAdoptionStore = {
            resolve: vi.fn(async input => {
                const followers = input.operationKey.startsWith('relationship-followers:');
                adoptedKeys.push(input.operationKey);
                return {
                    sourceRequestId: '8df77338-2672-4ef2-93fe-13a0683ec9b4',
                    sourceJobKey: input.jobKey,
                    operationKey: input.operationKey,
                    inputHash: input.inputHash,
                    logicalProvider: input.logicalProvider,
                    actorId: input.actorId,
                    credentialSlot: input.credentialSlot,
                    maxChargeUsd: input.maxChargeUsd,
                    runId: followers ? 'SavedFollowers123' : 'SavedFollowing123',
                    actualUsageUsd: 0.01,
                    usageReconciledAt: capturedAt,
                    ...(followers ? { allowRelationshipIncompleteReplacement: true as const } : {}),
                };
            }),
        };
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                paidVertexIncidentRecovery: true,
                orderScopedCredentialSlot: 'secondary',
                followersDeclaredCount: 1,
                followingDeclaredCount: 1,
            })),
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoption,
            getFollowers: async (_username, _count, options) => {
                if (options?.providerRun?.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID) return rows;
                expect(options?.providerRun?.resumeRunId).toBe('SavedFollowers123');
                throw typed ? new RelationshipCoverageIncompleteError(0, 1)
                    : new Error('SCRAPING_INCOMPLETE_ERROR: missing source evidence.');
            },
            getFollowing: async (_username, _count, options) => {
                expect(options?.providerRun?.resumeRunId).toBe('SavedFollowing123');
                return rows;
            },
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(async input => input),
                freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
            } as unknown as AnalysisV2EvidenceStore,
        });

        for (let delivery = 0; delivery < 2; delivery++) {
            await expect(executor(stageContext('relationships', state())))
                .rejects.toThrow(typed ? 'stop after checkpoint' : 'missing source evidence');
        }
        const fresh = providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input);
        expect(fresh.map(input => input.actorId)).toEqual(typed
            ? [APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID] : []);
        expect(new Set(fresh.map(input => input.operationKey)).size).toBe(typed ? 1 : 0);
        expect(fresh.every(input => !adoptedKeys.includes(input.operationKey))).toBe(true);
    });

    it.each(['standalone', 'old-official-complete', 'old-official-unavailable', 'standalone-short'] as const)(
        'requires two proven saved shortfalls and one independently complete follower list (%s)', async scenario => {
            const providers = providerStore();
            const following = [{ username: 'saved_following', isPrivate: false, isVerified: false }];
            const followerRows = Array.from({ length: 336 }, (_, i) => ({
                username: `follower_${i}`, providerUserId: String(i + 1), isPrivate: false, isVerified: false,
            }));
            const adoption: AnalysisV2ProviderRunAdoptionStore = {
                resolve: vi.fn(async input => {
                    const isFollower = input.operationKey.startsWith('relationship-followers:');
                    return {
                        sourceRequestId: '8df77338-2672-4ef2-93fe-13a0683ec9b4',
                        sourceJobKey: input.jobKey,
                        operationKey: input.operationKey,
                        inputHash: input.inputHash,
                        logicalProvider: input.logicalProvider,
                        actorId: input.actorId,
                        credentialSlot: input.credentialSlot,
                        maxChargeUsd: input.maxChargeUsd,
                        runId: input.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID
                            ? 'SavedOfficial123' : isFollower ? 'SavedFollowers123' : 'SavedFollowing123',
                        actualUsageUsd: 0.01,
                        usageReconciledAt: capturedAt,
                        ...(isFollower ? {
                            allowRelationshipIncompleteReplacement: true as const,
                            allowStandaloneFollowerSupplement: true as const,
                        } : {}),
                    };
                }),
            };
            const checkpointRelationshipSide = vi.fn(async input => input);
            const executor = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'basic', detailedMutualLimit: 300, paidVertexIncidentRecovery: true,
                    orderScopedCredentialSlot: 'secondary', followersDeclaredCount: 339, followingDeclaredCount: 338,
                })),
                providerRunStore: providers.value,
                providerRunAdoptionStore: adoption,
                getFollowers: async (_username, count, options) => {
                    expect(count).toBe(339);
                    const run = options?.providerRun;
                    if (run?.actorId === APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID) {
                        expect(options?.expectedResultCount).toBeUndefined();
                        return scenario === 'standalone-short'
                            ? [...followerRows.slice(0, 335), followerRows[0]!] : followerRows;
                    }
                    expect(run?.resumeRunId).toBe(run?.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID
                        ? 'SavedOfficial123' : 'SavedFollowers123');
                    if (run?.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID) {
                        if (scenario === 'old-official-complete') return followerRows;
                        if (scenario === 'old-official-unavailable') throw new Error('Dataset unavailable');
                    }
                    throw new RelationshipCoverageIncompleteError(335, 339);
                },
                getFollowing: async (_username, _count, options) => {
                    expect(options?.providerRun?.resumeRunId).toBe('SavedFollowing123');
                    return following;
                },
                evidenceStore: {
                    checkpointRelationshipSide,
                    freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
                } as unknown as AnalysisV2EvidenceStore,
            });
            const expected = scenario === 'old-official-unavailable' ? 'ADOPTION_DATASET_UNAVAILABLE'
                : scenario === 'standalone-short' ? '335 unique of 339' : 'stop after checkpoint';
            for (let delivery = 0; delivery < 2; delivery++) {
                await expect(executor(stageContext('relationships', state()))).rejects.toThrow(expected);
            }
            const fresh = providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input);
            const usesStandalone = scenario === 'standalone' || scenario === 'standalone-short';
            expect(fresh.map(input => input.actorId)).toEqual(usesStandalone
                ? [APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID, APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID] : []);
            expect(new Set(fresh.map(input => input.operationKey)).size).toBe(usesStandalone ? 1 : 0);
            expect(fresh.every(input => input.maxChargeUsd === 0.4437 && input.credentialSlot === 'secondary')).toBe(true);
            const followerWrites = checkpointRelationshipSide.mock.calls
                .map(([input]) => input).filter(input => input.side === 'followers');
            expect(followerWrites).toHaveLength(scenario === 'standalone' || scenario === 'old-official-complete' ? 2 : 0);
            expect(followerWrites.every(write => write.rows.length === 336 && !write.source.primaryProviderRun)).toBe(true);
        }
    );

    it.each(['covered', 'short', 'unsettled', 'nologin-missing', 'official-unavailable', 'second-covered', 'second-short'] as const)(
        'uses one independent Coregent follower identity after the three retained lists (%s)', async scenario => {
            const providers = providerStore();
            const second = scenario.startsWith('second-');
            const declared = second ? 358 : 363;
            const qualifying = second ? 355 : 360;
            const covered = scenario === 'covered' || scenario === 'second-covered';
            const short = scenario === 'short' || scenario === 'second-short';
            const request = requestContext({
                planId: 'basic', detailedMutualLimit: 300, paidVertexIncidentRecovery: true,
                paidBasicCoregentFollowers: true, orderScopedCredentialSlot: 'secondary',
                followersDeclaredCount: declared, followingDeclaredCount: second ? 331 : 263,
            });
            const nologin = storedRun({
                requestId: request.requestId, jobKey: 'track:relationships:collect', claimToken,
                operationKey: `relationship-followers:${'a'.repeat(64)}`, inputHash: 'a'.repeat(64),
                actorId: APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID, logicalProvider: 'apify',
                credentialSlot: 'secondary', maxChargeUsd: second ? 0.4684 : 0.4749,
            });
            const loadStored = providers.load.getMockImplementation()!;
            providers.load.mockImplementation(async input => {
                const found = await loadStored(input);
                if (found) return scenario === 'unsettled' && found.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID
                    ? { ...found, usageReconciledAt: null, actualUsageUsd: null } : found;
                return scenario === 'nologin-missing' ? null : nologin;
            });
            const adoption: AnalysisV2ProviderRunAdoptionStore = {
                resolve: vi.fn(async input => ({
                    sourceRequestId: '8df77338-2672-4ef2-93fe-13a0683ec9b4', sourceJobKey: input.jobKey,
                    operationKey: input.operationKey, inputHash: input.inputHash, logicalProvider: input.logicalProvider,
                    actorId: input.actorId, credentialSlot: input.credentialSlot, maxChargeUsd: input.maxChargeUsd,
                    runId: input.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID ? 'SavedOfficial123' : 'SavedPrimary123',
                    actualUsageUsd: 0.01, usageReconciledAt: capturedAt,
                    allowRelationshipIncompleteReplacement: true as const, allowStandaloneFollowerSupplement: true as const,
                })),
            };
            const rows = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({
                username: `${prefix}_${i}`, providerUserId: String(i + 1), isPrivate: false, isVerified: false,
            }));
            const checkpointRelationshipSide = vi.fn(async input => input);
            const getFollowing = vi.fn();
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(request),
                providerRunStore: providers.value, providerRunAdoptionStore: adoption, getFollowing,
                getFollowers: async (_username, count, options) => {
                    expect(count).toBe(declared);
                    switch (options?.providerRun?.actorId) {
                        case APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID:
                            expect(options.expectedResultCount).toBeUndefined();
                            return rows('old', 300);
                        case APIFY_COREGENT_FOLLOWING_ACTOR_ID:
                            expect(options.expectedResultCount).toBe(declared);
                            return rows('coregent', short ? qualifying - 1 : qualifying);
                        case APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID:
                            if (scenario === 'official-unavailable') throw new Error('dataset unavailable');
                            throw new RelationshipCoverageIncompleteError(qualifying - 3, declared);
                        default:
                            throw new RelationshipCoverageIncompleteError(qualifying - 3, declared);
                    }
                },
                evidenceStore: {
                    checkpointRelationshipSide,
                    freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
                } as unknown as AnalysisV2EvidenceStore,
            });
            const expected = covered ? 'stop after checkpoint'
                : short ? `${qualifying - 1} unique of ${declared}`
                    : scenario === 'unsettled' ? 'RECONCILIATION_NOT_READY' : 'ADOPTION_DATASET_UNAVAILABLE';
            for (let delivery = 0; delivery < 2; delivery++) {
                await expect(execute(stageContext('relationships', state()))).rejects.toThrow(expected);
            }
            const coregentBindings = providers.bindAdapterCheckpoint.mock.calls
                .map(([input]) => input).filter(input => input.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID);
            const reachesCoregent = !['nologin-missing', 'official-unavailable'].includes(scenario);
            expect(coregentBindings).toHaveLength(reachesCoregent ? 2 : 0);
            expect(new Set(coregentBindings.map(input => input.operationKey)).size).toBe(reachesCoregent ? 1 : 0);
            expect(coregentBindings.every(input => input.maxChargeUsd === (second ? 0.5475 : 0.55375)
                && input.credentialSlot === 'secondary')).toBe(true);
            expect(getFollowing).not.toHaveBeenCalled();
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(covered ? 2 : 0);
            expect(checkpointRelationshipSide.mock.calls.every(([input]) => input.side === 'followers'
                && input.rows.length === qualifying && input.rows.every((row: InstagramFollower) => row.username.startsWith('coregent_'))
                && !input.source.primaryProviderRun)).toBe(true);
        }
    );

    it.each(['covered', 'short', 'awaiting-target', 'official-unavailable', 'following-short'] as const)(
        'rebuilds the original Basic relationship checkpoints before one independent Coregent call (%s)', async scenario => {
            const providers = providerStore();
            const request = requestContext({
                paidVertexIncidentRecovery: true, orderScopedCredentialSlot: 'secondary',
                followersDeclaredCount: 313, followingDeclaredCount: 297,
                paidBasicCoregentRetainedFollowers: scenario === 'awaiting-target' ? 'awaiting_target' : 'ready',
            });
            const adoption: AnalysisV2ProviderRunAdoptionStore = {
                resolve: vi.fn(async input => ({
                    sourceRequestId: '8df77338-2672-4ef2-93fe-13a0683ec9b4', sourceJobKey: input.jobKey,
                    operationKey: input.operationKey, inputHash: input.inputHash, logicalProvider: input.logicalProvider,
                    actorId: input.actorId, credentialSlot: input.credentialSlot, maxChargeUsd: input.maxChargeUsd,
                    runId: input.operationKey.startsWith('relationship-following:') ? 'SavedFollowing123'
                        : input.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID ? 'SavedOfficial123' : 'SavedPrimary123',
                    actualUsageUsd: 0.1, usageReconciledAt: capturedAt,
                    allowRelationshipIncompleteReplacement: true as const, allowStandaloneFollowerSupplement: true as const,
                })),
            };
            const rows = (prefix: string, size: number) => Array.from({ length: size }, (_, i) => ({
                username: `${prefix}_${i}`, isVerified: false, isPrivate: false,
            }));
            const checkpointRelationshipSide = vi.fn(async input => input);
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(request), providerRunStore: providers.value,
                providerRunAdoptionStore: adoption,
                getFollowing: async (_username, count, options) => {
                    expect(count).toBe(297);
                    expect(options?.providerRun?.resumeRunId).toBe('SavedFollowing123');
                    if (scenario === 'following-short') throw new RelationshipCoverageIncompleteError(294, 297);
                    return rows('following', 297);
                },
                getFollowers: async (_username, count, options) => {
                    expect(count).toBe(313);
                    const binding = options?.providerRun;
                    if (binding?.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID) {
                        expect(binding.maxChargeUsd).toBe(0.49125);
                        expect(checkpointRelationshipSide.mock.calls[0]?.[0].side).toBe('following');
                        return rows('coregent', scenario === 'short' ? 309 : 310);
                    }
                    expect(binding?.actorId).not.toBe(APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID);
                    expect(binding?.resumeRunId).toBe(binding?.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID
                        ? 'SavedOfficial123' : 'SavedPrimary123');
                    if (binding?.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID && scenario === 'official-unavailable') {
                        throw new Error('dataset unavailable');
                    }
                    throw new RelationshipCoverageIncompleteError(305, 313);
                },
                evidenceStore: {
                    checkpointRelationshipSide,
                    freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
                } as unknown as AnalysisV2EvidenceStore,
            });
            const expected = {
                covered: 'stop after checkpoint', short: '309 unique of 313',
                'awaiting-target': 'RECONCILIATION_NOT_READY',
                'official-unavailable': 'ADOPTION_DATASET_UNAVAILABLE',
                'following-short': '294 unique of 297',
            }[scenario];
            await expect(execute(stageContext('relationships', state()))).rejects.toThrow(expected);
            const bindings = providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input.actorId);
            expect(bindings).toEqual(scenario === 'covered' || scenario === 'short' ? [APIFY_COREGENT_FOLLOWING_ACTOR_ID] : []);
            const writtenSides = checkpointRelationshipSide.mock.calls.map(([input]) => input.side);
            expect(writtenSides).toEqual(scenario === 'covered' ? ['following', 'followers']
                : scenario === 'following-short' ? [] : ['following']);
        }
    );

    it.each(['covered', 'short', 'saved-complete', 'saved-unavailable', 'second-covered', 'second-short',
        'plus-covered', 'plus-short', 'plus-saved-unavailable',
        'pair-covered', 'pair-short', 'pair-saved-complete', 'pair-saved-unavailable', 'pair-blocked'] as const)(
        'reuses the original paid follower receipts before considering Coregent (%s)', async scenario => {
            const providers = providerStore();
            const second = scenario.startsWith('second-');
            const plus = scenario.startsWith('plus-');
            const pair = scenario.startsWith('pair-');
            const blocked = scenario === 'pair-blocked';
            const planId = plus ? 'plus' : pair ? 'basic' : 'standard';
            const declared = plus ? 1080 : pair ? 193 : second ? 694 : 302;
            const qualifying = plus ? 1070 : pair ? 192 : second ? 688 : 299;
            const covered = scenario.endsWith('covered');
            const short = scenario.endsWith('short');
            const unavailable = scenario.endsWith('saved-unavailable');
            const savedComplete = scenario.endsWith('saved-complete');
            const canonical = canonicalProviderInput(['relationship-v2', 'followers', 'target',
                String(declared), planId, 'apify-no-cookie']);
            const oldInputs = pair ? [
                [canonicalProviderInput(['relationship-official-followers-recovery-v1', canonical]),
                    APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, 0.386],
                [canonicalProviderInput(['relationship-paid-follower-pair-primary-v1', canonical]),
                    APIFY_RELATIONSHIP_ACTOR_ID, 0.16405],
            ] as const : [
                [canonical, APIFY_RELATIONSHIP_ACTOR_ID, plus ? 0.918 : second ? 0.5899 : 0.2567],
                [canonicalProviderInput(['relationship-incomplete-replacement-v1', canonical]),
                    APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, plus ? 2.16 : second ? 1.388 : 0.604],
            ] as const;
            const oldRuns = new Map(oldInputs.map(([providerInput, actorId, maxChargeUsd]) => {
                const operationKey = createAnalysisV2ProviderOperationKey('relationship-followers', providerInput);
                return [operationKey, storedRun({
                    requestId, jobKey: 'track:relationships:collect', claimToken, operationKey,
                    inputHash: createAnalysisV2ProviderInputHash(providerInput), actorId, maxChargeUsd,
                    logicalProvider: 'apify', credentialSlot: 'secondary',
                })];
            }));
            const originalLoad = providers.load.getMockImplementation()!;
            providers.load.mockImplementation(async input => oldRuns.get(input.operationKey) ?? await originalLoad(input));
            const originalBind = providers.bindAdapterCheckpoint.getMockImplementation()!;
            const starts: string[] = [];
            providers.bindAdapterCheckpoint.mockImplementation(async input => {
                const old = oldRuns.get(input.operationKey);
                if (old) return {
                    stored: null,
                    checkpoint: {
                        actorId: old.actorId, resumeRunId: old.runId!, maxChargeUsd: old.maxChargeUsd,
                        logicalProvider: 'apify', credentialSlot: 'secondary', onBeforeRunStart: vi.fn(), onRunStarted: vi.fn(),
                    },
                };
                starts.push(input.actorId);
                return originalBind(input);
            });
            const checkpointRelationshipSide = vi.fn(async input => input);
            const getFollowing = vi.fn();
            const resumedActors: string[] = [];
            const getFollowerRows = (size: number) => Array.from({ length: size }, (_, i) => ({
                username: `follower_${i}`, isVerified: false, isPrivate: false,
            }));
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId, detailedMutualLimit: plus ? 900 : pair ? 300 : 600,
                    ...(pair ? { paidBasicCoregentExhaustedFollowerPair: blocked ? 'blocked' : 'ready' }
                        : plus ? { paidPlusCoregentFollowers: true } : { paidStandardCoregentFollowers: true }),
                    orderScopedCredentialSlot: 'secondary', followersDeclaredCount: declared,
                    followingDeclaredCount: plus ? 340 : pair ? 343 : second ? 318 : 448,
                })),
                providerRunStore: providers.value, getFollowing,
                getFollowers: async (_username, count, options) => {
                    expect(count).toBe(declared);
                    const binding = options?.providerRun;
                    if (binding?.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID) {
                        expect(binding.maxChargeUsd).toBe(plus ? 1.45 : pair ? 0.34125 : second ? 0.9675 : 0.4775);
                        expect(options?.expectedResultCount).toBe(declared);
                        return getFollowerRows(short ? qualifying - 1 : qualifying);
                    }
                    expect(binding?.resumeRunId).toBeTruthy();
                    resumedActors.push(binding!.actorId!);
                    const unavailableActor = pair ? APIFY_RELATIONSHIP_ACTOR_ID : APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID;
                    if (binding?.actorId === unavailableActor && unavailable) {
                        throw new Error('dataset unavailable');
                    }
                    return getFollowerRows(savedComplete ? qualifying : plus ? 1040 : pair ? 191 : second ? 602 : 294);
                },
                evidenceStore: {
                    checkpointRelationshipSide,
                    freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
                } as unknown as AnalysisV2EvidenceStore,
            });
            await expect(execute(stageContext('relationships', state({ planId })))).rejects.toThrow(
                short ? `${qualifying - 1} unique of ${declared}`
                    : unavailable || blocked ? 'ADOPTION_DATASET_UNAVAILABLE' : 'stop after checkpoint');
            expect(starts).toEqual(covered || short ? [APIFY_COREGENT_FOLLOWING_ACTOR_ID] : []);
            if (pair) expect(resumedActors).toEqual(blocked ? [] : oldInputs
                .slice(0, savedComplete ? 1 : undefined)
                .map(([, actorId]) => actorId));
            expect(getFollowing).not.toHaveBeenCalled();
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(covered || savedComplete ? 1 : 0);
        }
    );

    it.each([
        'covered', 'short', 'blocked', 'unsettled', 'nologin-covered', 'nologin-short',
        '1920-covered', '1920-short', '1920-waiting',
    ] as const)(
        'collects one independent paid CoderX following list with the native Apify checkpoint (%s)', async scenario => {
            const noLogin = scenario.startsWith('nologin-');
            const recovery1920 = scenario.startsWith('1920-');
            const declared = recovery1920 ? 267 : 358;
            const minimum = recovery1920 ? 265 : 355;
            const waiting = scenario === '1920-waiting';
            const blocked = scenario === 'blocked';
            const short = scenario.endsWith('short');
            const covered = scenario.endsWith('covered');
            const providers = providerStore();
            if (scenario === 'unsettled') {
                const prior = providers.load.getMockImplementation()!;
                providers.load.mockImplementation(async input => {
                    const stored = await prior(input);
                    return stored ? { ...stored, actualUsageUsd: null, usageReconciledAt: null } : null;
                });
            }
            const getFollowers = vi.fn();
            const getFollowing = vi.fn(async (_target: string, limit?: number, options?: ScrapeRequestOptions) => {
                expect(limit).toBe(declared);
                expect(options).toMatchObject({
                    provider: noLogin ? 'apify' : 'coderx', fallback: false,
                    ...(!noLogin ? { expectedResultCount: declared } : {}),
                    providerRun: { actorId: noLogin ? 'nologin/instagram-followers-scraper' : CODERX_RELATIONSHIP_ACTOR_ID,
                        credentialSlot: 'secondary', logicalProvider: 'apify', maxChargeUsd: noLogin ? 0.4684 : recovery1920 ? 0.3491 : 0.4674,
                        ...(!noLogin ? { requireVerifiedActorInput: true } : {}) },
                });
                return Array.from({ length: short ? minimum - 1 : minimum }, (_, index) => ({
                    username: `following_${index}`, providerUserId: String(index + 1),
                    isPrivate: false, isVerified: false,
                }));
            });
            const checkpointRelationshipSide = vi.fn(async input => input);
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    ...(recovery1920
                        ? { paidBasic1920FollowingRecovery: waiting ? 'waiting_target' as const : 'ready' as const }
                        : { paidBasicCoderXFollowing: blocked ? 'blocked' as const : 'ready' as const }),
                    ...(noLogin ? { paidBasic1700FollowingRepair: true as const } : {}),
                    orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: recovery1920 ? 267 : 331, followingDeclaredCount: declared,
                })),
                providerRunStore: providers.value, getFollowers, getFollowing,
                evidenceStore: {
                    checkpointRelationshipSide,
                    freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
                } as unknown as AnalysisV2EvidenceStore,
            });
            await expect(execute(stageContext('relationships', state()))).rejects.toThrow(
                blocked ? 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'
                    : scenario === 'unsettled' || waiting ? 'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY'
                        : short ? `${minimum - 1} unique of ${declared}` : 'stop after checkpoint',
            );
            expect(getFollowers).not.toHaveBeenCalled();
            expect(getFollowing).toHaveBeenCalledTimes(blocked || waiting ? 0 : 1);
            expect(providers.bindAdapterCheckpoint).toHaveBeenCalledTimes(blocked || waiting ? 0 : 1);
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(covered ? 1 : 0);
            if (covered) {
                expect(checkpointRelationshipSide.mock.calls[0]?.[0]).toMatchObject({
                    side: 'following', declaredCount: declared, source: { provider: 'apify', status: 'collected' },
                });
            }
        }
    );

    it.each([
        ...(['covered', 'short_followers', 'short_following', 'waiting_target', 'blocked', 'unsettled', 'over_cap'] as const)
            .map(scenario => ({ plan: 'basic' as const, scenario })),
        ...(['covered', 'short_followers', 'short_following', 'blocked', 'unsettled', 'over_cap'] as const)
            .map(scenario => ({ plan: 'standard' as const, scenario })),
        ...(['covered', 'short_followers', 'short_following', 'waiting_target', 'blocked', 'unsettled', 'over_cap'] as const)
            .map(scenario => ({ plan: 'basic' as const, scenario, historicalAdmission: true as const })),
        ...(['covered', 'short_followers', 'short_following', 'waiting_target', 'unsettled', 'over_cap'] as const)
            .map(scenario => ({ plan: 'basic' as const, scenario, officialFollowersFirst: true as const })),
        ...(['covered', 'short_followers', 'short_following', 'blocked', 'unsettled', 'over_cap'] as const)
            .map(scenario => ({ plan: 'basic' as const, scenario, retainedTarget: true as const })),
    ])(
        'keeps both scoped fallback sides uncommitted until coverage and costs pass ($plan / $scenario)', async testCase => {
            const { plan, scenario } = testCase;
            const standard = plan === 'standard';
            const historicalAdmission = 'historicalAdmission' in testCase;
            const retainedTarget = 'retainedTarget' in testCase;
            const officialFollowersFirst = 'officialFollowersFirst' in testCase || retainedTarget;
            const [followers, following, minimumFollowers, minimumFollowing, followersCap, followingCap] = retainedTarget
                ? [380, 357, 377, 354, 0.76, 0.54625]
                : officialFollowersFirst ? [50, 50, 50, 50, 0.1, 0.1625]
                : historicalAdmission ? [137, 159, 136, 158, 0.27125, 0.29875]
                    : standard ? [428, 357, 424, 354, 0.635, 0.54625] : [113, 295, 112, 293, 0.24125, 0.46875];
            const providers = providerStore();
            const load = providers.load.getMockImplementation()!;
            providers.load.mockImplementation(async identity => {
                const stored = await load(identity);
                if (!stored || !identity.operationKey.startsWith('relationship-following:')) return stored;
                if (scenario === 'unsettled') return { ...stored, actualUsageUsd: null, usageReconciledAt: null };
                return scenario === 'over_cap' ? { ...stored, actualUsageUsd: followingCap + 0.00001 } : stored;
            });

            const collect = (side: 'followers' | 'following', limit: number, cap: number, qualifying: number) => vi.fn(
                async (_target: string, declared?: number, options?: ScrapeRequestOptions) => {
                    expect(declared).toBe(limit);
                    expect(options).toMatchObject({
                        provider: 'apify', fallback: false, expectedResultCount: limit,
                        providerRun: { actorId: officialFollowersFirst && side === 'followers'
                            ? APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID : APIFY_COREGENT_FOLLOWING_ACTOR_ID,
                            credentialSlot: 'secondary', logicalProvider: 'apify', maxChargeUsd: cap },
                    });
                    return Array.from({ length: qualifying - (scenario === `short_${side}` ? 1 : 0) },
                        (_, index) => ({ username: `${side}_${index}`, providerUserId: String(index + 1),
                            isPrivate: false, isVerified: false }));
                },
            );
            const getFollowers = collect('followers', followers, followersCap, minimumFollowers);
            const getFollowing = collect('following', following, followingCap, minimumFollowing);
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after both checkpoints'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: plan, detailedMutualLimit: standard ? 600 : 300,
                    ...(standard ? { paidStandardCoregentDual: scenario === 'blocked' ? 'blocked' : 'ready' }
                        : { paidVertexIncidentRecovery: retainedTarget ? undefined : true, paidBasicCoregentDual: scenario === 'blocked'
                            || scenario === 'waiting_target' ? scenario : 'ready' }),
                    orderScopedCredentialSlot: 'secondary', followersDeclaredCount: followers, followingDeclaredCount: following,
                })),
                providerRunStore: providers.value, getFollowers, getFollowing,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });
            const noProvider = scenario === 'blocked' || scenario === 'waiting_target';
            await expect(execute(stageContext('relationships', state({ planId: plan })))).rejects.toThrow({
                covered: 'stop after both checkpoints',
                short_followers: `${minimumFollowers - 1} unique of ${followers}`,
                short_following: `${minimumFollowing - 1} unique of ${following}`,
                blocked: 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
                waiting_target: 'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY',
                unsettled: 'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY',
                over_cap: 'SCRAPING_BUDGET_ERROR',
            }[scenario]);
            expect(getFollowers).toHaveBeenCalledTimes(noProvider ? 0 : 1);
            expect(getFollowing).toHaveBeenCalledTimes(noProvider ? 0 : 1);
            expect(providers.bindAdapterCheckpoint).toHaveBeenCalledTimes(noProvider ? 0 : 2);
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(scenario === 'covered' ? 2 : 0);
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'covered' ? 1 : 0);
            if (scenario === 'covered') {
                expect(checkpointRelationshipSide.mock.calls.map(([input]) => input.side).sort())
                    .toEqual(['followers', 'following']);
            }
        }
    );

    it.each(['covered', 'short', 'archive_drift', 'blocked'] as const)(
        'uses only retained followers and one scoped Standard following operation (%s)', async scenario => {
            const eventOrder: string[] = [];
            const providers = providerStore(eventOrder);
            const rows = (prefix: string, n: number) => Array.from({ length: n }, (_, index) => ({
                username: `${prefix}_${index}`, isPrivate: false, isVerified: false,
            }));
            const loadPaidStandard0416RetainedFollowers = vi.fn(async () => {
                if (scenario === 'archive_drift') throw new Error('ADOPTION_DATASET_UNAVAILABLE');
                return rows('followers', 426);
            });
            const getFollowers = vi.fn();
            const getFollowing = vi.fn(async (_target: string, declared?: number, options?: ScrapeRequestOptions) => {
                expect(declared).toBe(357);
                expect(options).toMatchObject({ provider: 'coderx', fallback: false, expectedResultCount: 357,
                    providerRun: { actorId: CODERX_RELATIONSHIP_ACTOR_ID, credentialSlot: 'secondary',
                        maxChargeUsd: 0.4661, requireVerifiedActorInput: true, serverStartErrorsAreAmbiguous: true } });
                return rows('following', scenario === 'short' ? 353 : 354);
            });
            const checkpointRelationshipSide = vi.fn(async input => {
                eventOrder.push(`saved:${input.side}`);
                return input;
            });
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'standard', detailedMutualLimit: 600, orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: 428, followingDeclaredCount: 357,
                    paidStandard0416CoderXFollowing: scenario === 'blocked' ? 'blocked' : 'ready',
                })),
                getFollowers, getFollowing, loadPaidStandard0416RetainedFollowers,
                providerRunStore: providers.value,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });
            await expect(execute(stageContext('relationships', state({ planId: 'standard' })))).rejects.toThrow({
                covered: 'stop after freeze',
                short: '353 unique of 357',
                archive_drift: 'ADOPTION_DATASET_UNAVAILABLE',
                blocked: 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
            }[scenario]);
            expect(getFollowers).not.toHaveBeenCalled();
            const canStart = scenario === 'covered' || scenario === 'short';
            expect(getFollowing).toHaveBeenCalledTimes(canStart ? 1 : 0);
            expect(eventOrder).toEqual(scenario === 'covered'
                ? ['saved:followers', 'bind:relationship-following', 'saved:following']
                : scenario === 'short' ? ['saved:followers', 'bind:relationship-following'] : []);
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'covered' ? 1 : 0);
        },
    );

    it.each(['ready', 'blocked', 'archive_drift'] as const)(
        'uses both stored Standard sides without a new provider operation (%s)', async scenario => {
            const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({
                username: `${prefix}_${index}`, isPrivate: false, isVerified: false,
            }));
            const policy = 'allow_missing_10_v1' as const;
            const providers = providerStore();
            const getFollowers = vi.fn();
            const getFollowing = vi.fn();
            const loadPaidStandard0416RetainedFollowers = vi.fn(async () => rows('followers', 426));
            const loadPaidStandard0416RetainedFollowing = vi.fn(async () => {
                if (scenario === 'archive_drift') throw new Error('ADOPTION_DATASET_UNAVAILABLE');
                return rows('following', 353);
            });
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'standard', detailedMutualLimit: 600, orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: 428, followingDeclaredCount: 357, relationshipCoveragePolicy: policy,
                    paidStandard0416OfficialArchive: scenario === 'blocked' ? 'blocked' : 'ready',
                })),
                getFollowers, getFollowing, loadPaidStandard0416RetainedFollowers, loadPaidStandard0416RetainedFollowing,
                providerRunStore: providers.value,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });
            await expect(execute(stageContext('relationships', state({ planId: 'standard' })))).rejects.toThrow({
                ready: 'stop after freeze',
                archive_drift: 'ADOPTION_DATASET_UNAVAILABLE',
                blocked: 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
            }[scenario]);
            expect(getFollowers).not.toHaveBeenCalled();
            expect(getFollowing).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
            if (scenario === 'ready') {
                expect(checkpointRelationshipSide.mock.calls.map(([input]) => [
                    input.side, input.rows.length, input.relationshipCoveragePolicy,
                ])).toEqual([['followers', 426, policy], ['following', 353, policy]]);
                expect(freezeRelationships).toHaveBeenCalledOnce();
            } else {
                expect(checkpointRelationshipSide).not.toHaveBeenCalled();
                expect(freezeRelationships).not.toHaveBeenCalled();
            }
        },
    );

    const coregentBothArchiveCases = [
        { scope: '0501', followers: 363, following: 381, followersCount: 359, followingCount: 378,
            excludedUsername: 'girlfriend', runSha: BASIC_0501_COREGENT_ARCHIVE_RECEIPT },
        { scope: '1332', followers: 175, following: 158, followersCount: 174, followingCount: 158,
            excludedUsername: null, runSha: BASIC_1332_COREGENT_ARCHIVE_RECEIPT },
    ] as const;
    it.each(coregentBothArchiveCases.flatMap(scope =>
        (['ready', 'blocked', 'archive_drift'] as const).map(scenario => ({ ...scope, scenario })),
    ))('checkpoints the Basic BOTH archive without a new provider run ($scope, $scenario)', async ({
        scope, scenario, followers, following, followersCount, followingCount, excludedUsername, runSha,
    }) => {
        const providers = providerStore();
        const getFollowers = vi.fn();
        const getFollowing = vi.fn();
        const checkpointRelationshipSide = vi.fn(async input => input);
        const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
        const loadArchive = vi.fn(async () => {
            if (scenario === 'archive_drift') throw new Error('ADOPTION_DATASET_UNAVAILABLE');
            return ([
                { side: 'followers', declaredCount: followers, count: followersCount },
                { side: 'following', declaredCount: following, count: followingCount },
            ] as const).map(({ side, declaredCount, count }) => ({
                side, declaredCount, runSha,
                rows: Array.from({ length: count }, (_, index) => ({
                    username: index === 0 && excludedUsername ? excludedUsername : `${side}_${index}`,
                    isPrivate: false, isVerified: false,
                })),
            }));
        });
        const execute = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                planId: 'basic', detailedMutualLimit: 300, orderScopedCredentialSlot: 'secondary',
                followersDeclaredCount: followers, followingDeclaredCount: following, excludedUsername,
                relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
                [scope === '0501' ? 'paidBasic0501CoregentArchive' : 'paidBasic1332CoregentArchive']:
                    scenario === 'blocked' ? 'blocked' : 'ready',
            })),
            getFollowers, getFollowing,
            [scope === '0501' ? 'loadPaidBasic0501CoregentArchive' : 'loadPaidBasic1332CoregentArchive']: loadArchive,
            providerRunStore: providers.value,
            evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
        });
        const dagState = state({ girlfriendExclusion: {
            decisionHash: 'e'.repeat(64), excludedCount: excludedUsername === null ? 0 : 1,
        } });
        await expect(execute(stageContext('relationships', dagState))).rejects.toThrow({
            ready: 'stop after freeze',
            blocked: 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
            archive_drift: 'ADOPTION_DATASET_UNAVAILABLE',
        }[scenario]);
        expect(getFollowers).not.toHaveBeenCalled();
        expect(getFollowing).not.toHaveBeenCalled();
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(loadArchive).toHaveBeenCalledTimes(scenario === 'blocked' ? 0 : 1);
        if (scenario === 'ready') {
            expect(checkpointRelationshipSide.mock.calls.map(([input]) => [
                input.side, input.declaredCount, input.rows.length, input.relationshipCoveragePolicy,
                input.source.providerRunId, input.rows[0].username,
            ])).toEqual([
                ['followers', followers, followersCount, RELATIONSHIP_COVERAGE_POLICY, runSha, excludedUsername ?? 'followers_0'],
                ['following', following, followingCount, RELATIONSHIP_COVERAGE_POLICY, runSha, excludedUsername ?? 'following_0'],
            ]);
            expect(freezeRelationships).toHaveBeenCalledOnce();
        } else {
            expect(checkpointRelationshipSide).not.toHaveBeenCalled();
            expect(freezeRelationships).not.toHaveBeenCalled();
        }
    });

    it.each(['covered', 'short', 'blocked', 'old_policy'] as const)(
        'keeps the stored following side and runs only the scoped Standard followers operation (%s)', async scenario => {
            const eventOrder: string[] = [];
            const providers = providerStore(eventOrder);
            const getFollowing = vi.fn();
            const getFollowers = vi.fn(async (_target: string, declared?: number, options?: ScrapeRequestOptions) => {
                expect(declared).toBe(694);
                expect(options).toMatchObject({
                    provider: 'coderx', fallback: false, expectedResultCount: 694,
                    relationshipCoveragePolicy: 'allow_missing_10_v1',
                    providerRun: {
                        actorId: CODERX_RELATIONSHIP_ACTOR_ID, credentialSlot: 'secondary',
                        maxChargeUsd: 0.9042, requireVerifiedActorInput: true, serverStartErrorsAreAmbiguous: true,
                    },
                });
                return Array.from({ length: scenario === 'short' ? 683 : 684 }, (_, index) => ({
                    username: `followers_${index}`, isPrivate: false, isVerified: false,
                }));
            });
            const checkpointRelationshipSide = vi.fn(async input => {
                eventOrder.push(`saved:${input.side}`);
                return input;
            });
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'standard', detailedMutualLimit: 600, orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: 694, followingDeclaredCount: 318,
                    relationshipCoveragePolicy: scenario === 'old_policy' ? undefined : 'allow_missing_10_v1',
                    paidStandard1053CoderXFollowers: scenario === 'blocked' ? 'blocked' : 'ready',
                })),
                getFollowing, getFollowers, providerRunStore: providers.value,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });
            await expect(execute(stageContext('relationships', state({ planId: 'standard' })))).rejects.toThrow({
                covered: 'stop after freeze',
                short: '683 unique of 694',
                blocked: 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
                old_policy: 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
            }[scenario]);
            expect(getFollowing).not.toHaveBeenCalled();
            expect(getFollowers).toHaveBeenCalledTimes(scenario === 'covered' || scenario === 'short' ? 1 : 0);
            expect(eventOrder).toEqual(scenario === 'covered'
                ? ['bind:relationship-followers', 'saved:followers']
                : scenario === 'short' ? ['bind:relationship-followers'] : []);
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'covered' ? 1 : 0);
        },
    );

    it.each(['ready', 'blocked', 'wrong_count'] as const)(
        'uses the approved Standard union without starting another relationship run (%s)', async scenario => {
            const events: string[] = [];
            const providers = providerStore(events);
            const getFollowing = vi.fn();
            const getFollowers = vi.fn();
            const loadPaidStandard1053FollowerUnion = vi.fn(async () =>
                Array.from({ length: 660 }, (_, index) => ({ username: `followers_${index}`, isPrivate: false, isVerified: false })));
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'standard', detailedMutualLimit: 600, orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: 694, followingDeclaredCount: scenario === 'wrong_count' ? 319 : 318,
                    relationshipCoveragePolicy: 'allow_missing_10_v1',
                    paidStandard1053FollowerUnion: scenario === 'blocked' ? 'blocked' : 'ready',
                })),
                getFollowing, getFollowers, loadPaidStandard1053FollowerUnion, providerRunStore: providers.value,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });

            await expect(execute(stageContext('relationships', state({ planId: 'standard' })))).rejects.toThrow(
                scenario === 'ready' ? 'stop after freeze' : 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
            );
            expect(getFollowing).not.toHaveBeenCalled();
            expect(getFollowers).not.toHaveBeenCalled();
            expect(events).toEqual([]);
            expect(loadPaidStandard1053FollowerUnion).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            if (scenario === 'ready') {
                expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
                    side: 'followers', declaredCount: 694, relationshipCoveragePolicy: 'allow_missing_10_v1',
                    paidStandard1053FollowerUnion: true,
                    source: expect.objectContaining({
                        provider: 'apify',
                        providerRunId: '5722d4d39b9202fb7c48174c1fec6e965356a97ffcdc5925919559d2da6455f9',
                    }),
                }));
                expect(checkpointRelationshipSide.mock.calls[0]?.[0].rows).toHaveLength(660);
            }
        },
    );

    it.each(['ready', 'blocked', 'wrong_count'] as const)(
        'uses the approved Plus union without starting another relationship run (%s)', async scenario => {
            const events: string[] = [];
            const providers = providerStore(events);
            const getFollowing = vi.fn();
            const getFollowers = vi.fn();
            const loadPaidPlus1037FollowerUnion = vi.fn(async () =>
                Array.from({ length: 1044 }, (_, index) => ({ username: `followers_${index}`, isPrivate: false, isVerified: false })));
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'plus', detailedMutualLimit: 900, excludedUsername: null, orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: 1080, followingDeclaredCount: scenario === 'wrong_count' ? 341 : 340,
                    relationshipCoveragePolicy: 'allow_missing_10_v1',
                    paidPlus1037FollowerUnion: scenario === 'blocked' ? 'blocked' : 'ready',
                })),
                getFollowing, getFollowers, loadPaidPlus1037FollowerUnion, providerRunStore: providers.value,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });

            await expect(execute(stageContext('relationships', state({
                planId: 'plus', girlfriendExclusion: { decisionHash: 'e'.repeat(64), excludedCount: 0 },
            })))).rejects.toThrow(
                scenario === 'ready' ? 'stop after freeze' : 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
            );
            expect(getFollowing).not.toHaveBeenCalled();
            expect(getFollowers).not.toHaveBeenCalled();
            expect(events).toEqual([]);
            expect(loadPaidPlus1037FollowerUnion).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            if (scenario === 'ready') {
                expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
                    side: 'followers', declaredCount: 1080, relationshipCoveragePolicy: 'allow_missing_10_v1',
                    paidPlus1037FollowerUnion: true,
                    source: expect.objectContaining({
                        provider: 'apify',
                        providerRunId: 'b283a8d2624932a1f0f194fa2d3bf73f515bbb0fbc8c6d029dfd29563328ab57',
                    }),
                }));
                expect(checkpointRelationshipSide.mock.calls[0]?.[0].rows).toHaveLength(1044);
            }
        },
    );

    it.each(['ready', 'blocked', 'wrong_count'] as const)(
        'checks only the reused Basic following side against normal coverage (%s)', async scenario => {
            const events: string[] = [];
            const providers = providerStore(events);
            const getFollowing = vi.fn();
            const getFollowers = vi.fn();
            const loadPaidBasic170053FollowingArchives = vi.fn(async () =>
                Array.from({ length: 348 }, (_, index) => ({ username: `following_${index}`, isPrivate: false, isVerified: false })));
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: 331, followingDeclaredCount: scenario === 'wrong_count' ? 359 : 358,
                    relationshipCoveragePolicy: 'allow_missing_10_v1',
                    paidBasic170053FollowingArchives: scenario === 'blocked' ? 'blocked' : 'ready',
                })),
                getFollowing, getFollowers, loadPaidBasic170053FollowingArchives, providerRunStore: providers.value,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });

            await expect(execute(stageContext('relationships', state()))).rejects.toThrow(
                scenario === 'ready' ? 'stop after freeze' : 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
            );
            expect(getFollowing).not.toHaveBeenCalled();
            expect(getFollowers).not.toHaveBeenCalled();
            expect(events).toEqual([]);
            expect(loadPaidBasic170053FollowingArchives).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            if (scenario === 'ready') {
                const saved = checkpointRelationshipSide.mock.calls[0]?.[0];
                expect(saved).toMatchObject({
                    side: 'following', declaredCount: 358, relationshipCoveragePolicy: 'allow_missing_10_v1',
                    source: { provider: 'apify', providerRunId: 'd1ba1c4b5d268ab566ca0f9c7487eed939b0061bf527e78149dedcbc82f04b55' },
                });
                expect(saved.rows).toHaveLength(348);
            }
        },
    );

    const sequentialRelationshipCases = [
        { followers: 292, following: 285, followersMinimum: 290, followingMinimum: 283,
            followersCap: 0.465, followingCap: 0.45625, followersActor: APIFY_COREGENT_FOLLOWING_ACTOR_ID, nologin: false },
        { followers: 137, following: 159, followersMinimum: 136, followingMinimum: 158,
            followersCap: 0.274, followingCap: 0.2097, followersActor: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, nologin: true },
        { followers: 50, following: 50, followersMinimum: 50, followingMinimum: 50,
            followersCap: 0.1625, followingCap: 0.068, followersActor: APIFY_COREGENT_FOLLOWING_ACTOR_ID, nologin: true },
    ] as const;
    it.each(sequentialRelationshipCases.flatMap(scope =>
        (['covered', 'short_following', 'unsettled_following', 'uncommitted_following', 'short_followers'] as const)
            .map(scenario => ({ ...scope, scenario })),
    ))('starts the scoped followers operation only after following is persisted ($followers, $scenario)', async ({
        followers, following, followersMinimum, followingMinimum, followersCap, followingCap, followersActor, nologin, scenario,
    }) => {
        const providers = providerStore();
        const load = providers.load.getMockImplementation()!;
        providers.load.mockImplementation(async identity => {
            const stored = await load(identity);
            return stored && scenario === 'unsettled_following' && identity.operationKey.startsWith('relationship-following:')
                ? { ...stored, actualUsageUsd: null, usageReconciledAt: null }
                : stored;
        });
        const sequence: string[] = [];
        const getSide = (side: 'followers' | 'following', expected: number, required: number, maxChargeUsd: number) => vi.fn(
            async (_target: string, declared?: number, options?: ScrapeRequestOptions) => {
                expect(declared).toBe(expected);
                const nologinFollowing = nologin && side === 'following';
                const actorId = side === 'followers' ? followersActor
                    : nologinFollowing ? APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID : APIFY_COREGENT_FOLLOWING_ACTOR_ID;
                expect(options).toMatchObject({ provider: 'apify', fallback: false,
                    providerRun: { actorId, credentialSlot: 'secondary', maxChargeUsd } });
                expect(options?.expectedResultCount).toBe(nologinFollowing ? undefined : expected);
                sequence.push(side);
                return Array.from({ length: required - (scenario === `short_${side}` ? 1 : 0) },
                    (_, index) => ({ username: `${side}_${index}`, providerUserId: String(index + 1),
                        isPrivate: false, isVerified: false }));
            },
        );
        const checkpointRelationshipSide = vi.fn(async input => {
            sequence.push(`stored_${input.side}`);
            if (input.side === 'following' && scenario === 'uncommitted_following') throw new Error('following was not stored');
            return input;
        });
        const freezeRelationships = vi.fn(async () => { throw new Error('stop after both checkpoints'); });
        const execute = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({ paidBasicCoregentDual: 'ready',
                orderScopedCredentialSlot: 'secondary', followersDeclaredCount: followers, followingDeclaredCount: following,
                ...(nologin ? { paidBasicNologinRelationshipRepair: true } : {}) })),
            providerRunStore: providers.value,
            getFollowing: getSide('following', following, followingMinimum, followingCap),
            getFollowers: getSide('followers', followers, followersMinimum, followersCap),
            evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
        });
        await expect(execute(stageContext('relationships', state()))).rejects.toThrow({
            covered: 'stop after both checkpoints', short_following: `${followingMinimum - 1} unique of ${following}`,
            unsettled_following: 'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY',
            uncommitted_following: 'following was not stored', short_followers: `${followersMinimum - 1} unique of ${followers}`,
        }[scenario]);
        expect(sequence).toEqual({
            covered: ['following', 'stored_following', 'followers', 'stored_followers'],
            short_following: ['following'], unsettled_following: ['following'],
            uncommitted_following: ['following', 'stored_following'],
            short_followers: ['following', 'stored_following', 'followers'],
        }[scenario]);
        expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'covered' ? 1 : 0);
    });

    it.each([
        { followers: 137, following: 159, followersMinimum: 136, followingMinimum: 158,
            followersActor: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, followersCap: 0.274, followingCap: 0.085 },
        { followers: 50, following: 50, followersMinimum: 50, followingMinimum: 50,
            followersActor: APIFY_COREGENT_FOLLOWING_ACTOR_ID, followersCap: 0.1625, followingCap: 0.03 },
    ].flatMap(scope => (['covered', 'short_following', 'pending_following'] as const)
        .map(scenario => ({ ...scope, scenario }))))
    ('collects the recovery sides concurrently and prioritizes an unsettled run ($followers, $scenario)', async scope => {
        const providers = providerStore();
        const expectedRows = (side: string, size: number) => Array.from({ length: size }, (_, index) => ({
            username: `${side}_${index}`, providerUserId: String(index + 1), isPrivate: false, isVerified: false,
        }));
        let releaseFollowers!: () => void;
        const followingEntered = new Promise<void>(resolve => { releaseFollowers = resolve; });
        const getFollowers = vi.fn(async (_target: string, limit?: number, options?: ScrapeRequestOptions) => {
            expect(limit).toBe(scope.followers);
            expect(options?.providerRun).toMatchObject({
                actorId: scope.followersActor, maxChargeUsd: scope.followersCap, credentialSlot: 'secondary',
            });
            await followingEntered;
            expect(options?.providerRun?.startCancellationSignal?.aborted).toBe(false);
            return expectedRows('followers', scope.followersMinimum - Number(scope.scenario === 'pending_following'));
        });
        const getFollowing = vi.fn(async (_target: string, limit?: number, options?: ScrapeRequestOptions) => {
            expect(limit).toBe(scope.following);
            expect(options?.providerRun).toMatchObject({
                actorId: APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID, maxChargeUsd: scope.followingCap, credentialSlot: 'secondary',
            });
            releaseFollowers();
            if (scope.scenario === 'pending_following') throw new Error('SCRAPING_RUN_PENDING_ERROR: fixture');
            return expectedRows('following', scope.followingMinimum - Number(scope.scenario === 'short_following'));
        });
        const checkpointRelationshipSide = vi.fn(async input => input);
        const freezeRelationships = vi.fn(async () => { throw new Error('complete pair checkpointed'); });
        const execute = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                paidBasicCoregentDual: 'ready', paidBasicNologinRelationshipRepair: true,
                paidBasicParallelRelationshipRepair: true, orderScopedCredentialSlot: 'secondary',
                followersDeclaredCount: scope.followers, followingDeclaredCount: scope.following,
            })),
            providerRunStore: providers.value, getFollowers, getFollowing,
            evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(execute(stageContext('relationships', state()))).rejects.toThrow({
            covered: 'complete pair checkpointed',
            short_following: `${scope.followingMinimum - 1} unique of ${scope.following}`,
            pending_following: 'SCRAPING_RUN_PENDING_ERROR',
        }[scope.scenario]);
        expect(getFollowers).toHaveBeenCalledOnce();
        expect(getFollowing).toHaveBeenCalledOnce();
        expect(checkpointRelationshipSide.mock.calls.map(([input]) => input.side).sort())
            .toEqual({ covered: ['followers', 'following'], short_following: ['followers'], pending_following: [] }[scope.scenario]);
        expect(freezeRelationships).toHaveBeenCalledTimes(scope.scenario === 'covered' ? 1 : 0);
    });

    const firstPaidFollowerCases = (['0251', '1746'] as const).flatMap(order =>
        (['complete', 'missing-following', 'following-drift', 'short-followers'] as const)
            .map(scenario => ({ order, scenario })),
    );
    it.each(firstPaidFollowerCases)(
        'reads and checkpoints settled following before the first paid followers ($order $scenario)', async ({ order, scenario }) => {
            const official = order === '1746';
            const followingDeclared = official ? 295 : 357;
            const followingSaved = official ? 293 : 356;
            const followingCap = official ? 0.46875 : 0.54625;
            const followersDeclared = official ? 113 : 380;
            const minFollowers = official ? 112 : 377;
            const providers = providerStore();
            const { load, bindAdapterCheckpoint } = providers;
            const original = bindAdapterCheckpoint.getMockImplementation()!;
            const existingRunId = 'Fixture0251Following';
            const target = requestContext().targetUsername;
            const followingInput = canonicalProviderInput([
                'relationship-coregent-following-v1',
                canonicalProviderInput(['relationship-v2', 'following', target, String(followingDeclared), 'basic', 'apify-no-cookie']),
            ]);
            const followingKey = createAnalysisV2ProviderOperationKey('relationship-following', followingInput);
            const existing = { ...storedRun({
                requestId, jobKey: 'track:relationships:collect', claimToken,
                operationKey: followingKey, inputHash: createAnalysisV2ProviderInputHash(followingInput),
                logicalProvider: 'apify', actorId: APIFY_COREGENT_FOLLOWING_ACTOR_ID,
                credentialSlot: 'secondary', maxChargeUsd: followingCap,
            }), actualUsageUsd: followingSaved / 1000, runId: existingRunId };
            const priorLoad = load.getMockImplementation()!;
            load.mockImplementation(input => input.operationKey.startsWith('relationship-following:')
                ? Promise.resolve(scenario === 'missing-following' ? null : existing) : priorLoad(input));
            bindAdapterCheckpoint.mockImplementation(async input => {
                const result = await original(input);
                if (!input.operationKey.startsWith('relationship-following:')) return result;
                expect(input.maxChargeUsd).toBe(followingCap);
                return { ...result, checkpoint: {
                    ...result.checkpoint, resumeRunId: existingRunId,
                } };
            });
            const makeRows = (n: number) => Array.from({ length: n }, (_, index) => ({
                username: `profile_${index}`, isPrivate: false, isVerified: false,
            }));
            const checkpointRelationshipSide = vi.fn(async input => input);
            const getFollowing = vi.fn(async (_target: string, limit?: number, options?: ScrapeRequestOptions) => {
                expect(limit).toBe(followingDeclared);
                expect(options?.providerRun?.resumeRunId).toBe(existingRunId);
                return makeRows(scenario === 'following-drift' ? followingSaved + (official ? 1 : -1) : followingSaved);
            });
            const getFollowers = vi.fn(async (_target: string, limit?: number, options?: ScrapeRequestOptions) => {
                expect(limit).toBe(followersDeclared);
                expect(options?.providerRun).toMatchObject({
                    actorId: official ? APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID : APIFY_COREGENT_FOLLOWING_ACTOR_ID,
                    maxChargeUsd: official ? 0.226 : 0.575,
                });
                expect(checkpointRelationshipSide.mock.calls).toHaveLength(1);
                expect(checkpointRelationshipSide.mock.calls[0]?.[0]).toMatchObject({
                    side: 'following', source: { providerRunId: existingRunId },
                });
                return makeRows(scenario === 'short-followers' ? minFollowers - 1 : minFollowers);
            });
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    paidBasicCoregentDual: 'ready',
                    ...(official ? { paidBasic1746OfficialFollowers: true, paidVertexIncidentRecovery: true }
                        : { paidBasic0251CoregentFollowers: true }),
                    orderScopedCredentialSlot: 'secondary',
                    followersDeclaredCount: followersDeclared, followingDeclaredCount: followingDeclared,
                })),
                providerRunStore: providers.value, getFollowers, getFollowing,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });
            await expect(execute(stageContext('relationships', state()))).rejects.toThrow({
                complete: 'stop after freeze', 'short-followers': `${minFollowers - 1} unique of ${followersDeclared}`,
                'missing-following': 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
                'following-drift': 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
            }[scenario]);
            const startsFollowerStage = scenario === 'complete' || scenario === 'short-followers';
            expect(getFollowers).toHaveBeenCalledTimes(startsFollowerStage ? 1 : 0);
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(
                scenario === 'complete' ? 2 : scenario === 'short-followers' ? 1 : 0,
            );
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'complete' ? 1 : 0);
        },
    );

    it.each(['exact', 'missing-followers', 'rebind-drift', 'short-followers', 'excess-followers', 'following-drift'] as const)(
        'uses only the retained 02:51 relationship receipts for the approved follower count (%s)', async scenario => {
            const providers = providerStore();
            const context = requestContext({ paidBasicCoregentDual: 'ready', paidBasic0251CoregentFollowers: true,
                paidBasic0251RetainedPair: true, orderScopedCredentialSlot: 'secondary',
                followersDeclaredCount: 380, followingDeclaredCount: 357 });
            const prior = Object.fromEntries((['following', 'followers'] as const).map(side => {
                const following = side === 'following';
                const input = canonicalProviderInput([
                    `relationship-coregent-${side}-v1`,
                    canonicalProviderInput(['relationship-v2', side, context.targetUsername,
                        following ? '357' : '380', 'basic', 'apify-no-cookie']),
                ]);
                const operationKey = createAnalysisV2ProviderOperationKey(`relationship-${side}`, input);
                return [operationKey, { ...storedRun({
                    requestId, jobKey: 'track:relationships:collect', claimToken, operationKey,
                    inputHash: createAnalysisV2ProviderInputHash(input), logicalProvider: 'apify', actorId: APIFY_COREGENT_FOLLOWING_ACTOR_ID,
                    credentialSlot: 'secondary', maxChargeUsd: following ? 0.54625 : 0.575,
                }), actualUsageUsd: following ? 0.356 : 0.376 }];
            }));
            providers.load.mockImplementation(async ({ operationKey }) => (
                scenario === 'missing-followers' && operationKey.startsWith('relationship-followers:') ? null : prior[operationKey] ?? null
            ));
            const bind = providers.bindAdapterCheckpoint.getMockImplementation()!;
            providers.bindAdapterCheckpoint.mockImplementation(async input => {
                const result = await bind(input);
                const resumeRunId = scenario === 'rebind-drift' && input.operationKey.startsWith('relationship-followers:')
                    ? undefined : prior[input.operationKey]?.runId ?? undefined;
                return { ...result, checkpoint: { ...result.checkpoint, resumeRunId } };
            });
            const read = (side: 'followers' | 'following', n: number) => vi.fn(
                async (_target: string, limit?: number, options?: ScrapeRequestOptions) => {
                    const stored = Object.values(prior).find(run => run.operationKey.startsWith(`relationship-${side}:`))!;
                    const following = side === 'following';
                    expect(limit).toBe(following ? 357 : 380);
                    expect(options?.expectedResultCount).toBe(following ? 357 : undefined);
                    expect(options?.providerRun).toMatchObject({ resumeRunId: stored.runId, maxChargeUsd: stored.maxChargeUsd });
                    expect(options?.providerRun?.onCostRunFinished).toBeUndefined();
                    expect(() => options?.providerRun?.onBeforeRunStart?.({
                        logicalProvider: 'apify', actorId: stored.actorId, credentialSlot: 'secondary', maxChargeUsd: stored.maxChargeUsd,
                    })).toThrow('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                    return Array.from({ length: n }, (_, index) => ({
                        username: `member_${index}`, isPrivate: false, isVerified: false,
                    }));
                },
            );
            const getFollowing = read('following', scenario === 'following-drift' ? 355 : 356);
            const getFollowers = read('followers', scenario === 'short-followers' ? 375 : scenario === 'excess-followers' ? 377 : 376);
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(context), providerRunStore: providers.value, getFollowing, getFollowers,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });
            await expect(execute(stageContext('relationships', state()))).rejects.toThrow(
                scenario === 'exact' ? 'stop after freeze' : 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'
            );
            expect(getFollowing).toHaveBeenCalledOnce();
            expect(getFollowers).toHaveBeenCalledTimes(['exact', 'short-followers', 'excess-followers'].includes(scenario) ? 1 : 0);
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(scenario === 'exact' ? 2 : scenario === 'following-drift' ? 0 : 1);
            if (scenario === 'exact') {
                expect(checkpointRelationshipSide.mock.calls[0]?.[0]).toMatchObject({ side: 'following', declaredCount: 357 });
                expect(checkpointRelationshipSide.mock.calls[1]?.[0]).toMatchObject({ side: 'followers', declaredCount: 380,
                    paidBasic0251RetainedPair: true });
            }
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'exact' ? 1 : 0);
        },
    );

    it.each(['exact', 'missing-receipt', 'cost-drift', 'rebind-drift', 'start-reserved', 'post-read-drift', 'wrong-count'] as const)(
        'only reads the retained official followers for the approved 18:50 Basic order (%s)', async scenario => {
            const providers = providerStore();
            const context = requestContext({
                paidBasic1850FollowerWaiver: true, paidBasicCoregentExhaustedFollowerPair: 'ready',
                orderScopedCredentialSlot: 'secondary', followersDeclaredCount: 193, followingDeclaredCount: 343,
            });
            const input = canonicalProviderInput([
                'relationship-official-followers-recovery-v1',
                canonicalProviderInput(['relationship-v2', 'followers', context.targetUsername, '193', 'basic', 'apify-no-cookie']),
            ]);
            const operationKey = createAnalysisV2ProviderOperationKey('relationship-followers', input);
            const receipt = {
                ...storedRun({
                    requestId, jobKey: 'track:relationships:collect', claimToken, operationKey,
                    inputHash: createAnalysisV2ProviderInputHash(input), logicalProvider: 'apify',
                    actorId: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, credentialSlot: 'secondary', maxChargeUsd: 0.386,
                }),
                actualUsageUsd: scenario === 'cost-drift' ? 0.2675 : 0.2674,
            };
            let read = false;
            providers.load.mockImplementation(async query => {
                if (query.operationKey !== operationKey || scenario === 'missing-receipt') return null;
                return scenario === 'post-read-drift' && read ? { ...receipt, runId: 'OtherFixtureRun' } : receipt;
            });
            const bind = providers.bindAdapterCheckpoint.getMockImplementation()!;
            providers.bindAdapterCheckpoint.mockImplementation(async identity => {
                const result = await bind(identity);
                return {
                    ...result,
                    checkpoint: {
                        ...result.checkpoint,
                        resumeRunId: scenario === 'rebind-drift' ? 'OtherFixtureRun' : receipt.runId!,
                        startReserved: scenario === 'start-reserved',
                    },
                };
            });
            const getFollowers = vi.fn(async (_target: string, limit?: number, options?: ScrapeRequestOptions) => {
                expect(limit).toBe(193);
                expect(options).toMatchObject({ fallback: false, provider: 'apify' });
                expect(options?.expectedResultCount).toBeUndefined();
                expect(options?.providerRun).toMatchObject({
                    resumeRunId: receipt.runId, actorId: receipt.actorId,
                    credentialSlot: 'secondary', maxChargeUsd: 0.386,
                });
                expect(options?.providerRun?.onRunStarted).toBeUndefined();
                expect(options?.providerRun?.onCostRunFinished).toBeUndefined();
                expect(() => options?.providerRun?.onBeforeRunStart?.({
                    logicalProvider: 'apify', actorId: receipt.actorId, credentialSlot: 'secondary', maxChargeUsd: 0.386,
                })).toThrow('ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE');
                read = true;
                return Array.from({ length: 191 }, (_, index) => ({
                    username: `member_${scenario === 'wrong-count' && index === 190 ? 0 : index}`,
                    isPrivate: false, isVerified: false,
                }));
            });
            const getFollowing = vi.fn();
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after freeze'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(context), providerRunStore: providers.value, getFollowers, getFollowing,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });
            await expect(execute(stageContext('relationships', state()))).rejects.toThrow(
                scenario === 'exact' ? 'stop after freeze' : 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'
            );
            const exact = scenario === 'exact';
            expect(getFollowing).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).toHaveBeenCalledTimes(
                scenario === 'missing-receipt' || scenario === 'cost-drift' ? 0 : 1,
            );
            expect(getFollowers).toHaveBeenCalledTimes(exact || scenario === 'wrong-count' || scenario === 'post-read-drift' ? 1 : 0);
            expect(freezeRelationships).toHaveBeenCalledTimes(exact ? 1 : 0);
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(exact ? 1 : 0);
            if (exact) {
                expect(checkpointRelationshipSide.mock.calls[0]?.[0]).toMatchObject({
                    side: 'followers', declaredCount: 193, paidBasic1850FollowerWaiver: true,
                    source: { providerRunId: receipt.runId, providerOperationKey: operationKey },
                });
            }
        },
    );

    it.each(['ready', 'blocked', 'waiting_target', 'missing_archive'] as const)(
        'uses only verified stored relationship evidence on the scoped Basic recovery (%s)', async scenario => {
            const providers = providerStore();
            const getFollowers = vi.fn();
            const getFollowing = vi.fn();
            const loadPaidBasicRetainedRelationships = vi.fn(async () => {
                if (scenario === 'missing_archive') throw new Error('ADOPTION_DATASET_UNAVAILABLE');
                const makeRows = (count: number) => Array.from({ length: count }, (_, index) => ({
                    username: `fixture_${index}`, isPrivate: false, isVerified: false,
                }));
                return { followers: makeRows(377), following: makeRows(375) };
            });
            const checkpointRelationshipSide = vi.fn(async input => input);
            const freezeRelationships = vi.fn(async () => { throw new Error('stop after both checkpoints'); });
            const execute = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    paidVertexIncidentRecovery: true,
                    paidBasicRetainedRelationships: scenario === 'missing_archive' ? 'ready' : scenario,
                    orderScopedCredentialSlot: 'secondary', followersDeclaredCount: 380, followingDeclaredCount: 378,
                })),
                providerRunStore: providers.value, getFollowers, getFollowing, loadPaidBasicRetainedRelationships,
                evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            });

            await expect(execute(stageContext('relationships', state()))).rejects.toThrow({
                ready: 'stop after both checkpoints',
                blocked: 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE',
                waiting_target: 'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY',
                missing_archive: 'ADOPTION_DATASET_UNAVAILABLE',
            }[scenario]);
            expect(getFollowers).not.toHaveBeenCalled();
            expect(getFollowing).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
            expect(loadPaidBasicRetainedRelationships).toHaveBeenCalledTimes(
                scenario === 'ready' || scenario === 'missing_archive' ? 1 : 0
            );
            expect(checkpointRelationshipSide).toHaveBeenCalledTimes(scenario === 'ready' ? 2 : 0);
            expect(freezeRelationships).toHaveBeenCalledTimes(scenario === 'ready' ? 1 : 0);
            if (scenario === 'ready') {
                expect(checkpointRelationshipSide.mock.calls.map(([side]) => [
                    side.side, side.declaredCount, side.rows.length, side.source.provider,
                ])).toEqual([['followers', 380, 377, 'apify'], ['following', 378, 375, 'apify']]);
            }
        }
    );

    it.each([
        { followers: 137, following: 159, retainedSides: ['following'] as const },
        { followers: 50, following: 50, retainedSides: ['followers', 'following'] as const },
    ])('checkpoints only the authorized archive sides without starting paid actors ($followers)', async scope => {
        const providers = providerStore();
        const getFollowers = vi.fn();
        const getFollowing = vi.fn();
        const checkpointRelationshipSide = vi.fn(async input => input);
        const freezeRelationships = vi.fn(async () => { throw new Error('retained sides checkpointed'); });
        const sources = scope.retainedSides.map(side => ({
            side,
            declaredCount: side === 'followers' ? scope.followers : scope.following,
            runSha: (side === 'followers' ? 'a' : 'b').repeat(64),
            rows: [{ username: 'fixture_retained', isPrivate: false, isVerified: false }],
        }));
        const loader = vi.fn().mockResolvedValue(sources);
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                paidBasicCoregentDual: 'blocked',
                paidVertexIncidentRecovery: true,
                paidBasicRetainedToleranceRepair: true,
                relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
                orderScopedCredentialSlot: 'secondary',
                followersDeclaredCount: scope.followers,
                followingDeclaredCount: scope.following,
            })),
            providerRunStore: providers.value,
            getFollowers,
            getFollowing,
            loadPaidBasicRetainedToleranceRelationships: loader,
            evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state()))).rejects.toThrow('retained sides checkpointed');
        expect(loader).toHaveBeenCalledWith('target', scope.followers, scope.following, expect.any(Object));
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(getFollowers).not.toHaveBeenCalled();
        expect(getFollowing).not.toHaveBeenCalled();
        expect(checkpointRelationshipSide.mock.calls.map(([input]) => [
            input.side, input.source.providerRunId, input.relationshipCoveragePolicy,
        ])).toEqual(sources.map(source => [source.side, source.runSha, RELATIONSHIP_COVERAGE_POLICY]));
        expect(freezeRelationships).toHaveBeenCalledOnce();
    });

    it('refuses conflicting, over-counted, and incomplete follower evidence', () => {
        const rows = Array.from({ length: 101 }, (_, index) => ({
            username: `account_${index}`,
            providerUserId: String(index + 1),
            isPrivate: false,
            isVerified: false,
        }));
        const primary = rows.slice(0, 98);
        expect(() => mergeFollowerSnapshots(primary, rows.slice(80, 98), 100))
            .toThrow(RelationshipCoverageIncompleteError);
        expect(() => mergeFollowerSnapshots(primary, rows.slice(80, 101), 100))
            .toThrow('follower snapshots cannot be attributed to the same list');
        expect(() => mergeFollowerSnapshots(primary, [
            ...rows.slice(80, 99),
            { ...rows[97]!, providerUserId: '9001' },
        ], 100)).toThrow('follower snapshot identities conflict');
    });

    it.each([
        { scenario: 'official-complete', coveragePolicy: undefined },
        { scenario: 'both-incomplete', coveragePolicy: undefined },
        { scenario: 'both-incomplete', coveragePolicy: RELATIONSHIP_COVERAGE_POLICY },
    ] as const)('falls back from a short paid follower list to official, then Coregent ($scenario)', async ({
        scenario, coveragePolicy,
    }) => {
        const rows = Array.from({ length: 100 }, (_, index) => ({
            username: `account_${index}`,
            providerUserId: String(index + 1),
            isPrivate: false,
            isVerified: false,
        }));
        const providers = providerStore();
        const checkpointRelationshipSide = vi.fn(async input => input);
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 100, followingDeclaredCount: 0,
                relationshipCoveragePolicy: coveragePolicy,
            })),
            providerRunStore: providers.value,
            getFollowers: async (_username, _count, options) => {
                expect(_count).toBe(100);
                expect(options?.expectedResultCount).toBe(100);
                expect(options?.relationshipCoveragePolicy).toBe(coveragePolicy);
                const actor = options?.providerRun?.actorId;
                expect(actor).not.toBe(APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID);
                if (actor === APIFY_COREGENT_FOLLOWING_ACTOR_ID
                    || (actor === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID && scenario === 'official-complete')) {
                    return rows;
                }
                options?.onIncompleteFollowerRows?.(rows.slice(0, 80));
                throw new RelationshipCoverageIncompleteError(80, 100, coveragePolicy);
            },
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => { throw new Error('stop after checkpoint'); }),
            } as unknown as AnalysisV2EvidenceStore,
            env: { ANALYSIS_V2_PAID_FOLLOWER_SUPPLEMENT_ENABLED: 'true' },
        });
        await expect(executor(stageContext('relationships', state()))).rejects.toThrow('stop after checkpoint');
        const bindings = providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input);
        expect(bindings.map(input => input.actorId)).toEqual([
            APIFY_RELATIONSHIP_ACTOR_ID,
            APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
            ...(scenario === 'both-incomplete' ? [APIFY_COREGENT_FOLLOWING_ACTOR_ID] : []),
        ]);
        const followerCheckpoint = checkpointRelationshipSide.mock.calls.find(([input]) => input.side === 'followers');
        expect(followerCheckpoint?.[0].rows).toHaveLength(100);
        expect(followerCheckpoint?.[0].source.providerOperationKey).toBe(bindings.at(-1)?.operationKey);
        expect(followerCheckpoint?.[0].source.primaryProviderRun).toBeUndefined();
    });

    it.each([
        { mode: 'complete', primaryCount: 99, expectedCount: 99, receiptCount: 1, incidentRecovery: true },
        { mode: 'original request with supplement', primaryCount: 98, expectedCount: 99, receiptCount: 2, incidentRecovery: false },
        { mode: 'window expired', primaryCount: 98, expectedCount: 0, receiptCount: 1, incidentRecovery: true },
    ])('limits the scoped paid follower repair to fresh receipts ($mode)', async ({
        mode, primaryCount, expectedCount, receiptCount, incidentRecovery,
    }) => {
        const rows = Array.from({ length: 100 }, (_, index) => ({
            username: `account_${index}`,
            providerUserId: String(index + 1),
            isPrivate: false,
            isVerified: false,
        }));
        const providers = providerStore();
        const load = providers.load.getMockImplementation()!;
        const ageMs = mode === 'window expired' ? 7 * 60_000 : 0;
        const startedAt = new Date(Date.now() - ageMs).toISOString();
        providers.load.mockImplementation(async input => {
            const stored = await load(input);
            return stored && { ...stored, runStartedAt: startedAt };
        });
        const adoption = adoptedRelationshipStore();
        const getFollowing = vi.fn();
        const checkpointRelationshipSide = vi.fn(async input => input);
        const freezeRelationships = vi.fn(async () => { throw new Error('stop after checkpoint'); });
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 100,
                followingDeclaredCount: 250,
                ...(incidentRecovery ? { paidVertexIncidentRecovery: true } : {}),
                paidBasicFollowerPair: true,
                orderScopedCredentialSlot: 'secondary',
            })),
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoption.value,
            getFollowing,
            getFollowers: async (_username, _count, options) => {
                if (options?.providerRun?.actorId === APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID) {
                    expect(options.expectedResultCount).toBeUndefined();
                    return rows.slice(80, 99);
                }
                expect(options?.expectedResultCount).toBe(100);
                if (primaryCount === 99) return rows.slice(0, primaryCount);
                options?.onIncompleteFollowerRows?.(rows.slice(0, primaryCount));
                throw new RelationshipCoverageIncompleteError(primaryCount, 100);
            },
            evidenceStore: { checkpointRelationshipSide, freezeRelationships } as unknown as AnalysisV2EvidenceStore,
            env: { ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1', SELFHOSTED_AUTH_ENABLED: 'true' },
        });
        await expect(executor(stageContext('relationships', state()))).rejects.toThrow(
            expectedCount ? 'stop after checkpoint' : '99% coverage is required',
        );
        expect(getFollowing).not.toHaveBeenCalled();
        expect(adoption.resolve).not.toHaveBeenCalled();
        const bindings = providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input);
        expect(bindings.map(input => [input.actorId, input.credentialSlot, input.maxChargeUsd])).toEqual([
            [APIFY_RELATIONSHIP_ACTOR_ID, 'secondary', 0.085],
            ...(receiptCount === 2 ? [[APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID, 'secondary', 0.133]] : []),
        ]);
        if (expectedCount) {
            expect(checkpointRelationshipSide).toHaveBeenCalledOnce();
            const [checkpoint] = checkpointRelationshipSide.mock.calls[0]!;
            expect(checkpoint.side).toBe('followers');
            expect(checkpoint.rows).toHaveLength(expectedCount);
            expect(checkpoint.source.primaryProviderRun?.operationKey).toBe(
                receiptCount === 2 ? bindings[0]?.operationKey : undefined,
            );
        } else {
            expect(checkpointRelationshipSide).not.toHaveBeenCalled();
            expect(freezeRelationships).not.toHaveBeenCalled();
        }
    });

    it('bounds repeated incomplete relationship retries to the same two operation identities', async () => {
        const rows = [{ username: 'alice', isPrivate: false, isVerified: false }];
        const providers = providerStore();
        const incomplete = new Error(
            'SCRAPING_INCOMPLETE_ERROR: replacement dataset is still incomplete.'
        );
        const getFollowersMock = vi.fn(async (): Promise<InstagramFollower[]> => {
            throw incomplete;
        });
        const getFollowingMock = vi.fn(async () => rows);
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 1,
                followingDeclaredCount: 1,
            })),
            providerRunStore: providers.value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(async (input) => input),
                freezeRelationships: vi.fn(),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('relationships', state())))
            .rejects.toBe(incomplete);
        await expect(executor(stageContext('relationships', state())))
            .rejects.toBe(incomplete);

        const followerBindings = providers.bindAdapterCheckpoint.mock.calls
            .map(([binding]) => binding)
            .filter(binding => binding.operationKey.startsWith('relationship-followers:'));
        expect(getFollowersMock).toHaveBeenCalledTimes(4);
        expect(followerBindings).toHaveLength(4);
        expect(new Set(followerBindings.map(binding => binding.operationKey)).size).toBe(2);
        expect(new Set(followerBindings.map(binding => binding.inputHash)).size).toBe(2);
    });

    it('waits for both relationship branches and rethrows the first failure by input order', async () => {
        const followerFailure = new Error('followers failed after following');
        const followingFailure = new Error('following failed first');
        let rejectFollowers: (reason?: unknown) => void = () => undefined;
        const getFollowersMock = vi.fn(() => new Promise<InstagramFollower[]>((_, reject) => {
            rejectFollowers = reject;
        }));
        const getFollowingMock = vi.fn(async (): Promise<InstagramFollower[]> => {
            throw followingFailure;
        });
        const freezeRelationships = vi.fn();
        const checkpointRelationshipSide = vi.fn();
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providerStore().value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships,
            } as unknown as AnalysisV2EvidenceStore,
        });

        const execution = executor(stageContext('relationships', state()));
        let outcome: 'pending' | 'fulfilled' | 'rejected' = 'pending';
        let rejection: unknown;
        const observed = execution.then(
            () => { outcome = 'fulfilled'; },
            (reason: unknown) => {
                outcome = 'rejected';
                rejection = reason;
            }
        );

        await vi.waitFor(() => {
            expect(getFollowersMock).toHaveBeenCalledOnce();
            expect(getFollowingMock).toHaveBeenCalledOnce();
        });
        await Promise.resolve();

        expect(outcome).toBe('pending');

        rejectFollowers(followerFailure);
        await observed;

        expect(outcome).toBe('rejected');
        expect(rejection).toBe(followerFailure);
        expect(checkpointRelationshipSide).not.toHaveBeenCalled();
        expect(freezeRelationships).not.toHaveBeenCalled();
    });

    it('cancels an earlier queued relationship tuple without masking a later real failure', async () => {
        const realFailure = new Error('following provider failed');
        let followerSignal: AbortSignal | undefined;
        let rejectFollowers: (reason?: unknown) => void = () => undefined;
        let rejectFollowing: (reason?: unknown) => void = () => undefined;
        const getFollowersMock = vi.fn((_username, _limit, options) => (
            new Promise<InstagramFollower[]>((_, reject) => {
                rejectFollowers = reject;
                followerSignal = options?.providerRun?.startCancellationSignal;
                followerSignal?.addEventListener('abort', () => {
                    reject(new Error('SCRAPING_QUEUED_START_CANCELLED'));
                }, { once: true });
            })
        ));
        const getFollowingMock = vi.fn(() => new Promise<InstagramFollower[]>((_, reject) => {
            rejectFollowing = reject;
        }));
        const freezeRelationships = vi.fn();
        const checkpointRelationshipSide = vi.fn();
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providerStore().value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships,
            } as unknown as AnalysisV2EvidenceStore,
        });

        const execution = executor(stageContext('relationships', state()));
        const rejection = expect(execution).rejects.toBe(realFailure);
        await vi.waitFor(() => {
            expect(getFollowersMock).toHaveBeenCalledOnce();
            expect(getFollowingMock).toHaveBeenCalledOnce();
        });

        rejectFollowing(realFailure);
        await Promise.resolve();
        if (!followerSignal) {
            rejectFollowers(new Error('SCRAPING_QUEUED_START_CANCELLED'));
        }

        await rejection;
        expect(followerSignal?.aborted).toBe(true);
        expect(checkpointRelationshipSide).not.toHaveBeenCalled();
        expect(freezeRelationships).not.toHaveBeenCalled();
    });

    it('checkpoints a successful relationship side but never freezes after its sibling fails', async () => {
        const followerFailure = new Error('followers failed');
        let resolveFollowing: (rows: InstagramFollower[]) => void = () => undefined;
        const getFollowersMock = vi.fn(async (): Promise<InstagramFollower[]> => {
            throw followerFailure;
        });
        const getFollowingMock = vi.fn(() => new Promise<InstagramFollower[]>((resolve) => {
            resolveFollowing = resolve;
        }));
        const checkpointRelationshipSide = vi.fn(async (value: unknown) => value);
        const freezeRelationships = vi.fn();
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext()),
            providerRunStore: providerStore().value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships,
            } as unknown as AnalysisV2EvidenceStore,
        });

        const execution = executor(stageContext('relationships', state()));
        let outcome: 'pending' | 'fulfilled' | 'rejected' = 'pending';
        let rejection: unknown;
        const observed = execution.then(
            () => { outcome = 'fulfilled'; },
            (reason: unknown) => {
                outcome = 'rejected';
                rejection = reason;
            }
        );

        await vi.waitFor(() => {
            expect(getFollowersMock).toHaveBeenCalledOnce();
            expect(getFollowingMock).toHaveBeenCalledOnce();
        });
        await Promise.resolve();

        expect(outcome).toBe('pending');
        expect(checkpointRelationshipSide).not.toHaveBeenCalled();

        resolveFollowing([
            { username: 'alice', isPrivate: false, isVerified: false },
        ]);
        await observed;

        expect(outcome).toBe('rejected');
        expect(rejection).toBe(followerFailure);
        expect(checkpointRelationshipSide).toHaveBeenCalledOnce();
        expect(checkpointRelationshipSide).toHaveBeenCalledWith(expect.objectContaining({
            side: 'following',
            rows: [expect.objectContaining({ username: 'alice' })],
        }));
        expect(freezeRelationships).not.toHaveBeenCalled();
    });

    it('freezes exact zero relationship sides without reserving or starting Actors', async () => {
        const capture = captureNextInput(3);
        const providers = providerStore();
        const getFollowersMock = vi.fn();
        const getFollowingMock = vi.fn();
        const checkpointRelationshipSide = vi.fn(async (input) => ({
            side: input.side,
            sourceStatus: input.source.status,
            revision: 1,
            declaredCount: input.declaredCount,
            collectedCount: input.rows.length,
            coverageBps: 10_000,
            inputHash: input.source.inputHash,
            resultHash,
        }));
        const evidence = {
            checkpointRelationshipSide,
            freezeRelationships: vi.fn(async () => ({
                revision: 1,
                resultHash,
                exclusionDecisionHash: 'f'.repeat(64),
                followersResultHash: resultHash,
                followingResultHash: resultHash,
                mutualCount: 0,
                publicCount: 0,
                privateCount: 0,
                detailedPublicCount: 0,
                unscreenedPublicCount: 0,
            })),
            loadRelationshipStaging: vi.fn(async () => ({
                excludedUsername: 'girlfriend',
                detailedPublicUsernames: [],
                privateMutualUsernames: [],
                followers: { declaredCount: 0, sourceStatus: 'not_applicable', inputHash, coverageBps: 10_000, rows: [], provider: null, providerRunId: null, providerOperationKey: null },
                following: { declaredCount: 0, sourceStatus: 'not_applicable', inputHash: resultHash, coverageBps: 10_000, rows: [], provider: null, providerRunId: null, providerOperationKey: null },
            })),
        } as unknown as AnalysisV2EvidenceStore;
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                followersDeclaredCount: 0,
                followingDeclaredCount: 0,
            })),
            evidenceStore: evidence,
            providerRunStore: providers.value,
            getFollowers: getFollowersMock,
            getFollowing: getFollowingMock,
        });

        const result = await executor(stageContext('relationships', state()));

        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(providers.load).not.toHaveBeenCalled();
        expect(getFollowersMock).not.toHaveBeenCalled();
        expect(getFollowingMock).not.toHaveBeenCalled();
        expect(checkpointRelationshipSide).toHaveBeenCalledTimes(2);
        const sources = checkpointRelationshipSide.mock.calls.map(([input]) => input.source);
        expect(sources).toEqual([
            expect.objectContaining({ status: 'not_applicable' }),
            expect.objectContaining({ status: 'not_applicable' }),
        ]);
        expect(sources[0]?.inputHash).toMatch(/^[0-9a-f]{64}$/);
        expect(sources[0]?.inputHash).not.toBe(sources[1]?.inputHash);
        expect(JSON.stringify(sources)).not.toMatch(/provider|operation|runId/i);
        expect(capture.mock.calls).toEqual([
            ['relationship-side-v1', ['target', 'followers', 0, 'basic'], {
                status: 'not_applicable', inputHash, coverageBps: 10_000, rows: [],
                provider: null, providerRunId: null, providerOperationKey: null,
            }],
            ['relationship-side-v1', ['target', 'following', 0, 'basic'], {
                status: 'not_applicable', inputHash: resultHash, coverageBps: 10_000, rows: [],
                provider: null, providerRunId: null, providerOperationKey: null,
            }],
        ]);
        expect(result.checkpoint.manifest).toMatchObject({
            detectedMutualCount: 0,
            profileBatches: [],
            privateNameBatches: [],
        });
    });

    it('uses different immutable relationship slots only for the authorized test policy', async () => {
        const providers = providerStore();
        const rows = [{ username: 'alice', isPrivate: false, isVerified: false }];
        const checkpointRelationshipSide = vi.fn(async (input) => ({
            side: input.side,
            sourceStatus: input.source.status,
            revision: 1,
            declaredCount: input.declaredCount,
            collectedCount: input.rows.length,
            coverageBps: 10_000,
            inputHash: input.source.inputHash,
            resultHash,
        }));
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({
                accessMode: 'test_entitlement',
                providerExecutionPolicy: authorizedProviderPolicy,
                planId: 'plus',
                detailedMutualLimit: 900,
                followersDeclaredCount: 1,
                followingDeclaredCount: 1,
            })),
            providerRunStore: providers.value,
            env: authorizedProviderEnv,
            getFollowers: vi.fn(async () => rows),
            getFollowing: vi.fn(async () => rows),
            evidenceStore: {
                checkpointRelationshipSide,
                freezeRelationships: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash,
                    followingResultHash: resultHash,
                    mutualCount: 1,
                    publicCount: 1,
                    privateCount: 0,
                    detailedPublicCount: 1,
                    unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend',
                    detailedPublicUsernames: ['alice'],
                    privateMutualUsernames: [],
                })),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await executor(stageContext('relationships', state({ planId: 'plus' })));

        const byOperation = new Map(providers.bindAdapterCheckpoint.mock.calls.map(([call]) => [
            call.operationKey.split(':', 1)[0],
            call.credentialSlot,
        ]));
        expect(byOperation).toEqual(new Map([
            ['relationship-followers', 'primary'],
            ['relationship-following', 'secondary'],
        ]));
    });

    it('fails before provider work on stale leases and declared-count/plan drift', async () => {
        const getFollowersMock = vi.fn();
        const staleStore: AnalysisV2CollectionRequestContextStore = {
            load: vi.fn(async () => { throw new AnalysisV2CollectionContextFenceError(); }),
        };
        await expect(createAnalysisV2RelationshipsExecutor({
            requestContextStore: staleStore,
            getFollowers: getFollowersMock,
        })(stageContext('relationships', state()))).rejects.toThrow(
            'ANALYSIS_V2_COLLECTION_CONTEXT_FENCE_MISMATCH'
        );
        expect(getFollowersMock).not.toHaveBeenCalled();

        await expect(createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(requestContext({ followersDeclaredCount: 401 })),
            getFollowers: getFollowersMock,
        })(stageContext('relationships', state()))).rejects.toThrow(
            'ANALYSIS_V2_COLLECTION_SCOPE_DRIFT'
        );
        expect(getFollowersMock).not.toHaveBeenCalled();
    });

    it('collects 4x150 likers and 6x15 comments from a durable target snapshot, including reels', async () => {
        const capture = captureNextInput(3);
        const posts = Array.from({ length: 8 }, (_, index) => post(
            index,
            index === 7 ? 'reel' : 'image'
        ));
        const target = profile('target', posts);
        const signedAvatar = 'https://images.example/synthetic-avatar-secret/target.jpg?sig=synthetic-query-secret';
        const signedThumbnail = 'https://images.example/synthetic-thumbnail-secret/7.jpg?sig=synthetic-thumbnail-query';
        target.profilePicUrl = signedAvatar;
        target.externalUrl = 'https://elsewhere.example/?token=synthetic-external-secret';
        posts[7]!.thumbnailUrl = signedThumbnail;
        posts[7]!.caption = 'Caption https://elsewhere.example/?token=synthetic-caption-secret';
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const getPostLikers = vi.fn(async (
            urls: string[],
            _limit: number,
            _context?: unknown
        ): Promise<ApifyPostLiker[]> => {
            void _limit;
            void _context;
            return urls.map((url, index) => ({
                postUrl: url,
                id: `like-${index}`,
                username: `woman_${index}`,
                profilePicUrl: `https://images.example/woman-${index}.jpg`,
                isPrivate: false,
                isVerified: false,
                totalLikes: 200,
            }));
        });
        const getPostComments = vi.fn(async (
            urls: string[],
            _limit: number,
            _context?: unknown
        ): Promise<ApifyPostComment[]> => {
            void _limit;
            void _context;
            return urls.map((url, index) => ({
                postUrl: url,
                id: `comment-${index}`,
                text: index === 1
                    ? 'comment 1 elsewhere.example/?token=synthetic-comment-secret'
                    : `comment ${index}`,
                ownerUsername: `commenter_${index}`,
                timestamp: capturedAt,
            }));
        });
        const checkpointTargetEvidence = vi.fn(async (
            input: AnalysisV2TargetEvidenceCheckpointInput
        ) => ({
            revision: 1,
            resultHash,
            inputHash: input.inputHash,
            interactorCount: input.rows.length,
            likerCount: input.rows.filter(row => row.signal === 'target_post_like').length,
            commentCount: input.rows.filter(row => row.signal === 'target_post_comment').length,
        }));
        const getProfilesBatchV2 = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1],
        ) => {
            const results: ProfileAttemptResult[] = [
                { ...success('target', 'apify'), profile: target },
            ];
            await options.persistAttemptOutcomes({
                attempt: 'fresh_apify',
                source: 'apify',
                requestedUsernames: requested,
                results,
            });
            return {
                results,
                profiles: [target],
                primaryResults: results,
                fallbackResults: [],
                frozenUnresolvedUsernames: [],
            };
        });
        const archiveRequest = requestContext({
            accessMode: 'test_entitlement',
            providerExecutionPolicy: authorizedProviderPolicy,
            planId: 'standard',
            detailedMutualLimit: 600,
        });
        const archiveState = state({ planId: 'standard' });
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(archiveRequest),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            env: authorizedProviderEnv,
            interactionAdapter: { getPostLikers, getPostComments },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
            getProfilesBatchV2: getProfilesBatchV2 as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
        });

        await executor(stageContext('target_evidence', archiveState));

        expect(getPostLikers).toHaveBeenCalledWith(
            expect.arrayContaining(['https://www.instagram.com/reel/code_7/']),
            150,
            expect.any(Object)
        );
        expect(getPostLikers.mock.calls[0]![0]).toHaveLength(4);
        expect(getPostComments.mock.calls[0]![0]).toHaveLength(6);
        expect(getPostComments.mock.calls[0]![1]).toBe(15);
        const saved = checkpointTargetEvidence.mock.calls[0]![0];
        if (
            saved.likerSource.status !== 'collected'
            || saved.commentSource.status !== 'collected'
        ) throw new Error('expected collected target evidence');
        expect(saved.likerSource.coverage).toHaveLength(4);
        expect(saved.commentSource.coverage).toHaveLength(6);
        expect(saved.rows.some(row => row.content === 'comment 0')).toBe(true);
        const profileSource = vi.mocked(profileStore.store.checkpointFreshApify).mock.calls[0]![0];
        expect(capture).toHaveBeenNthCalledWith(1, 'source-profile-proof-v1', [
            'target', 'track:target-evidence:collect', 'target',
        ], {
            providerOperationKey: profileSource.operationKey,
            providerInputHash: profileSource.providerInputHash,
        });
        expect(capture).toHaveBeenNthCalledWith(2, 'formal-target-profile-v2', ['target'], expect.objectContaining({
            outcome: expect.objectContaining({ status: 'success', source: 'apify' }),
            profile: expect.objectContaining({
                profilePicUrl: archiveMediaUrlAnchor(signedAvatar),
                latestPosts: expect.arrayContaining([expect.objectContaining({
                    shortCode: 'code_7', thumbnailUrl: archiveMediaUrlAnchor(signedThumbnail), caption: 'Caption [link]',
                })]),
            }),
        }));
        expect(capture).toHaveBeenNthCalledWith(3, 'target-evidence-v1', [
            'target', 'girlfriend', 150, 4, ...getPostLikers.mock.calls[0]![0],
            15, 6, ...getPostComments.mock.calls[0]![0],
        ], {
            likerSource: {
                status: 'collected', inputHash: saved.likerSource.inputHash, coverage: saved.likerSource.coverage,
                provider: saved.likerSource.provider, providerRunId: saved.likerSource.providerRunId,
                providerOperationKey: saved.likerSource.providerOperationKey,
            },
            commentSource: {
                status: 'collected', inputHash: saved.commentSource.inputHash, coverage: saved.commentSource.coverage,
                provider: saved.commentSource.provider, providerRunId: saved.commentSource.providerRunId,
                providerOperationKey: saved.commentSource.providerOperationKey,
            },
            rows: expect.arrayContaining([
                expect.objectContaining({ content: 'comment 0' }),
                expect.objectContaining({ content: 'comment 1 [link]' }),
            ]),
        });
        const serialized = JSON.stringify(capture.mock.calls);
        expect(serialized).not.toContain('synthetic-');
        expect(serialized).not.toContain('externalUrl');
        expect(serialized).not.toContain('providerCredentialSlot');
        expect(profileSource.results[0]?.profile?.profilePicUrl).toBe(signedAvatar);
        const byOperation = new Map(providers.bindAdapterCheckpoint.mock.calls.map(([call]) => [
            call.operationKey.split(':', 1)[0],
            call.credentialSlot,
        ]));
        expect(byOperation.get('target-likers')).toBe('quaternary');
        expect(byOperation.get('target-comments')).toBe('tertiary');

        const archived = new Map(capture.mock.calls.map(([kind, identity, value]) => [
            JSON.stringify([kind, identity]), value,
        ]));
        const load = vi.fn(async (kind: string, identity: readonly unknown[]) => (
            archived.get(JSON.stringify([kind, identity]))
        ));
        const replay = {
            mode: 'replay' as const, capture: vi.fn(), load, seal: vi.fn(), find: vi.fn(),
            ready: () => true, beginPreflightCapture: vi.fn(),
            fail: (): never => { throw new Error('DEV_STANDARD_ARCHIVE_UNAVAILABLE'); },
        };
        const replayProfileStore = inMemoryProfileStore(null);
        const replayProviders = providerStore();
        const reserveNoProvider = vi.fn((): never => { throw new Error('unexpected collection'); });
        const replayExecutor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(archiveRequest),
            profileCheckpointStore: replayProfileStore.store,
            providerRunStore: replayProviders.value,
            env: authorizedProviderEnv,
            interactionAdapter: { getPostLikers: reserveNoProvider, getPostComments: reserveNoProvider },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
            getProfilesBatchV2: reserveNoProvider,
        });
        const slotRpc = vi.mocked(supabaseAdmin.rpc as unknown as () => Promise<{ error: null; data: string }>);
        slotRpc.mockClear()
            .mockResolvedValueOnce({ error: null, data: 'quaternary' })
            .mockResolvedValueOnce({ error: null, data: 'tertiary' });
        vi.mocked(currentDevStandardArchive).mockReturnValue(replay);
        try {
            await replayExecutor(stageContext('target_evidence', archiveState));
            const checkpoint = vi.mocked(replayProfileStore.store.checkpointFreshApify).mock.calls[0]![0];
            expect(checkpoint.operationKey).toBe(profileSource.operationKey);
            expect(checkpoint.providerInputHash).toBe(profileSource.providerInputHash);
            expect(supabaseAdmin.rpc).toHaveBeenCalledTimes(2);
            expect(checkpointTargetEvidence.mock.lastCall?.[0]).toEqual(expect.objectContaining({
                likerSource: saved.likerSource,
                commentSource: saved.commentSource,
                rows: expect.arrayContaining([expect.objectContaining({ content: 'comment 1 [link]' })]),
            }));
            archived.delete(JSON.stringify(capture.mock.calls[2]!.slice(0, 2)));
            await expect(replayExecutor(stageContext('target_evidence', archiveState))).rejects
                .toThrow('DEV_STANDARD_ARCHIVE_UNAVAILABLE');
            expect(reserveNoProvider).not.toHaveBeenCalled();
            expect(replayProviders.bindAdapterCheckpoint).not.toHaveBeenCalled();
            expect(replay.capture).not.toHaveBeenCalled();
        } finally {
            vi.mocked(currentDevStandardArchive).mockReturnValue(null);
            slotRpc.mockReset();
        }
    });

    it('collects target interactions through selfhosted_auth without reserving paid runs', async () => {
        const target = profile('target', [post(0)]);
        const profileStore = inMemoryProfileStore({
            ...completedResume(['target'], [{ ...success('target'), profile: target }]),
            jobKey: 'track:target-evidence:collect',
        });
        const providers = providerStore();
        const receiptCache = new Map<string, AnalysisV2SelfHostedAuthRunReceipt>();
        const checkpointReceipt = vi.fn(async (receipt) => {
            const stored = {
                schemaVersion: 1 as const,
                provider: 'selfhosted_auth' as const,
                operationKey: receipt.operationKey,
                inputHash: receipt.inputHash,
                runId: receipt.runId,
                accountSlot: 'primary' as const,
                items: receipt.items,
            };
            receiptCache.set(receipt.operationKey, stored);
            return stored;
        });
        const getPostLikers = vi.fn(async (urls: string[], _limit: number, context) => {
            await context?.onSelfHostedAuthRunFinished?.({
                provider: 'selfhosted_auth',
                runId: '11111111111111111111111111111111',
                accountSlot: 'primary',
            });
            return [{
                postUrl: urls[0]!,
                id: 'like-0',
                username: 'woman_0',
                profilePicUrl: 'https://images.example/woman-0.jpg',
                isPrivate: false,
                isVerified: false,
                totalLikes: 1,
            }];
        });
        const getPostComments = vi.fn(async (urls: string[], _limit: number, context) => {
            await context?.onSelfHostedAuthRunFinished?.({
                provider: 'selfhosted_auth',
                runId: '22222222222222222222222222222222',
                accountSlot: 'primary',
            });
            return [{
                postUrl: urls[0]!,
                id: 'comment-0',
                text: 'comment 0',
                ownerUsername: 'commenter_0',
                timestamp: capturedAt,
            }];
        });
        const checkpointTargetEvidence = vi.fn(async (
            value: AnalysisV2TargetEvidenceCheckpointInput
        ) => ({
            revision: 1,
            resultHash,
            inputHash: value.inputHash,
            interactorCount: value.rows.length,
            likerCount: 1,
            commentCount: 1,
        }));
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(requestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            selfHostedAuthRunStore: {
                load: vi.fn(async value => receiptCache.get(value.operationKey) ?? null),
                checkpoint: checkpointReceipt,
            },
            selfHostedAuthInteractionAdapter: { getPostLikers, getPostComments },
            interactionAdapter: {
                getPostLikers: vi.fn(() => { throw new Error('unexpected Apify liker call'); }),
                getPostComments: vi.fn(() => { throw new Error('unexpected Apify comment call'); }),
            },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
            getProfilesBatchV2: vi.fn(),
            env: {
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
        });
        await executor(stageContext('target_evidence', state()));
        await executor(stageContext('target_evidence', state()));

        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(checkpointReceipt).toHaveBeenCalledTimes(2);
        expect(getPostLikers).toHaveBeenCalledOnce();
        expect(getPostComments).toHaveBeenCalledOnce();
        expect(getPostLikers.mock.calls[0]![2]).toMatchObject({
            selfHostedAuthIdentity: {
                operationKey: expect.stringMatching(/^target-likers:[a-f0-9]{64}$/),
                inputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
            },
        });
        expect(getPostComments.mock.calls[0]![2]).toMatchObject({
            selfHostedAuthIdentity: {
                operationKey: expect.stringMatching(/^target-comments:[a-f0-9]{64}$/),
                inputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
            },
        });
        const saved = checkpointTargetEvidence.mock.calls[0]![0];
        if (saved.likerSource.status !== 'collected' || saved.commentSource.status !== 'collected') {
            throw new Error('expected collected target evidence');
        }
        expect(saved.likerSource).toMatchObject({
            provider: 'selfhosted_auth',
            providerRunId: '11111111111111111111111111111111',
            providerCredentialSlot: 'primary',
        });
        expect(saved.commentSource).toMatchObject({
            provider: 'selfhosted_auth',
            providerRunId: '22222222222222222222222222222222',
            providerCredentialSlot: 'primary',
        });
    });

    it.each([
        { category: 'incomplete' as const, proceeds: true },
        { category: 'schema' as const, proceeds: true },
        { category: 'timeout' as const, proceeds: false },
    ])('proceeds with no target interactions only after a settled $category target profile miss', async ({
        category, proceeds,
    }) => {
        const missed = {
            ...failure('target', 'apify'),
            outcome: { ...failure('target', 'apify').outcome, failureCategory: category, httpStatus: null },
        };
        const profileStore = inMemoryProfileStore({
            ...completedResume(['target'], [missed]),
            jobKey: 'track:target-evidence:collect',
        });
        const getPostLikers = vi.fn();
        const getPostComments = vi.fn();
        const checkpointTargetEvidence = vi.fn(async (value: AnalysisV2TargetEvidenceCheckpointInput) => ({
            revision: 1, resultHash, inputHash: value.inputHash, interactorCount: 0, likerCount: 0, commentCount: 0,
        }));
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            interactionAdapter: { getPostLikers, getPostComments },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
            getProfilesBatchV2: vi.fn(),
        });

        const run = executor(stageContext('target_evidence', state()));
        if (!proceeds) {
            await expect(run).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
            expect(checkpointTargetEvidence).not.toHaveBeenCalled();
            return;
        }
        await expect(run).resolves.toMatchObject({
            checkpoint: { kind: 'target_evidence', manifest: { interactorCount: 0 } },
        });
        expect(getPostLikers).not.toHaveBeenCalled();
        expect(getPostComments).not.toHaveBeenCalled();
        const saved = checkpointTargetEvidence.mock.calls[0]![0];
        expect(saved.rows).toEqual([]);
        expect(saved.likerSource).toEqual({ status: 'not_applicable', inputHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect(saved.commentSource).toEqual(saved.likerSource);
    });

    it('waits for both target interaction branches and rethrows the first failure by input order', async () => {
        const likerFailure = new Error('likers failed after comments');
        const commentFailure = new Error('comments failed first');
        let rejectLikers: (reason?: unknown) => void = () => undefined;
        const getPostLikers = vi.fn(() => new Promise<ApifyPostLiker[]>((_, reject) => {
            rejectLikers = reject;
        }));
        const getPostComments = vi.fn(async (): Promise<ApifyPostComment[]> => {
            throw commentFailure;
        });
        const target = profile('target', [post(0)]);
        const profileStore = inMemoryProfileStore({
            ...completedResume(['target'], [{ ...success('target'), profile: target }]),
            jobKey: 'track:target-evidence:collect',
        });
        const checkpointTargetEvidence = vi.fn();
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providerStore().value,
            interactionAdapter: { getPostLikers, getPostComments },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
            getProfilesBatchV2: vi.fn(),
            env: betaProviderEnv,
        });

        const execution = executor(stageContext('target_evidence', state()));
        let outcome: 'pending' | 'fulfilled' | 'rejected' = 'pending';
        let rejection: unknown;
        const observed = execution.then(
            () => { outcome = 'fulfilled'; },
            (reason: unknown) => {
                outcome = 'rejected';
                rejection = reason;
            }
        );

        await vi.waitFor(() => {
            expect(getPostLikers).toHaveBeenCalledOnce();
            expect(getPostComments).toHaveBeenCalledOnce();
        });
        await Promise.resolve();

        expect(outcome).toBe('pending');

        rejectLikers(likerFailure);
        await observed;

        expect(outcome).toBe('rejected');
        expect(rejection).toBe(likerFailure);
        expect(checkpointTargetEvidence).not.toHaveBeenCalled();
    });

    it('cancels an earlier queued target tuple without masking a later real failure', async () => {
        const realFailure = new Error('comments provider failed');
        let likerSignal: AbortSignal | undefined;
        let rejectLikers: (reason?: unknown) => void = () => undefined;
        let rejectComments: (reason?: unknown) => void = () => undefined;
        const getPostLikers = vi.fn((_urls, _limit, context) => (
            new Promise<ApifyPostLiker[]>((_, reject) => {
                rejectLikers = reject;
                likerSignal = context?.startCancellationSignal;
                likerSignal?.addEventListener('abort', () => {
                    reject(new Error('SCRAPING_QUEUED_START_CANCELLED'));
                }, { once: true });
            })
        ));
        const getPostComments = vi.fn(() => new Promise<ApifyPostComment[]>((_, reject) => {
            rejectComments = reject;
        }));
        const target = profile('target', [post(0)]);
        const profileStore = inMemoryProfileStore({
            ...completedResume(['target'], [{ ...success('target'), profile: target }]),
            jobKey: 'track:target-evidence:collect',
        });
        const checkpointTargetEvidence = vi.fn();
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providerStore().value,
            interactionAdapter: { getPostLikers, getPostComments },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
            getProfilesBatchV2: vi.fn(),
            env: betaProviderEnv,
        });

        const execution = executor(stageContext('target_evidence', state()));
        const rejection = expect(execution).rejects.toBe(realFailure);
        await vi.waitFor(() => {
            expect(getPostLikers).toHaveBeenCalledOnce();
            expect(getPostComments).toHaveBeenCalledOnce();
        });

        rejectComments(realFailure);
        await Promise.resolve();
        if (!likerSignal) {
            rejectLikers(new Error('SCRAPING_QUEUED_START_CANCELLED'));
        }

        await rejection;
        expect(likerSignal?.aborted).toBe(true);
        expect(checkpointTargetEvidence).not.toHaveBeenCalled();
    });

    it('settles a successful target source but never checkpoints aggregate evidence after sibling failure', async () => {
        const likerFailure = new Error('likers failed');
        let resolveComments: (rows: ApifyPostComment[]) => void = () => undefined;
        const getPostLikers = vi.fn(async (): Promise<ApifyPostLiker[]> => {
            throw likerFailure;
        });
        const getPostComments = vi.fn(() => new Promise<ApifyPostComment[]>((resolve) => {
            resolveComments = resolve;
        }));
        const target = profile('target', [post(0)]);
        const profileStore = inMemoryProfileStore({
            ...completedResume(['target'], [{ ...success('target'), profile: target }]),
            jobKey: 'track:target-evidence:collect',
        });
        const providers = providerStore();
        const checkpointTargetEvidence = vi.fn();
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            interactionAdapter: { getPostLikers, getPostComments },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
            getProfilesBatchV2: vi.fn(),
            env: betaProviderEnv,
        });

        const execution = executor(stageContext('target_evidence', state()));
        let outcome: 'pending' | 'fulfilled' | 'rejected' = 'pending';
        let rejection: unknown;
        const observed = execution.then(
            () => { outcome = 'fulfilled'; },
            (reason: unknown) => {
                outcome = 'rejected';
                rejection = reason;
            }
        );

        await vi.waitFor(() => {
            expect(getPostLikers).toHaveBeenCalledOnce();
            expect(getPostComments).toHaveBeenCalledOnce();
        });
        await Promise.resolve();

        expect(outcome).toBe('pending');
        expect(checkpointTargetEvidence).not.toHaveBeenCalled();

        resolveComments([{
            postUrl: 'https://www.instagram.com/p/code_0/',
            id: 'comment-0',
            text: 'comment 0',
            ownerUsername: 'commenter_0',
            timestamp: capturedAt,
        }]);
        await observed;

        expect(outcome).toBe('rejected');
        expect(rejection).toBe(likerFailure);
        expect(providers.load).toHaveBeenCalledOnce();
        expect(checkpointTargetEvidence).not.toHaveBeenCalled();
    });

    it('proves zero-post target interactions as not applicable without starting paid actors', async () => {
        const empty = profile('target', []);
        const profileStore = inMemoryProfileStore({
            ...completedResume(['target'], [{ ...success('target'), profile: empty }]),
            jobKey: 'track:target-evidence:collect',
        });
        const checkpointTargetEvidence = vi.fn(async (
            input: AnalysisV2TargetEvidenceCheckpointInput
        ) => ({
            revision: 1,
            resultHash,
            inputHash: input.inputHash,
            interactorCount: 0,
            likerCount: 0,
            commentCount: 0,
        }));
        const getPostLikers = vi.fn();
        const getPostComments = vi.fn();
        await createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providerStore().value,
            interactionAdapter: { getPostLikers, getPostComments },
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
            getProfilesBatchV2: vi.fn(),
            env: betaProviderEnv,
        })(stageContext('target_evidence', state()));

        expect(getPostLikers).not.toHaveBeenCalled();
        expect(getPostComments).not.toHaveBeenCalled();
        expect(checkpointTargetEvidence.mock.calls[0]![0]).toMatchObject({
            likerSource: { status: 'not_applicable' },
            commentSource: { status: 'not_applicable' },
            rows: [],
        });
    });

    it('rejects target-profile adoption for the trusted cohort and binds only a fresh provider source', async () => {
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const reusable = reusableTargetProfileRunStore();
        const revenueRpc = vi.fn();
        const revenueCostOperationStore = new RevenueCostOperationStore({ rpc: revenueRpc });
        const fallbackProfile = profile('target', []);
        const fallback = [{
            outcome: success('target', 'apify').outcome,
            profile: fallbackProfile,
        }] as ProfileAttemptResult[];
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            await options.persistAttemptOutcomes({
                attempt: 'fresh_apify',
                source: 'apify',
                requestedUsernames: requested,
                results: fallback,
            });
            expect(options.providerRun).toEqual(expect.objectContaining({
                logicalProvider: 'apify',
                actorId: 'apify/instagram-profile-scraper',
                credentialSlot: 'tertiary',
                maxChargeUsd: 0.0026,
            }));
            expect(options.providerRun?.resumeRunId).toBeUndefined();
            expect(options.providerRun?.onBeforeRunStart).toEqual(expect.any(Function));
            return {
                results: fallback,
                profiles: [fallbackProfile],
                primaryResults: fallback,
                fallbackResults: [],
                frozenUnresolvedUsernames: [],
            };
        });

        await createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(requestContext({
                accessMode: 'test_entitlement',
                planId: 'basic',
                providerExecutionPolicy: authorizedProviderPolicy,
            })),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            targetProfileReuseStore: reusable.value,
            revenueCostOperationStore,
            env: authorizedProviderEnv,
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            interactionAdapter: { getPostLikers: vi.fn(), getPostComments: vi.fn() },
            evidenceStore: {
                checkpointTargetEvidence: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    inputHash,
                    interactorCount: 0,
                    likerCount: 0,
                    commentCount: 0,
                })),
            } as unknown as AnalysisV2EvidenceStore,
        })(stageContext('target_evidence', state()));

        expect(reusable.load).not.toHaveBeenCalled();
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledWith(expect.objectContaining({
            jobKey: 'track:target-evidence:collect',
            operationKey: expect.stringMatching(/^target-profile:/),
        }), expect.objectContaining({
            revenueCostOperationStore,
            jobInputHash: inputHash,
        }));
        expect(providers.load).not.toHaveBeenCalled();
        expect(revenueRpc).not.toHaveBeenCalled();
    });

    it('opts the authorized test cohort into the revenue cost binding', async () => {
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const reusable = reusableTargetProfileRunStore(null);
        const revenueRpc = vi.fn();
        const revenueCostOperationStore = new RevenueCostOperationStore({ rpc: revenueRpc });
        const fallbackProfile = profile('target', []);
        const fallback = [{
            outcome: success('target', 'apify').outcome,
            profile: fallbackProfile,
        }] as ProfileAttemptResult[];
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            await options.persistAttemptOutcomes({
                attempt: 'fresh_apify',
                source: 'apify',
                requestedUsernames: requested,
                results: fallback,
            });
            expect(options.providerRun?.onBeforeRunStart).toEqual(expect.any(Function));
            return {
                results: fallback,
                profiles: [fallbackProfile],
                primaryResults: fallback,
                fallbackResults: [],
                frozenUnresolvedUsernames: [],
            };
        });

        await createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(requestContext({
                accessMode: 'test_entitlement',
                planId: 'basic',
                providerExecutionPolicy: authorizedProviderPolicy,
            })),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            targetProfileReuseStore: reusable.value,
            revenueCostOperationStore,
            env: authorizedProviderEnv,
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            interactionAdapter: { getPostLikers: vi.fn(), getPostComments: vi.fn() },
            evidenceStore: {
                checkpointTargetEvidence: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    inputHash,
                    interactorCount: 0,
                    likerCount: 0,
                    commentCount: 0,
                })),
            } as unknown as AnalysisV2EvidenceStore,
        })(stageContext('target_evidence', state()));

        expect(reusable.load).not.toHaveBeenCalled();
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledOnce();
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledWith(expect.objectContaining({
            jobKey: 'track:target-evidence:collect',
            operationKey: expect.stringMatching(/^target-profile:/),
        }), expect.objectContaining({
            revenueCostOperationStore,
            jobInputHash: inputHash,
        }));
        expect(revenueRpc).not.toHaveBeenCalled();
    });

    it('keeps beta fallback calls free of revenue-cost RPCs and binding state', async () => {
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const reusable = reusableTargetProfileRunStore(null);
        const revenueRpc = vi.fn();
        const revenueCostOperationStore = new RevenueCostOperationStore({ rpc: revenueRpc });
        const freshProvenanceStore = {
            assertProviderAdmission: vi.fn(),
            recordProviderRun: vi.fn(),
            bindProviderDataset: vi.fn(),
        } as unknown as FreshProvenanceStore;
        const primary = [failure('target')] as ProfileAttemptResult[];
        const fallbackProfile = profile('target', []);
        const fallback = [{
            outcome: success('target', 'apify').outcome,
            profile: fallbackProfile,
        }] as ProfileAttemptResult[];
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            await options.persistAttemptOutcomes({
                attempt: 'primary',
                source: 'selfhosted',
                requestedUsernames: requested,
                results: primary,
            });
            await options.persistAttemptOutcomes({
                attempt: 'fallback',
                source: 'apify',
                requestedUsernames: ['target'],
                results: fallback,
            });
            return {
                results: fallback,
                profiles: [fallbackProfile],
                primaryResults: primary,
                fallbackResults: fallback,
                frozenUnresolvedUsernames: ['target'],
            };
        });

        await createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            targetProfileReuseStore: reusable.value,
            revenueCostOperationStore,
            freshProvenanceStore,
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            interactionAdapter: { getPostLikers: vi.fn(), getPostComments: vi.fn() },
            env: betaProviderEnv,
            evidenceStore: {
                checkpointTargetEvidence: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    inputHash,
                    interactorCount: 0,
                    likerCount: 0,
                    commentCount: 0,
                })),
            } as unknown as AnalysisV2EvidenceStore,
        })(stageContext('target_evidence', state()));

        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledOnce();
        expect(providers.bindAdapterCheckpoint.mock.calls[0]).toHaveLength(1);
        expect(revenueRpc).not.toHaveBeenCalled();
        expect(freshProvenanceStore.assertProviderAdmission).not.toHaveBeenCalled();
        expect(freshProvenanceStore.recordProviderRun).not.toHaveBeenCalled();
        expect(freshProvenanceStore.bindProviderDataset).not.toHaveBeenCalled();
    });

    it('reuses the same fresh run when a target job retries after its primary checkpoint', async () => {
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const reusable = reusableTargetProfileRunStore();
        const primary = [failure('target')] as ProfileAttemptResult[];
        const fallbackProfile = profile('target', []);
        const fallback = [{
            outcome: success('target', 'apify').outcome,
            profile: fallbackProfile,
        }] as ProfileAttemptResult[];
        const observedRunIds: Array<string | undefined> = [];
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            if (!options.resume) {
                await options.persistAttemptOutcomes({
                    attempt: 'primary',
                    source: 'selfhosted',
                    requestedUsernames: requested,
                    results: primary,
                });
                observedRunIds.push(options.providerRun?.resumeRunId);
                throw new Error('SCRAPING_RUN_PENDING_ERROR: replay later');
            }
            observedRunIds.push(options.providerRun?.resumeRunId);
            await options.persistAttemptOutcomes({
                attempt: 'fallback',
                source: 'apify',
                requestedUsernames: ['target'],
                results: fallback,
            });
            return {
                results: fallback,
                profiles: [fallbackProfile],
                primaryResults: primary,
                fallbackResults: fallback,
                frozenUnresolvedUsernames: ['target'],
            };
        });
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            targetProfileReuseStore: reusable.value,
            env: betaProviderEnv,
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            interactionAdapter: { getPostLikers: vi.fn(), getPostComments: vi.fn() },
            evidenceStore: {
                checkpointTargetEvidence: vi.fn(async () => ({
                    revision: 1,
                    resultHash,
                    inputHash,
                    interactorCount: 0,
                    likerCount: 0,
                    commentCount: 0,
                })),
            } as unknown as AnalysisV2EvidenceStore,
        });

        await expect(executor(stageContext('target_evidence', state())))
            .rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');
        await expect(executor(stageContext('target_evidence', state()))).resolves.toBeDefined();

        expect(observedRunIds).toEqual([
            'FreshAdmissionRun123',
            'FreshAdmissionRun123',
        ]);
        expect(profileStore.store.checkpointPrimary).toHaveBeenCalledOnce();
        expect(reusable.load).toHaveBeenCalledTimes(2);
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it('seals a malformed reusable replay and never retries or binds a replacement Actor', async () => {
        const primary = [failure('target')] as AnalysisV2ProfileFetchResume['primaryResults'];
        const profileStore = inMemoryProfileStore({
            requestId,
            jobKey: 'track:target-evidence:collect',
            requestedUsernames: ['target'],
            frozenUnresolvedUsernames: ['target'],
            primaryResults: primary,
            fallbackResults: [],
            primaryCapturedAt: capturedAt,
            fallbackCapturedAt: null,
            ...unrepaired(),
        });
        const providers = providerStore();
        const reusable = reusableTargetProfileRunStore();
        const fallbackSchemaFailure = [{
            outcome: {
                requestedUsername: 'target',
                source: 'apify' as const,
                status: 'failed' as const,
                failureCategory: 'schema' as const,
                httpStatus: null,
                requestCount: 1,
                latencyMs: 10,
                capturedAt,
            },
        }] as ProfileAttemptResult[];
        const settledMissEvidence = vi.fn(async (value: AnalysisV2TargetEvidenceCheckpointInput) => ({
            revision: 1, resultHash, inputHash: value.inputHash, interactorCount: 0, likerCount: 0, commentCount: 0,
        }));
        const observedProviderRuns: Array<Parameters<
            typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2
        >[1]['providerRun']> = [];
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            observedProviderRuns.push(options.providerRun);
            await options.persistAttemptOutcomes({
                attempt: 'fallback',
                source: 'apify',
                requestedUsernames: requested,
                results: fallbackSchemaFailure,
            });
            return {
                results: fallbackSchemaFailure,
                profiles: [],
                primaryResults: primary,
                fallbackResults: fallbackSchemaFailure,
                frozenUnresolvedUsernames: ['target'],
            };
        });
        const executor = createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            targetProfileReuseStore: reusable.value,
            env: betaProviderEnv,
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            evidenceStore: { checkpointTargetEvidence: settledMissEvidence } as unknown as AnalysisV2EvidenceStore,
        });

        // A settled schema miss proceeds with no target interactions, and redelivery
        // reuses the sealed fallback instead of fetching again.
        await expect(executor(stageContext('target_evidence', state())))
            .resolves.toMatchObject({ checkpoint: { kind: 'target_evidence' } });
        await expect(executor(stageContext('target_evidence', state())))
            .resolves.toMatchObject({ checkpoint: { kind: 'target_evidence' } });
        expect(settledMissEvidence.mock.calls.map(([call]) => call.likerSource.status))
            .toEqual(['not_applicable', 'not_applicable']);

        expect(fetcher).toHaveBeenCalledOnce();
        expect(profileStore.store.checkpointFallback).toHaveBeenCalledOnce();
        expect(profileStore.current()?.fallbackResults).toEqual(fallbackSchemaFailure);
        expect(observedProviderRuns).toEqual([expect.objectContaining({
            resumeRunId: 'FreshAdmissionRun123',
            logicalProvider: 'apify',
            actorId: 'apify/instagram-profile-scraper',
            credentialSlot: 'quinary',
            maxChargeUsd: 0.0026,
        })]);
        expect(observedProviderRuns[0]?.startReserved).toBeUndefined();
        expect(observedProviderRuns[0]?.onBeforeRunStart).toBeUndefined();
        expect(observedProviderRuns[0]?.onRunStarted).toBeUndefined();
        expect(reusable.load).toHaveBeenCalledOnce();
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        expect(providers.load).not.toHaveBeenCalled();
    });

    it('never loads target reuse for a non-target profile batch', async () => {
        const usernames = ['alice'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const primary = [failure('alice')] as ProfileAttemptResult[];
        const profileStore = inMemoryProfileStore({
            requestId,
            jobKey: 'track:profiles:batch:0',
            requestedUsernames: usernames,
            frozenUnresolvedUsernames: usernames,
            primaryResults: primary as AnalysisV2ProfileFetchResume['primaryResults'],
            fallbackResults: [],
            primaryCapturedAt: capturedAt,
            fallbackCapturedAt: null,
            ...unrepaired(),
        });
        const reusable = reusableTargetProfileRunStore();
        const fallback = [success('alice', 'apify')] as ProfileAttemptResult[];
        const fetcher = vi.fn(async (
            _requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            await options.persistAttemptOutcomes({
                attempt: 'fallback',
                source: 'apify',
                requestedUsernames: usernames,
                results: fallback,
            });
            return {
                results: fallback,
                profiles: [profile('alice')],
                primaryResults: primary,
                fallbackResults: fallback,
                frozenUnresolvedUsernames: usernames,
            };
        });

        await createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providerStore().value,
            targetProfileReuseStore: reusable.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ));

        expect(reusable.load).not.toHaveBeenCalled();
    });

    it('routes a named paid authenticated profile route to the worker without an Apify binding', async () => {
        const usernames = ['alice'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            expect(requested).toEqual(usernames);
            expect(options).toMatchObject({
                primaryProvider: 'selfhosted_auth',
                allowApifyFallback: false,
                selfHostedAuthIdentity: {
                    operationKey: expect.stringMatching(/^target-profile:[a-f0-9]{64}$/),
                    inputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
                },
            });
            const primary = [success('alice')] as ProfileAttemptResult[];
            await options.persistAttemptOutcomes({
                attempt: 'primary',
                source: 'selfhosted',
                requestedUsernames: requested,
                results: primary,
            });
            return {
                results: primary,
                profiles: [profile('alice')],
                primaryResults: primary,
                fallbackResults: [],
                frozenUnresolvedUsernames: [],
            };
        });

        await createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            env: {
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ));

        expect(fetcher).toHaveBeenCalledOnce();
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it('hydrates an ordinary paid Apify profile batch directly with the immutable secondary binding', async () => {
        const usernames = ['alice'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const profileStore = inMemoryProfileStore(null);
        vi.mocked(profileStore.store.load).mockResolvedValueOnce(null).mockRejectedValue(
            new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: checkpoint load failed (57014).')
        );
        const providers = providerStore();
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            expect(requested).toEqual(usernames);
            expect(options).toMatchObject({
                freshApifyOnly: true,
                allowApifyFallback: false,
                providerRun: {
                    logicalProvider: 'apify',
                    credentialSlot: 'secondary',
                },
            });
            expect(options).not.toHaveProperty('primaryProvider');
            expect(options).not.toHaveProperty('selfHostedAuthIdentity');
            const result = [success('alice', 'apify')] as ProfileAttemptResult[];
            await options.persistAttemptOutcomes({
                attempt: 'fresh_apify',
                source: 'apify',
                requestedUsernames: requested,
                results: result,
            });
            return {
                results: result,
                profiles: [profile('alice')],
                primaryResults: result,
                fallbackResults: [],
                frozenUnresolvedUsernames: [],
            };
        });

        await createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            env: {
                ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary',
                SCRAPER_PROFILE: 'selfhosted',
                SCRAPER_PROFILES_BATCH: 'selfhosted',
                SCRAPER_FOLLOWERS: 'selfhosted_auth',
                SCRAPER_FOLLOWING: 'selfhosted_auth',
                SCRAPER_LIKERS: 'selfhosted_auth',
                SCRAPER_COMMENTS: 'apify',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ));

        expect(fetcher).toHaveBeenCalledOnce();
        expect(profileStore.store.load).toHaveBeenCalledOnce();
        expect(profileStore.store.checkpointFreshApify).toHaveBeenCalledOnce();
        expect(profileStore.store.checkpointPrimary).not.toHaveBeenCalled();
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledWith(
            expect.objectContaining({ credentialSlot: 'secondary' })
        );
    });

    it('reuses the retained direct-fresh checkpoint on a new claim without calling Apify again', async () => {
        const usernames = ['alice'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const profileStore = inMemoryProfileStore(null);
        const loadFreshApifyRetry = vi.fn<NonNullable<AnalysisV2ProfileFetchCheckpointStore['loadFreshApifyRetry']>>(
            async () => profileStore.current()
        );
        profileStore.store.loadFreshApifyRetry = loadFreshApifyRetry;
        const providers = providerStore();
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            await options.persistAttemptOutcomes({
                attempt: 'fresh_apify',
                source: 'apify',
                requestedUsernames: requested,
                results: [success('alice', 'apify')],
            });
            return {
                results: [success('alice', 'apify')],
                profiles: [profile('alice')],
                primaryResults: [],
                fallbackResults: [],
                frozenUnresolvedUsernames: [],
            };
        });

        const executor = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            env: {
                ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary',
                SCRAPER_PROFILE: 'selfhosted',
                SCRAPER_PROFILES_BATCH: 'selfhosted',
                SCRAPER_FOLLOWERS: 'selfhosted_auth',
                SCRAPER_FOLLOWING: 'selfhosted_auth',
                SCRAPER_LIKERS: 'selfhosted_auth',
                SCRAPER_COMMENTS: 'apify',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
        });
        const stage = stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        );
        const original = await executor(stage);
        const resumeProviderRun: AnalysisV2ProviderRunStore['bindAdapterCheckpoint'] = async input => {
            const stored = storedRun(input);
            return {
                stored,
                checkpoint: {
                    logicalProvider: stored.logicalProvider,
                    actorId: stored.actorId,
                    credentialSlot: stored.credentialSlot,
                    maxChargeUsd: stored.maxChargeUsd,
                    resumeRunId: stored.runId!,
                },
            };
        };
        vi.mocked(providers.value.bindAdapterCheckpoint).mockImplementationOnce(resumeProviderRun);
        const nextClaimToken = '123e4567-e89b-42d3-a456-426614174009';
        await expect(executor({
            ...stage,
            claim: { ...stage.claim, claimToken: nextClaimToken, attemptCount: 2 },
        })).resolves.toEqual(original);

        expect(loadFreshApifyRetry).toHaveBeenCalledWith(expect.objectContaining({
            requestId,
            jobKey: 'track:profiles:batch:0',
            claimToken,
            jobInputHash: inputHash,
            operationKey: expect.stringMatching(/^profile-fallback:/),
            providerInputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        }));
        expect(loadFreshApifyRetry).toHaveBeenLastCalledWith(expect.objectContaining({
            claimToken: nextClaimToken,
            operationKey: loadFreshApifyRetry.mock.calls[0]![0].operationKey,
        }));
        expect(profileStore.store.load).not.toHaveBeenCalled();
        expect(profileStore.store.checkpointFreshApify).toHaveBeenCalledOnce();
        expect(fetcher).toHaveBeenCalledOnce();
    });

    it.each([true, false])('recovers just the two attested missing Basic profiles (%s)', async (expectedFailures) => {
        const retained = ['first', 'second', 'third', 'fourth'];
        const usernames = [...Array.from({ length: 60 }, (_, index) => 'candidate' + index), ...retained];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const adoption = adoptedRelationshipStore();
        const initial = [
            incompleteFailure('first', 'apify'),
            expectedFailures ? incompleteFailure('second', 'apify') : success('second', 'apify'),
            expectedFailures ? success('third', 'apify') : incompleteFailure('third', 'apify'),
            success('fourth', 'apify'),
        ];
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1],
        ) => {
            const result = requested.length === 4 ? initial : requested.map(name => success(name, 'apify'));
            if (requested.length === 4) expect(options.providerRun?.resumeRunId).toMatch(/^adopted/);
            await options.persistAttemptOutcomes({
                attempt: 'fresh_apify', source: 'apify', requestedUsernames: requested, results: result,
            });
            return {
                results: result,
                profiles: result.flatMap(row => 'profile' in row ? [row.profile] : []),
                primaryResults: result,
                fallbackResults: [],
                frozenUnresolvedUsernames: [],
            };
        });
        const execute = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext({
                paidVertexIncidentRecovery: true,
                paidBasicProfileShortfall: true,
                orderScopedCredentialSlot: 'secondary',
            })),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoption.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            env: { ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary' },
        });
        const context = stageContext('profile_fetch', state({ relationships: relationshipManifest(topology) }), 2);

        if (expectedFailures) {
            const recovered = await execute(context);
            expect(recovered.checkpoint.manifest).toMatchObject({ batch: 2, itemCount: 4 });
            expect(await execute(context)).toEqual(recovered);
            expect(fetcher.mock.calls.map(([requested]) => requested)).toEqual([
                retained, ['first', 'second'],
            ]);
            expect(providers.bindAdapterCheckpoint).toHaveBeenCalledOnce();
            expect(providers.bindAdapterCheckpoint).toHaveBeenCalledWith(expect.objectContaining({
                maxChargeUsd: 0.0052,
            }));
            expect(profileStore.store.checkpointFreshApify).toHaveBeenCalledOnce();
            expect(profileStore.store.checkpointFallback).toHaveBeenCalledOnce();
        } else {
            await expect(execute(context)).rejects.toThrow('PAID_BASIC_PROFILE_SHORTFALL_EVIDENCE_DRIFT');
            expect(fetcher).toHaveBeenCalledOnce();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
            expect(profileStore.store.checkpointFallback).not.toHaveBeenCalled();
        }
    });

    it.each([
        { repairSucceeds: true, actorBuild: undefined },
        { repairSucceeds: true, actorBuild: PAID_BASIC_PROFILE_RECOVERY_BUILD },
        { repairSucceeds: false, actorBuild: PAID_BASIC_PROFILE_RECOVERY_BUILD },
    ])('runs only the final missing retained Basic profile once ($actorBuild, success: $repairSucceeds)', async ({ repairSucceeds, actorBuild }) => {
        const retained = ['first', 'second', 'third', 'fourth'];
        const usernames = [...Array.from({ length: 60 }, (_, index) => 'candidate' + index), ...retained];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const profileStore = inMemoryProfileStore({
            requestId, jobKey: 'track:profiles:batch:2', requestedUsernames: retained,
            frozenUnresolvedUsernames: ['first', 'second'],
            primaryResults: [incompleteFailure('first', 'apify'), incompleteFailure('second', 'apify'),
                success('third', 'apify'), success('fourth', 'apify')],
            fallbackResults: [success('first', 'apify'), incompleteFailure('second', 'apify')],
            primaryCapturedAt: capturedAt, fallbackCapturedAt: capturedAt, ...unrepaired(),
        });
        const providers = providerStore();
        const fetcher = vi.fn();
        const repair = vi.fn(async () => [repairSucceeds ? success('second', 'apify') : incompleteFailure('second', 'apify')]);
        const execute = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext({
                paidVertexIncidentRecovery: true,
                paidBasicProfileShortfall: true,
                paidBasicProfileFinalRepair: true,
                ...(actorBuild ? { paidBasicProfileBuildRecovery: true } : {}),
                orderScopedCredentialSlot: 'secondary',
            })),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            providerRunAdoptionStore: adoptedRelationshipStore().value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: fetcher,
            runProfileRepair: repair,
            env: { ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary' },
        });
        const context = stageContext('profile_fetch', state({ relationships: relationshipManifest(topology) }), 2);
        for (let delivery = 0; delivery < 2; delivery++) {
            if (repairSucceeds) {
                await expect(execute(context)).resolves.toMatchObject({ checkpoint: { manifest: { batch: 2, itemCount: 4 } } });
            } else {
                await expect(execute(context)).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
            }
        }
        if (!repairSucceeds && actorBuild === PAID_BASIC_PROFILE_RECOVERY_BUILD) {
            const recovery = { ...context, claim: { ...context.claim, generation: 4 } };
            const checkpoint = await execute(recovery);
            expect(checkpoint.checkpoint.manifest).toMatchObject({ batch: 2, itemCount: 4 });
            expect(await execute(recovery)).toEqual(checkpoint);
        }
        expect(fetcher).not.toHaveBeenCalled();
        expect(repair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            usernames: ['second'], credentialSlot: 'secondary', ...(actorBuild ? { actorBuild } : {}),
        }));
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            actorId: 'apify/instagram-scraper', maxChargeUsd: 0.0027,
            operationKey: createAnalysisV2ProviderOperationKey('profile-repair', profileRepairIdentity(['second'], actorBuild)),
        }));
        expect(profileStore.store.checkpointRepair).toHaveBeenCalledOnce();
        expect(profileStore.store.checkpointFallback).not.toHaveBeenCalled();
    });

    it.each([
        { missingCount: 3, explicitOmissions: true, repaired: 3, succeeds: true },
        { missingCount: 3, explicitOmissions: true, repaired: 2, succeeds: true },
        { missingCount: 3, explicitOmissions: true, repaired: 1, succeeds: false },
        { missingCount: 3, explicitOmissions: false, repaired: 3, succeeds: false },
        { missingCount: 26, explicitOmissions: true, repaired: 26, succeeds: true },
        { missingCount: 26, explicitOmissions: true, repaired: 23, succeeds: true },
        { missingCount: 26, explicitOmissions: true, repaired: 22, succeeds: false },
        { missingCount: 26, explicitOmissions: false, repaired: 26, succeeds: false },
        { missingCount: 30, explicitOmissions: true, repaired: 27, succeeds: true },
        { missingCount: 30, explicitOmissions: true, repaired: 26, succeeds: false },
    ])('repairs only the retained Standard omissions ($missingCount omitted, $repaired usable, $explicitOmissions pinned)', async ({
        missingCount, explicitOmissions, repaired, succeeds,
    }) => {
        const second = missingCount === 26;
        const rearmed = missingCount === 30;
        const batch = second ? 0 : rearmed ? 3 : 4;
        const itemCount = second || rearmed ? 30 : 13;
        const retained = Array.from({ length: itemCount }, (_, index) => 'retained' + index);
        const missing = rearmed ? retained : second ? retained.slice(4) : [retained[1], retained[6], retained[11]];
        const usernames = [...Array.from({ length: batch * 30 }, (_, index) => 'candidate' + index), ...retained];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const startOriginalActor = vi.fn();
        const oldResults = retained.map(name => missing.includes(name)
            ? incompleteFailure(name) : success(name, 'apify'));
        const readOriginal = vi.fn(async () => oldResults);
        const repair = vi.fn(async () => missing.map((name, index) => index < repaired
            ? success(name, 'apify') : incompleteFailure(name)));
        const nativeWriter = vi.mocked(profileStore.store.checkpointFreshApify).getMockImplementation()!;
        vi.mocked(profileStore.store.checkpointFreshApify).mockImplementation(async input => {
            await nativeWriter(input);
            return profileStore.store.checkpointFallback({
                ...input,
                results: missing.map(name => ({ outcome: {
                    ...incompleteFailure(name).outcome,
                    requestCount: explicitOmissions ? 0 : 1,
                } })),
            });
        });
        const execute = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext({
                planId: 'standard', followersDeclaredCount: second ? 694 : 411,
                followingDeclaredCount: second ? 600 : 216, detailedMutualLimit: 600,
                paidVertexIncidentRecovery: true, orderScopedCredentialSlot: 'secondary',
                ...(rearmed ? { paidStandard235047RearmedProfile: 'empty_source' } : second
                    ? { paidStandard235008AbortedProfile: true } : { paidStandardRetainedAbortedProfile: true }),
            })),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: startOriginalActor,
            loadRetainedAbortedProfile: readOriginal,
            runProfileRepair: repair,
            env: { ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary' },
        });
        const context = stageContext('profile_fetch', state({
            planId: 'standard', relationships: relationshipManifest(topology),
        }), batch);
        for (let delivery = 0; delivery < 2; delivery++) {
            if (succeeds) {
                await expect(execute(context)).resolves.toMatchObject({
                    checkpoint: { manifest: { batch, itemCount } },
                });
            } else {
                await expect(execute(context)).rejects.toThrow(explicitOmissions
                    ? 'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE'
                    : 'PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
            }
        }
        expect(readOriginal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            usernames: retained, operationKey: createAnalysisV2ProviderOperationKey(
                'profile-fallback', canonicalProviderInput(['profile-fallback-v2', ...retained]),
            ),
        }));
        expect(startOriginalActor).not.toHaveBeenCalled();
        expect(profileStore.store.checkpointFreshApify).toHaveBeenCalledOnce();
        if (explicitOmissions) {
            expect(repair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                usernames: missing, credentialSlot: 'secondary',
                actorBuild: PAID_RETAINED_PROFILE_RECOVERY_BUILD, retainedProfileRepairCount: missingCount,
            }));
            expect(providers.bindAdapterCheckpoint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                actorId: 'apify/instagram-scraper', maxChargeUsd: rearmed ? 0.081 : second ? 0.0702 : 0.0081,
                operationKey: createAnalysisV2ProviderOperationKey(
                    'profile-repair', profileRepairIdentity(missing, PAID_RETAINED_PROFILE_RECOVERY_BUILD),
                ),
            }));
            expect(profileStore.current()?.primaryResults).toEqual(oldResults);
        } else {
            expect(repair).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        }
    });

    it.each([true, false])('reads a settled Standard repair without any Actor or reservation (matching receipt: %s)', async matching => {
        const retained = Array.from({ length: 13 }, (_, index) => 'retained' + index);
        const missing = [retained[1], retained[6], retained[11]];
        const usernames = [...Array.from({ length: 120 }, (_, index) => 'candidate' + index), ...retained];
        const profileStore = inMemoryProfileStore({
            ...completedFallbackResume(retained, missing.map(name => ({
                outcome: { ...incompleteFailure(name).outcome, requestCount: 0 },
            }))),
            jobKey: 'track:profiles:batch:4',
            primaryResults: retained.map(name => missing.includes(name)
                ? incompleteFailure(name) : success(name, 'apify')),
        });
        const operationKey = createAnalysisV2ProviderOperationKey(
            'profile-repair', profileRepairIdentity(missing, PAID_RETAINED_PROFILE_RECOVERY_BUILD),
        );
        const membership = (names: string[]) => createAnalysisV2ProviderInputHash(canonicalProviderInput([
            'paid-retained-profile-membership-v1', operationKey, ...names,
        ]));
        const datasetId = 'SyntheticBoundDataset';
        const runId = 'SyntheticOriginalRepair';
        vi.mocked(supabaseAdmin.rpc).mockReturnValueOnce(Promise.resolve({ data: {
            runId,
            collectedMembership: membership(missing),
            missingMembership: membership([]),
            datasetSha256: createHash('sha256').update(matching ? datasetId : 'OtherSyntheticDataset').digest('hex'),
        }, error: null }) as never);
        const metadata = vi.fn(async () => ({
            id: runId, status: 'SUCCEEDED', defaultDatasetId: datasetId,
            buildNumber: PAID_RETAINED_PROFILE_RECOVERY_BUILD, generalAccess: 'RESTRICTED', usageTotalUsd: 0.0057,
        }));
        const datasetGet = vi.fn(async () => ({
            items: missing.map(name => ({
                username: name, fullName: 'Synthetic profile', biography: '', followersCount: 1,
                followsCount: 1, postsCount: 0, private: false, verified: false, latestPosts: [],
            })),
            total: 3, offset: 0, count: 3, limit: 4,
        }));
        const client = {
            run: vi.fn(() => ({ get: metadata, update: vi.fn(), waitForFinish: vi.fn() })),
            dataset: vi.fn(() => ({ listItems: datasetGet, update: vi.fn() })),
            actor: vi.fn(),
        };
        const getClient = vi.spyOn(apifyRelationship, 'getApifyClient').mockReturnValue(
            client as unknown as ReturnType<typeof apifyRelationship.getApifyClient>,
        );
        const providers = providerStore();
        const runProfileRepair = vi.fn();
        const getProfilesBatchV2 = vi.fn();
        try {
            const execute = createAnalysisV2ProfileFetchExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'standard', followersDeclaredCount: 411, followingDeclaredCount: 216,
                    detailedMutualLimit: 600, paidVertexIncidentRecovery: true,
                    paidStandardRetainedAbortedProfile: true, paidStandard235047RearmedProfile: 'settled_repair',
                    orderScopedCredentialSlot: 'secondary',
                })),
                profileCheckpointStore: profileStore.store, providerRunStore: providers.value,
                evidenceStore: relationshipEvidence(usernames), getProfilesBatchV2, runProfileRepair,
                env: { ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary' },
            });
            const context = stageContext('profile_fetch', state({
                planId: 'standard', relationships: relationshipManifest(createAnalysisV2CollectionTopology('profiles', usernames)),
            }), 4);
            if (matching) {
                await expect(execute(context)).resolves.toMatchObject({ checkpoint: { manifest: { batch: 4, itemCount: 13 } } });
                await expect(execute(context)).resolves.toMatchObject({ checkpoint: { manifest: { batch: 4, itemCount: 13 } } });
                expect(profileStore.store.checkpointRepair).toHaveBeenCalledOnce();
                expect(profileStore.current()?.repairResults.map(row => row.outcome.requestCount)).toEqual([0, 0, 0]);
            } else {
                await expect(execute(context)).rejects.toThrow('PAID_STANDARD_RETAINED_PROFILE_RECEIPT_UNAVAILABLE');
                expect(profileStore.store.checkpointRepair).not.toHaveBeenCalled();
            }
            expect(client.run).toHaveBeenCalledExactlyOnceWith(runId);
            expect(datasetGet).toHaveBeenCalledTimes(matching ? 1 : 0);
            expect(client.actor).not.toHaveBeenCalled();
            expect(getProfilesBatchV2).not.toHaveBeenCalled();
            expect(runProfileRepair).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        } finally {
            getClient.mockRestore();
        }
    });

    it.each([true, false])('recovers only 21 residual names from the timed-out Standard batch (original members: %s)', async exactMembers => {
        const usernames = Array.from({ length: 30 }, (_, index) => 'candidate' + index);
        const missing = usernames.slice(4);
        const recorded = missing.filter((_, index) => [1, 4, 8, 15, 25].includes(index));
        const residual = missing.filter(name => !recorded.includes(name));
        const parsedNames = exactMembers ? recorded : [residual[0], ...recorded.slice(1)];
        const profileStore = inMemoryProfileStore({
            ...completedFallbackResume(usernames, missing.map(name => ({
                outcome: { ...incompleteFailure(name).outcome, requestCount: 0 },
            }))),
            jobKey: 'track:profiles:batch:0',
            primaryResults: usernames.map(name => missing.includes(name) ? incompleteFailure(name) : success(name, 'apify')),
        });
        const originalInput = profileRepairIdentity(missing, PAID_RETAINED_PROFILE_RECOVERY_BUILD);
        const originalOperation = createAnalysisV2ProviderOperationKey('profile-repair', originalInput);
        const newInput = profileRepairIdentity(residual, PAID_RETAINED_PROFILE_RECOVERY_BUILD);
        const newOperation = createAnalysisV2ProviderOperationKey('profile-repair', newInput);
        const membership = (names: string[]) => createAnalysisV2ProviderInputHash(canonicalProviderInput([
            'paid-retained-profile-membership-v1', originalOperation, ...names,
        ]));
        const runId = 'SyntheticTimedOutRun';
        const datasetId = 'SyntheticPartialDataset';
        vi.mocked(supabaseAdmin.rpc).mockReturnValueOnce(Promise.resolve({ data: {
            runId, collectedMembership: membership(recorded), missingMembership: membership(residual),
            datasetSha256: createHash('sha256').update(datasetId).digest('hex'),
        }, error: null }) as never);
        const items = parsedNames.map(username => ({
            username, fullName: 'Synthetic profile', biography: '', followersCount: 1,
            followsCount: 1, postsCount: 0, private: false, verified: false, latestPosts: [],
        }));
        const client = {
            run: vi.fn(() => ({ get: async () => ({ id: runId, status: 'TIMED-OUT', defaultDatasetId: datasetId,
                generalAccess: 'RESTRICTED', buildNumber: PAID_RETAINED_PROFILE_RECOVERY_BUILD, usageTotalUsd: 0.0095 }) })),
            dataset: vi.fn(() => ({ listItems: async () => ({ items, total: 5, count: 5, offset: 0 }) })),
            actor: vi.fn(),
        };
        const getClient = vi.spyOn(apifyRelationship, 'getApifyClient').mockReturnValue(
            client as unknown as ReturnType<typeof apifyRelationship.getApifyClient>,
        );
        const providers = providerStore();
        const repair = vi.fn(async () => residual.map(name => success(name, 'apify')));
        const startOriginalActor = vi.fn();
        try {
            const execute = createAnalysisV2ProfileFetchExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'standard', followersDeclaredCount: 694, followingDeclaredCount: 600,
                    detailedMutualLimit: 600, paidVertexIncidentRecovery: true, orderScopedCredentialSlot: 'secondary',
                    paidStandard235008AbortedProfile: true, paidStandard235008RearmedProfile: 'residual_repair',
                })),
                profileCheckpointStore: profileStore.store, providerRunStore: providers.value,
                evidenceStore: relationshipEvidence(usernames), getProfilesBatchV2: startOriginalActor, runProfileRepair: repair,
                env: { ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary' },
            });
            const context = stageContext('profile_fetch', state({
                planId: 'standard', relationships: relationshipManifest(createAnalysisV2CollectionTopology('profiles', usernames)),
            }), 0);
            if (exactMembers) {
                for (let delivery = 0; delivery < 2; delivery++) {
                    await expect(execute(context)).resolves.toMatchObject({ checkpoint: { manifest: { batch: 0, itemCount: 30 } } });
                }
                expect(repair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                    usernames: residual, retainedProfileRepairCount: 21, actorBuild: PAID_RETAINED_PROFILE_RECOVERY_BUILD,
                }));
                expect(providers.bindAdapterCheckpoint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                    operationKey: newOperation, inputHash: createAnalysisV2ProviderInputHash(newInput), maxChargeUsd: 0.0567,
                }));
                expect(profileStore.store.checkpointRepair).toHaveBeenCalledOnce();
                expect(profileStore.current()?.repairResults.map(row => [row.outcome.requestedUsername, row.outcome.requestCount])).toEqual(
                    missing.map(name => [name, recorded.includes(name) ? 0 : 1]),
                );
            } else {
                await expect(execute(context)).rejects.toThrow('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
                expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
                expect(repair).not.toHaveBeenCalled();
                expect(profileStore.store.checkpointRepair).not.toHaveBeenCalled();
            }
            expect(client.run).toHaveBeenCalledExactlyOnceWith(runId);
            expect(client.actor).not.toHaveBeenCalled();
            expect(startOriginalActor).not.toHaveBeenCalled();
        } finally {
            getClient.mockRestore();
        }
    });

    it.each([
        { batch: 1, retainedCount: 0, missingCount: 21, minimumNew: 19, cap: 0.0567, frozen: [154, 134] },
        { batch: 0, retainedCount: 6, missingCount: 24, minimumNew: 21, cap: 0.0648, frozen: [297, 316] },
    ])('seals a paid Basic batch keeping $retainedCount prior rows and repairs it once', async scenario => {
        const { batch, retainedCount, missingCount, minimumNew, cap, frozen } = scenario;
        const missing = Array.from({ length: missingCount }, (_, index) => 'omitted' + index);
        const collected = Array.from({ length: retainedCount }, (_, index) => 'retained' + index);
        const activeBatch = [...collected, ...missing];
        const usernames = batch === 0 ? activeBatch
            : [...Array.from({ length: 30 }, (_, index) => 'candidate' + index), ...activeBatch];
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const readOriginal = vi.fn(async () => [
            ...collected.map(name => success(name, 'apify')), ...missing.map(name => incompleteFailure(name)),
        ]);
        const repair = vi.fn(async () => missing.map((name, index) =>
            index < minimumNew ? success(name, 'apify') : incompleteFailure(name)));
        const startOriginalActor = vi.fn();
        const nativeWriter = vi.mocked(profileStore.store.checkpointFreshApify).getMockImplementation()!;
        vi.mocked(profileStore.store.checkpointFreshApify).mockImplementation(async input => {
            await nativeWriter(input);
            return profileStore.store.checkpointFallback({
                ...input,
                results: missing.map(name => ({
                    outcome: { ...incompleteFailure(name).outcome, requestCount: 0 },
                })),
            });
        });
        const execute = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext({
                planId: 'basic', followersDeclaredCount: frozen[0], followingDeclaredCount: frozen[1],
                detailedMutualLimit: 300, paidVertexIncidentRecovery: true,
                ...(batch === 0 ? { paidBasic001626AbortedProfile: true } : { paidBasic003013AbortedProfile: true }),
                orderScopedCredentialSlot: 'secondary',
            })),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: startOriginalActor,
            loadRetainedAbortedProfile: readOriginal,
            runProfileRepair: repair,
            env: { ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary' },
        });
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const context = stageContext('profile_fetch', state({
            planId: 'basic', relationships: relationshipManifest(topology),
        }), batch);
        for (let delivery = 0; delivery < 2; delivery++) {
            await expect(execute(context)).resolves.toMatchObject({
                checkpoint: { manifest: { batch, itemCount: activeBatch.length } },
            });
        }
        expect(startOriginalActor).not.toHaveBeenCalled();
        expect(readOriginal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            usernames: activeBatch, collectedCount: retainedCount, operationKey: createAnalysisV2ProviderOperationKey(
                'profile-fallback', canonicalProviderInput(['profile-fallback-v2', ...activeBatch]),
            ),
        }));
        expect(repair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            usernames: missing, credentialSlot: 'secondary',
            actorBuild: PAID_RETAINED_PROFILE_RECOVERY_BUILD, retainedProfileRepairCount: missingCount,
        }));
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            actorId: 'apify/instagram-scraper', maxChargeUsd: cap,
            operationKey: createAnalysisV2ProviderOperationKey(
                'profile-repair', profileRepairIdentity(missing, PAID_RETAINED_PROFILE_RECOVERY_BUILD),
            ),
        }));
    });

    it.each([
        { plan: 'basic' as const, matches: true },
        { plan: 'basic' as const, matches: false },
        { plan: 'standard' as const, matches: true },
        { plan: 'standard' as const, matches: false },
    ])('reads the pinned 29-row $plan batch with no new provider run (dataset: $matches)', async ({ plan, matches }) => {
        const standard = plan === 'standard';
        const batch = standard ? 2 : 1;
        const usernames = Array.from({ length: standard ? 123 : 118 }, (_, index) => 'candidate' + index);
        const retained = usernames.slice(batch * 30, (batch + 1) * 30);
        const collected = retained.slice(0, 29);
        const missing = retained.slice(29);
        const operationKey = createAnalysisV2ProviderOperationKey(
            'profile-fallback', canonicalProviderInput(['profile-fallback-v2', ...retained]),
        );
        const membership = (members: string[]) => createAnalysisV2ProviderInputHash(canonicalProviderInput([
            'paid-retained-profile-membership-v1', operationKey, ...members,
        ]));
        const runId = 'SyntheticRetainedRun';
        const pinnedDataset = 'SyntheticPinnedDataset';
        vi.mocked(supabaseAdmin.rpc).mockReturnValueOnce(Promise.resolve({ data: {
            runId, collectedMembership: membership(collected), missingMembership: membership(missing),
            datasetSha: createHash('sha256').update(pinnedDataset).digest('hex'),
        }, error: null }) as never);
        const items = collected.map(username => ({
            username, fullName: 'Synthetic profile', biography: '', followersCount: 1,
            followsCount: 1, postsCount: 0, private: false, verified: false, latestPosts: [],
        }));
        const datasetGet = vi.fn().mockResolvedValue({ items, total: 29, offset: 0, count: 29, limit: 31 });
        const client = {
            run: vi.fn(() => ({ get: async () => ({
                id: runId, status: 'ABORTED', defaultDatasetId: matches ? pinnedDataset : 'ForeignDataset',
            }) })),
            dataset: vi.fn(() => ({ listItems: datasetGet })),
            actor: vi.fn(),
        };
        const getClient = vi.spyOn(apifyRelationship, 'getApifyClient').mockReturnValue(
            client as unknown as ReturnType<typeof apifyRelationship.getApifyClient>,
        );
        try {
            const stores = inMemoryProfileStore(null);
            const providers = providerStore();
            const repair = vi.fn();
            const execute = createAnalysisV2ProfileFetchExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: plan, followersDeclaredCount: standard ? 630 : 386,
                    followingDeclaredCount: standard ? 255 : 313, detailedMutualLimit: standard ? 600 : 300,
                    paidVertexIncidentRecovery: true, orderScopedCredentialSlot: 'secondary',
                    ...(standard ? { paidStandard000454AbortedProfile: true } : { paidBasic001015AbortedProfile: true }),
                })),
                providerRunStore: providers.value,
                profileCheckpointStore: stores.store,
                evidenceStore: relationshipEvidence(usernames),
                runProfileRepair: repair,
                env: { ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary' },
            });
            const stateWithBatch = state({ planId: plan, relationships:
                relationshipManifest(createAnalysisV2CollectionTopology('profiles', usernames)) });
            const context = stageContext('profile_fetch', stateWithBatch, batch);
            if (matches) {
                await expect(execute(context)).resolves.toMatchObject({
                    checkpoint: { manifest: { batch, itemCount: 30 } },
                });
                await expect(execute(context)).resolves.toMatchObject({
                    checkpoint: { manifest: { batch, itemCount: 30 } },
                });
            } else {
                await expect(execute(context)).rejects.toThrow('PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT');
            }
            expect(datasetGet).toHaveBeenCalledTimes(matches ? 1 : 0);
            expect(stores.store.checkpointFreshApify).toHaveBeenCalledTimes(matches ? 1 : 0);
            expect(client.actor).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
            expect(repair).not.toHaveBeenCalled();
        } finally {
            getClient.mockRestore();
        }
    });

    it.each([
        { failure: 'same-count member swap', side: 'membership', code: {}, expected: 'PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT' },
        { failure: 'metadata timeout', side: 'metadata', code: { code: 'ECONNABORTED' }, expected: 'SCRAPING_DATASET_TRANSIENT_ERROR' },
        { failure: 'dataset unavailable', side: 'dataset', code: { statusCode: 503 }, expected: 'SCRAPING_DATASET_TRANSIENT_ERROR' },
        { failure: 'dataset forbidden', side: 'dataset', code: { statusCode: 403 }, expected: 'PAID_STANDARD_RETAINED_PROFILE_RECEIPT_UNAVAILABLE' },
        { failure: 'metadata missing', side: 'metadata', code: { statusCode: 404 }, expected: 'PAID_STANDARD_RETAINED_PROFILE_RECEIPT_UNAVAILABLE' },
    ])('fences a retained Dataset on $failure', async ({ side, code, expected }) => {
        const retained = Array.from({ length: 13 }, (_, index) => 'retained' + index);
        const usernames = [...Array.from({ length: 120 }, (_, index) => 'candidate' + index), ...retained];
        const missing = [retained[1], retained[6], retained[11]];
        const changedMissing = [retained[0], retained[6], retained[11]];
        const operation = createAnalysisV2ProviderOperationKey(
            'profile-fallback', canonicalProviderInput(['profile-fallback-v2', ...retained]),
        );
        const membership = (names: string[]) => createAnalysisV2ProviderInputHash(canonicalProviderInput([
            'paid-retained-profile-membership-v1', operation, ...names,
        ]));
        const received = retained.filter(name => !changedMissing.includes(name)).map(name => ({
            username: name, fullName: 'Synthetic profile', biography: '',
            followersCount: 1, followsCount: 1, postsCount: 0,
            private: false, verified: false, latestPosts: [],
        }));
        const runId = 'SyntheticRetainedRun';
        vi.mocked(supabaseAdmin.rpc).mockReturnValueOnce(Promise.resolve({ data: {
            runId, collectedMembership: membership(retained.filter(name => !missing.includes(name))),
            missingMembership: membership(missing),
        }, error: null }) as never);
        const datasetGet = vi.fn().mockResolvedValue({
            items: received, total: received.length, offset: 0, count: received.length, limit: 14,
        });
        const metadataGet = vi.fn(async () => ({ id: runId, status: 'ABORTED', defaultDatasetId: 'fixture' }));
        const providerError = Object.assign(new Error('private provider diagnostic'), code);
        if (side === 'metadata') metadataGet.mockRejectedValueOnce(providerError);
        if (side === 'dataset') datasetGet.mockRejectedValueOnce(providerError);
        const client = {
            run: vi.fn(() => ({ get: metadataGet })),
            dataset: vi.fn(() => ({ listItems: datasetGet })),
            actor: vi.fn(),
        };
        const getClient = vi.spyOn(apifyRelationship, 'getApifyClient').mockReturnValue(
            client as unknown as ReturnType<typeof apifyRelationship.getApifyClient>,
        );
        try {
            const profileStore = inMemoryProfileStore(null);
            const providers = providerStore();
            const execute = createAnalysisV2ProfileFetchExecutor({
                requestContextStore: contextStore(requestContext({
                    planId: 'standard', followersDeclaredCount: 411, followingDeclaredCount: 216,
                    detailedMutualLimit: 600, paidVertexIncidentRecovery: true,
                    paidStandardRetainedAbortedProfile: true, orderScopedCredentialSlot: 'secondary',
                })),
                profileCheckpointStore: profileStore.store,
                providerRunStore: providers.value,
                evidenceStore: relationshipEvidence(usernames),
                env: { ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary' },
            });
            const topology = createAnalysisV2CollectionTopology('profiles', usernames);
            await expect(execute(stageContext('profile_fetch', state({
                planId: 'standard', relationships: relationshipManifest(topology),
            }), 4))).rejects.toThrow(expected);
            expect(getClient).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 'secondary', 5);
            expect(client.run).toHaveBeenCalledExactlyOnceWith(runId);
            expect(datasetGet).toHaveBeenCalledTimes(side === 'metadata' ? 0 : 1);
            expect(client.actor).not.toHaveBeenCalled();
            expect(profileStore.store.checkpointFreshApify).not.toHaveBeenCalled();
            expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
        } finally {
            getClient.mockRestore();
        }
    });

    it('fails an incomplete ordinary Apify batch closed without fallback or repair spend', async () => {
        const usernames = ['alice', 'bob'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const profileStore = inMemoryProfileStore(null);
        const providers = providerStore();
        const replayBind = async (input: AnalysisV2ProviderRunReservationInput) => {
            const stored = storedRun(input);
            return {
                stored,
                checkpoint: {
                    logicalProvider: stored.logicalProvider,
                    actorId: stored.actorId,
                    credentialSlot: stored.credentialSlot,
                    maxChargeUsd: stored.maxChargeUsd,
                    resumeRunId: stored.runId!,
                },
            };
        };
        providers.bindAdapterCheckpoint.mockImplementationOnce(async input => ({
            stored: null,
            checkpoint: {
                logicalProvider: input.logicalProvider,
                actorId: input.actorId,
                credentialSlot: input.credentialSlot,
                maxChargeUsd: input.maxChargeUsd,
                onBeforeRunStart: vi.fn(),
                onRunStarted: vi.fn(),
            },
        }));
        providers.bindAdapterCheckpoint.mockImplementation(
            replayBind as unknown as typeof providers.bindAdapterCheckpoint
        );
        const primary = [
            success('alice', 'apify'),
            incompleteFailure('bob', 'apify'),
        ] as ProfileAttemptResult[];
        const directFetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            expect(options).toMatchObject({
                freshApifyOnly: true,
                allowApifyFallback: false,
                providerRun: { credentialSlot: 'secondary' },
            });
            await options.persistAttemptOutcomes({
                attempt: 'fresh_apify',
                source: 'apify',
                requestedUsernames: requested,
                results: primary,
            });
            return {
                results: primary,
                profiles: [profile('alice')],
                primaryResults: primary,
                fallbackResults: [],
                frozenUnresolvedUsernames: ['bob'],
            };
        });
        const runProfileRepair = repairRunner(repairSuccess);
        const executor = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext({
                providerExecutionPolicy: null,
            })),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: directFetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            runProfileRepair,
            env: {
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'apify_v1',
                ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary',
                SELFHOSTED_AUTH_ENABLED: 'true',
                SCRAPER_PROFILE: 'selfhosted',
                SCRAPER_PROFILES_BATCH: 'selfhosted',
                SCRAPER_FOLLOWERS: 'selfhosted_auth',
                SCRAPER_FOLLOWING: 'apify',
                SCRAPER_LIKERS: 'selfhosted_auth',
                SCRAPER_COMMENTS: 'apify',
            },
        });
        const stage = stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        );

        await expect(executor(stage)).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
        await expect(executor(stage)).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');

        expect(directFetcher).toHaveBeenCalledOnce();
        expect(runProfileRepair).not.toHaveBeenCalled();
        expect(profileStore.store.checkpointFreshApify).toHaveBeenCalledOnce();
        expect(profileStore.store.checkpointRepair).not.toHaveBeenCalled();
        expect(vi.mocked(profileStore.store.checkpointFreshApify).mock.calls[0]![0]).toMatchObject({
            freshAdmission: 'paid_earlybird',
        });
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledTimes(2);
        expect(providers.bindAdapterCheckpoint.mock.calls.map(([input]) => input)).toEqual([
            expect.objectContaining({
                operationKey: expect.stringMatching(/^profile-fallback:/),
                credentialSlot: 'secondary',
            }),
            expect.objectContaining({
                operationKey: expect.stringMatching(/^profile-fallback:/),
                credentialSlot: 'secondary',
            }),
        ]);
    });

    it('rejects a foreign fallback checkpoint before ordinary Apify provider work', async () => {
        const usernames = ['alice', 'bob'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const providers = providerStore();
        const directFetcher = vi.fn();
        const executor = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext()),
            profileCheckpointStore: inMemoryProfileStore({
                ...completedFallbackResume(usernames, [success('bob', 'apify')]),
                jobKey: 'track:profiles:batch:0',
            }).store,
            providerRunStore: providers.value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: directFetcher,
            env: {
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'apify_v1',
                ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'secondary',
            },
        });

        await expect(executor(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).rejects.toThrow('FRESH_PROVENANCE_PROFILE_CHECKPOINT_UNPROVEN');
        expect(directFetcher).not.toHaveBeenCalled();
        expect(providers.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it('persists all primary outcomes before binding and freezes exactly unresolved fallback input', async () => {
        const usernames = ['alice', 'bob'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const callOrder: string[] = [];
        const profileStore = inMemoryProfileStore(null);
        vi.mocked(profileStore.store.checkpointPrimary).mockImplementation(async (input) => {
            callOrder.push('primary-persisted');
            const unresolved = input.results
                .filter(result => result.outcome.status !== 'success')
                .map(result => result.outcome.requestedUsername);
            const next: AnalysisV2ProfileFetchResume = {
                requestId,
                jobKey: input.jobKey,
                requestedUsernames: [...input.requestedUsernames],
                frozenUnresolvedUsernames: unresolved,
                primaryResults: input.results as AnalysisV2ProfileFetchResume['primaryResults'],
                fallbackResults: [],
                primaryCapturedAt: capturedAt,
                fallbackCapturedAt: null,
                ...unrepaired(),
            };
            const replacement = inMemoryProfileStore(next);
            vi.mocked(profileStore.store.load).mockImplementation(replacement.store.load);
            vi.mocked(profileStore.store.checkpointFallback).mockImplementation(
                replacement.store.checkpointFallback
            );
            return next;
        });
        const providers = providerStore(callOrder);
        const snapshots: ProfilesBatchSnapshot[] = [];
        const reportActiveProfile = vi.fn(async () => undefined);
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            await options.onProfileStart?.('alice');
            await options.onProfileResolved?.(profile('alice'));
            await options.onProfileStart?.('bob');
            const primary = [success('alice'), failure('bob')] as ProfileAttemptResult[];
            snapshots.push({ attempt: 'primary', requested: [...requested] });
            await options.persistAttemptOutcomes({
                attempt: 'primary',
                source: 'selfhosted',
                requestedUsernames: requested,
                results: primary,
            });
            expect(callOrder).toEqual([
                'primary-persisted',
                'bind:profile-fallback',
            ]);
            await options.onProfileStart?.('bob');
            const fallback = [{ ...success('bob', 'apify'), profile: profile('bob') }];
            snapshots.push({ attempt: 'fallback', requested: ['bob'] });
            await options.persistAttemptOutcomes({
                attempt: 'fallback',
                source: 'apify',
                requestedUsernames: ['bob'],
                results: fallback,
            });
            return {
                results: [primary[0]!, fallback[0]!],
                profiles: [profile('alice'), profile('bob')],
                primaryResults: primary,
                fallbackResults: fallback,
                frozenUnresolvedUsernames: ['bob'],
            };
        });
        const executor = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext({
                accessMode: 'test_entitlement',
                providerExecutionPolicy: authorizedProviderPolicy,
                planId: 'plus',
                detailedMutualLimit: 900,
            })),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providers.value,
            env: authorizedProviderEnv,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
        });
        const dagState = state({
            planId: 'plus',
            relationships: relationshipManifest(topology),
        });

        await expect(executor({
            ...stageContext('profile_fetch', dagState, 0),
            reportActiveProfile,
        })).resolves.toMatchObject({
            checkpoint: { manifest: { itemCount: 2, producerInputHash: inputHash } },
        });
        expect(reportActiveProfile.mock.calls).toEqual([
            ['alice', undefined, { currentOrdinal: 1, totalCount: 2, callPhase: 'fetching' }],
            ['alice', {
                profilePicUrl: 'https://images.example/alice.jpg',
                feedImageUrls: ['https://images.example/0.jpg'],
            }, { currentOrdinal: 1, totalCount: 2, callPhase: 'persisting' }],
            ['bob', undefined, { currentOrdinal: 2, totalCount: 2, callPhase: 'fetching' }],
            ['bob', undefined, { currentOrdinal: 2, totalCount: 2, callPhase: 'fetching' }],
        ]);
        expect(snapshots).toEqual([
            { attempt: 'primary', requested: ['alice', 'bob'] },
            { attempt: 'fallback', requested: ['bob'] },
        ]);
        expect(profileStore.store.checkpointFallback).toHaveBeenCalledWith(expect.objectContaining({
            results: [expect.objectContaining({ outcome: expect.objectContaining({
                requestedUsername: 'bob',
            }) })],
        }));
        expect(profileStore.store.checkpointPrimary).toHaveBeenCalledWith(
            expect.objectContaining({
                results: expect.arrayContaining([
                    expect.objectContaining({
                        outcome: expect.objectContaining({
                            requestedUsername: 'bob',
                            status: 'failed',
                            failureCategory: 'timeout',
                            httpStatus: 504,
                        }),
                    }),
                ]),
            })
        );
        expect(providers.bindAdapterCheckpoint).toHaveBeenCalledWith(
            expect.objectContaining({ credentialSlot: 'tertiary' })
        );
    });

    it('reports only the unresolved fallback profile when resuming a durable primary attempt', async () => {
        const usernames = ['alice', 'bob'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const primary = [success('alice'), failure('bob')] as ProfileAttemptResult[];
        const profileStore = inMemoryProfileStore({
            requestId,
            jobKey: 'track:profiles:batch:0',
            requestedUsernames: usernames,
            frozenUnresolvedUsernames: ['bob'],
            primaryResults: primary as AnalysisV2ProfileFetchResume['primaryResults'],
            fallbackResults: [],
            primaryCapturedAt: capturedAt,
            fallbackCapturedAt: null,
            ...unrepaired(),
        });
        const reportActiveProfile = vi.fn(async () => undefined);
        const fetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            expect(requested).toEqual(usernames);
            expect(options.resume?.frozenUnresolvedUsernames).toEqual(['bob']);
            await options.onProfileStart?.('bob');
            const fallback = [{ ...success('bob', 'apify'), profile: profile('bob') }];
            await options.persistAttemptOutcomes({
                attempt: 'fallback',
                source: 'apify',
                requestedUsernames: ['bob'],
                results: fallback,
            });
            return {
                results: [primary[0]!, fallback[0]!],
                profiles: [profile('alice'), profile('bob')],
                primaryResults: primary,
                fallbackResults: fallback,
                frozenUnresolvedUsernames: ['bob'],
            };
        });
        const executor = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            providerRunStore: providerStore().value,
            evidenceStore: relationshipEvidence(usernames),
            getProfilesBatchV2: fetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            env: betaProviderEnv,
        });

        await executor({
            ...stageContext(
                'profile_fetch',
                state({ relationships: relationshipManifest(topology) }),
                0
            ),
            reportActiveProfile,
        });

        expect(fetcher).toHaveBeenCalledOnce();
        expect(reportActiveProfile.mock.calls).toEqual([[
            'bob',
            undefined,
            { currentOrdinal: 2, totalCount: 2, callPhase: 'fetching' },
        ]]);
        expect(profileStore.store.checkpointPrimary).not.toHaveBeenCalled();
        expect(profileStore.store.checkpointFallback).toHaveBeenCalledOnce();
    });

    it('accepts exactly 90 percent candidate coverage with three incomplete failures in 30', async () => {
        const capture = captureNextInput(3);
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const failures = usernames.slice(-3).map(username => incompleteFailure(username));
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);

        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: inMemoryProfileStore(
                completedFallbackResume(usernames, failures)
            ).store,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).resolves.toMatchObject({
            checkpoint: { manifest: { itemCount: 30 } },
        });
        expect(capture).toHaveBeenCalledExactlyOnceWith(
            'candidate-profile-batch-v1', ['target', 0, ...usernames], [
                ...usernames.slice(0, -3).map(username => expect.objectContaining({
                    outcome: expect.objectContaining({ requestedUsername: username, status: 'success' }),
                })),
                ...failures,
            ],
        );
    });

    it('accepts the rounded 90 percent boundary with two incomplete failures in 27', async () => {
        const usernames = Array.from({ length: 27 }, (_, index) => `user${index}`);
        const failures = usernames.slice(-2).map(username => incompleteFailure(username));
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);

        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: inMemoryProfileStore(
                completedFallbackResume(usernames, failures)
            ).store,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).resolves.toMatchObject({
            checkpoint: { manifest: { itemCount: 27 } },
        });
    });

    it('rejects candidate coverage below 90 percent even after a repair that resolves nothing', async () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const failures = usernames.slice(-4).map(username => incompleteFailure(username));
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);

        // Four failures in thirty exceed the three-failure budget. The seam attempts a repair
        // that comes back still failing, so the gate must still reject: repair adds a route to
        // success, never budget.
        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: inMemoryProfileStore(
                completedFallbackResume(usernames, failures)
            ).store,
            runProfileRepair: repairRunner(),
            providerRunStore: providerStore().value,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
    });

    it('rejects a non-incomplete candidate profile failure within the numeric bound', async () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const failedUsername = usernames.at(-1)!;
        const resume = completedFallbackResume(usernames, [
            failure(failedUsername, 'apify') as AnalysisV2ProfileFetchResume['fallbackResults'][number],
        ]);
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);

        // A single non-incomplete failure sits inside the numeric bound but is not `incomplete`,
        // so the gate rejects it; the repair likewise returns a non-incomplete failure and cannot
        // launder it into a pass.
        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: inMemoryProfileStore(resume).store,
            runProfileRepair: repairRunner(),
            providerRunStore: providerStore().value,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
    });

    it('proceeds without repair for a terminal incomplete target outcome', async () => {
        const profileStore = inMemoryProfileStore({
            ...completedFallbackResume(['target'], [incompleteFailure('target')]),
            jobKey: 'track:target-evidence:collect',
        });
        const getPostLikers = vi.fn();
        const getPostComments = vi.fn();
        const runProfileRepair = repairRunner();
        const checkpointTargetEvidence = vi.fn(async (value: AnalysisV2TargetEvidenceCheckpointInput) => ({
            revision: 1, resultHash, inputHash: value.inputHash, interactorCount: 0, likerCount: 0, commentCount: 0,
        }));

        await expect(createAnalysisV2TargetEvidenceExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            profileCheckpointStore: profileStore.store,
            interactionAdapter: { getPostLikers, getPostComments },
            runProfileRepair,
            env: betaProviderEnv,
            evidenceStore: { checkpointTargetEvidence } as unknown as AnalysisV2EvidenceStore,
        })(stageContext('target_evidence', state()))).resolves.toMatchObject({
            checkpoint: { kind: 'target_evidence' },
        });
        expect(checkpointTargetEvidence.mock.calls[0]![0].rows).toEqual([]);

        expect(getPostLikers).not.toHaveBeenCalled();
        expect(getPostComments).not.toHaveBeenCalled();
        // Repair belongs to the profile-fetch stage only; the target-evidence path never attempts it.
        expect(runProfileRepair).not.toHaveBeenCalled();
        expect(profileStore.store.checkpointRepair).not.toHaveBeenCalled();
    });

    it('evaluateProfileBatchCompleteness accepts exactly 90 percent coverage with three incomplete failures in 30', () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const failedUsernames = usernames.slice(-3);
        const final = usernames.map(username => (
            failedUsernames.includes(username) ? incompleteFailure(username) : success(username)
        ));

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(true);
        expect(result.allowedFailures).toBe(3);
        expect(result.failedUsernames).toEqual(failedUsernames);
    });

    it('evaluateProfileBatchCompleteness accepts exactly 90 percent coverage with three schema failures in 30', () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const failedUsernames = usernames.slice(-3);
        const final = usernames.map(username => (
            failedUsernames.includes(username) ? schemaFailure(username) : success(username)
        ));

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(true);
        expect(result.allowedFailures).toBe(3);
        expect(result.failedUsernames).toEqual(failedUsernames);
    });

    it('evaluateProfileBatchCompleteness accepts the rounded 90 percent boundary with two incomplete failures in 27', () => {
        const usernames = Array.from({ length: 27 }, (_, index) => `user${index}`);
        const failedUsernames = usernames.slice(-2);
        const final = usernames.map(username => (
            failedUsernames.includes(username) ? incompleteFailure(username) : success(username)
        ));

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(true);
        expect(result.allowedFailures).toBe(2);
        expect(result.failedUsernames).toEqual(failedUsernames);
    });

    it('evaluateProfileBatchCompleteness rejects three incomplete failures in 28 with allowedFailures of two', () => {
        const usernames = Array.from({ length: 28 }, (_, index) => `user${index}`);
        const failedUsernames = usernames.slice(-3);
        const final = usernames.map(username => (
            failedUsernames.includes(username) ? incompleteFailure(username) : success(username)
        ));

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(false);
        expect(result.allowedFailures).toBe(2);
    });

    it('evaluateProfileBatchCompleteness rejects schema failures below 90 percent coverage', () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const final = usernames.map((username, index) => (
            index >= 26 ? schemaFailure(username) : success(username)
        ));

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(false);
        expect(result.allowedFailures).toBe(3);
    });

    it('evaluateProfileBatchCompleteness accepts a schema failure within the numeric bound', () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const failedUsername = usernames.at(-1)!;
        const final = usernames.map(username => (
            username === failedUsername ? schemaFailure(username) : success(username)
        ));

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(true);
        expect(result.failedUsernames).toEqual([failedUsername]);
    });

    it('evaluateProfileBatchCompleteness rejects a timeout failure within the numeric bound', () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const failedUsername = usernames.at(-1)!;
        const final = usernames.map(username => (
            username === failedUsername ? failure(username, 'apify') : success(username)
        ));

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(false);
    });

    it('evaluateProfileBatchCompleteness never counts unavailable results and excludes them from failedUsernames', () => {
        const usernames = Array.from({ length: 28 }, (_, index) => `user${index}`);
        const incompleteUsernames = usernames.slice(-3, -1);
        const unavailableUsername = usernames.at(-1)!;
        const final = usernames.map((username): AnalysisV2CheckpointResult => {
            if (incompleteUsernames.includes(username)) return incompleteFailure(username);
            if (username === unavailableUsername) {
                return unavailable(username) as AnalysisV2CheckpointResult;
            }
            return success(username);
        });

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(true);
        expect(result.allowedFailures).toBe(2);
        expect(result.failedUsernames).toEqual(incompleteUsernames);
        expect(result.failedUsernames).not.toContain(unavailableUsername);
    });

    it('evaluateProfileBatchCompleteness rejects a length mismatch between final results and requested usernames', () => {
        const usernames = ['alice', 'bob', 'carol', 'dave', 'erin'];
        const final = usernames.slice(0, 4).map(username => success(username));

        const result = evaluateProfileBatchCompleteness(final, usernames);

        expect(result.satisfied).toBe(false);
    });

    it('keeps a primary success ahead of a repair row for the same username', async () => {
        const usernames = ['alice', 'bob', 'carol'];
        // Bob is the only unresolved username and his fallback already succeeded, so nothing
        // else in this batch depends on the repair route. The server only ever repairs a
        // merged failure, so a repair row for alice cannot arise in production; the ordering
        // is pinned regardless, because primary evidence outranks every later attempt.
        const base = {
            ...completedFallbackResume(usernames, [failure('bob', 'apify')]),
            fallbackResults: [success('bob', 'apify')],
        };

        await expect(profileBatchResultHashOf(withRepair(base, [failure('alice', 'apify')])))
            .resolves.toBe(await profileBatchResultHashOf(base));
        await expect(profileBatchResultHashOf(withRepair(base, [repairSuccess('alice')])))
            .resolves.toBe(await profileBatchResultHashOf(base));
    });

    it('promotes a repair success over a failed fallback for the same username', async () => {
        const usernames = ['alice', 'bob', 'carol'];
        const base = completedFallbackResume(usernames, [failure('bob', 'apify')]);
        const repaired = { ...base, primaryResults: [
            base.primaryResults[0]!,
            repairSuccess('bob'),
            base.primaryResults[2]!,
        ], frozenUnresolvedUsernames: [], fallbackResults: [], fallbackCapturedAt: null };

        // Without the repair row the merged outcome is a non-incomplete failure and the gate
        // rejects the whole batch, so the promotion is the only thing that can pass it.
        await expect(profileBatchResultHashOf(base))
            .rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
        await expect(profileBatchResultHashOf(withRepair(base, [repairSuccess('bob')])))
            .resolves.toBe(await profileBatchResultHashOf(repaired));
    });

    it('keeps a failed repair as the terminal outcome over a failed fallback', async () => {
        const usernames = Array.from({ length: 10 }, (_, index) => `user${index}`);
        const failedUsername = usernames.at(-1)!;
        const base = completedFallbackResume(usernames, [incompleteFailure(failedUsername)]);

        // One incomplete failure in ten sits inside the 90 percent gate.
        await expect(profileBatchResultHashOf(base)).resolves.toBeTypeOf('string');
        // The repair attempt is the most recent terminal evidence and it timed out, so the
        // merged outcome is a non-incomplete failure and the gate must still reject.
        await expect(profileBatchResultHashOf(
            withRepair(base, [failure(failedUsername, 'apify')])
        )).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
    });

    it('counts every repaired failure against the 90 percent gate', async () => {
        const usernames = Array.from({ length: 10 }, (_, index) => `user${index}`);
        const failedUsernames = usernames.slice(-2);
        const failures = failedUsernames.map(username => incompleteFailure(username));
        const base = completedFallbackResume(usernames, failures);

        // Two incomplete failures in ten exceed allowedFailures of one whether the terminal
        // evidence came from the fallback or the repair: a repair never buys back budget.
        await expect(profileBatchResultHashOf(withRepair(base, failures)))
            .rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
        expect(evaluateProfileBatchCompleteness(
            usernames.map(username => (
                failedUsernames.includes(username) ? incompleteFailure(username) : success(username)
            )),
            usernames
        )).toMatchObject({ satisfied: false, allowedFailures: 1, failedUsernames });
    });

    it('leaves an unrepaired batch byte-identical to the fallback-only merge', async () => {
        const usernames = Array.from({ length: 10 }, (_, index) => `user${index}`);
        const base = completedFallbackResume(usernames, [incompleteFailure(usernames.at(-1)!)]);

        expect(base.repairResults).toEqual([]);
        // Golden captured at 592aa50, before the repair route entered the merge at all.
        await expect(profileBatchResultHashOf(base)).resolves.toBe(
            '7fcd6fb24e9d7ed7bb89ab13e821d1141fe95040053d4454abed6cc5f20c0813'
        );
    });

    it('hashes a repaired batch identically across two evaluations of one checkpoint', async () => {
        const usernames = ['alice', 'bob', 'carol'];
        const resume = withRepair(
            completedFallbackResume(usernames, [failure('bob', 'apify')]),
            [repairSuccess('bob')]
        );

        await expect(profileBatchResultHashOf(resume))
            .resolves.toBe(await profileBatchResultHashOf(resume));
    });

    it('never binds an Apify profile fallback or repair for paid selfhosted_auth', async () => {
        const usernames = Array.from({ length: 10 }, (_, index) => `user${index}`);
        const failed = usernames.slice(-2);
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const store = inMemoryProfileStore(
            completedFallbackResume(usernames, failed.map(username => incompleteFailure(username)))
        );
        const runProfileRepair = repairRunner(repairSuccess);
        const runs = providerStore();

        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: store.store,
            runProfileRepair,
            providerRunStore: runs.value,
            env: {
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1',
                SELFHOSTED_AUTH_ENABLED: 'true',
                SCRAPER_FOLLOWERS: 'selfhosted_auth',
                SCRAPER_FOLLOWING: 'selfhosted_auth',
                SCRAPER_LIKERS: 'selfhosted_auth',
                SCRAPER_COMMENTS: 'selfhosted_auth',
                SCRAPER_FALLBACK: 'false',
            },
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');

        expect(runProfileRepair).not.toHaveBeenCalled();
        expect(runs.bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it('repairs a below-gate batch and passes once the repair succeeds', async () => {
        const usernames = Array.from({ length: 10 }, (_, index) => `user${index}`);
        const failed = usernames.slice(-2);
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const store = inMemoryProfileStore(
            completedFallbackResume(usernames, failed.map(username => incompleteFailure(username)))
        );
        const runProfileRepair = repairRunner(repairSuccess);
        const runs = providerStore();

        // Two incomplete failures in ten exceed the one-failure budget, so the fallback-only
        // merge fails the gate. The repair resolves both, and only then does the batch pass.
        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: store.store,
            runProfileRepair,
            providerRunStore: runs.value,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).resolves.toMatchObject({ checkpoint: { manifest: { itemCount: 10 } } });

        expect(runProfileRepair).toHaveBeenCalledTimes(1);
        expect(runProfileRepair.mock.calls[0]![0].usernames).toEqual(failed);
        // The repair reserves its own ledger row under the profile-repair operation key while
        // resolving its slot through the profile-fallback slot policy.
        expect(runs.bindAdapterCheckpoint).toHaveBeenCalledTimes(1);
        expect(runs.bindAdapterCheckpoint.mock.calls[0]![0].operationKey)
            .toMatch(/^profile-repair:[0-9a-f]{64}$/);
    });

    it('fails closed instead of opening an unauthorized profile-repair source for the trusted cohort', async () => {
        const usernames = Array.from({ length: 10 }, (_, index) => `user${index}`);
        const failed = new Set(usernames.slice(-2));
        const mutualRows = usernames.map((username, index) => ({
            username,
            isPrivate: false,
            mutualOrdinal: index + 1,
        }));
        const resume: AnalysisV2ProfileFetchResume = {
            requestId,
            jobKey: 'track:profiles:batch:0',
            requestedUsernames: usernames,
            frozenUnresolvedUsernames: usernames.filter(username => failed.has(username)),
            primaryResults: usernames.map(username => (
                failed.has(username)
                    ? incompleteFailure(username, 'apify')
                    : success(username, 'apify')
            )) as AnalysisV2ProfileFetchResume['primaryResults'],
            fallbackResults: [],
            primaryCapturedAt: capturedAt,
            fallbackCapturedAt: null,
            ...unrepaired(),
        };
        const runProfileRepair = repairRunner(repairSuccess);
        const bindAdapterCheckpoint = vi.fn(async (identity: AnalysisV2ProviderRunReservationInput) => {
            const stored = storedRun(identity);
            return {
                stored,
                checkpoint: {
                    logicalProvider: stored.logicalProvider,
                    actorId: stored.actorId,
                    credentialSlot: stored.credentialSlot,
                    maxChargeUsd: stored.maxChargeUsd,
                    resumeRunId: stored.runId!,
                },
            };
        });

        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(requestContext({
                accessMode: 'test_entitlement',
                planId: 'basic',
                providerExecutionPolicy: authorizedProviderPolicy,
            })),
            evidenceStore: {
                loadRelationshipStaging: vi.fn(async () => ({
                    detailedPublicUsernames: usernames,
                    mutualRows,
                })),
            } as unknown as AnalysisV2EvidenceStore,
            profileCheckpointStore: inMemoryProfileStore(resume).store,
            providerRunStore: {
                bindAdapterCheckpoint,
                load: vi.fn(),
            } as unknown as AnalysisV2ProviderRunStore,
            genderRoutingManifestStore: {
                loadSelectedUsernames: vi.fn(async () => usernames.map((username, index) => ({
                    username,
                    mutualOrdinal: index + 1,
                    candidateKey: `mutual:${index + 1}`,
                    ordinal: index + 1,
                }))),
            } as unknown as AnalysisV2GenderRoutingManifestStore,
            runProfileRepair,
            env: authorizedProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(createAnalysisV2CollectionTopology('profiles', usernames)) }),
            0
        ))).rejects.toThrow('FRESH_PROVENANCE_PROFILE_REPAIR_UNAUTHORIZED');

        expect(runProfileRepair).not.toHaveBeenCalled();
        // A strict resume that would require repair is rejected before the
        // generic profile binding/provider boundary; profile-repair is not an
        // approved fresh provenance operation.
        expect(bindAdapterCheckpoint).not.toHaveBeenCalled();
    });

    it('never repairs a batch the fallback-only merge already clears', async () => {
        const usernames = Array.from({ length: 10 }, (_, index) => `user${index}`);
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const runProfileRepair = repairRunner();

        // One incomplete failure in ten is inside the gate, so there is nothing to repair and
        // nothing to spend.
        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: inMemoryProfileStore(
                completedFallbackResume(usernames, [incompleteFailure(usernames.at(-1)!)])
            ).store,
            runProfileRepair,
            providerRunStore: providerStore().value,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).resolves.toMatchObject({ checkpoint: { manifest: { itemCount: 10 } } });

        expect(runProfileRepair).not.toHaveBeenCalled();
    });

    it('never starts a second repair for a batch whose repair already completed', async () => {
        const usernames = ['alice', 'bob', 'carol'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const runProfileRepair = repairRunner();
        // The repair already ran and did NOT resolve bob, so the batch still fails the gate. This
        // is the case the idempotency guard exists for: a completed-but-insufficient repair must
        // fail terminally rather than start a second paid run. (A repair that succeeded would be
        // caught by the gate-satisfied guard instead, so it cannot prove this on its own.)
        const resume = withRepair(
            completedFallbackResume(usernames, [failure('bob', 'apify')]),
            [failure('bob', 'apify')]
        );

        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: inMemoryProfileStore(resume).store,
            runProfileRepair,
            providerRunStore: providerStore().value,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');

        expect(runProfileRepair).not.toHaveBeenCalled();
    });

    it('does not checkpoint a repair that threw before returning outcomes', async () => {
        const usernames = ['alice', 'bob', 'carol'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const store = inMemoryProfileStore(
            completedFallbackResume(usernames, [failure('bob', 'apify')])
        );
        // The adapter throws on a RESTRICTED-pin failure or a still-pending run; the error must
        // propagate and no repair checkpoint may be written.
        const runProfileRepair = vi.fn(async () => {
            throw new Error('SCRAPING_ACCESS_ERROR: replacement profile Actor run is not restricted.');
        });

        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: store.store,
            runProfileRepair,
            providerRunStore: providerStore().value,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(topology) }),
            0
        ))).rejects.toThrow('SCRAPING_ACCESS_ERROR');

        expect(store.store.checkpointRepair).not.toHaveBeenCalled();
    });

    it('rejects wrong batches, girlfriend leakage, ambiguous failures, and ambiguous starts', async () => {
        const usernames = ['alice', 'bob'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const dagState = state({ relationships: relationshipManifest(topology) });
        const complete = inMemoryProfileStore(completedResume(usernames));

        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: complete.store,
            env: betaProviderEnv,
        })(stageContext('profile_fetch', dagState, 1))).rejects.toThrow(
            'ANALYSIS_V2_PROFILE_BATCH_MISMATCH'
        );

        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(['alice', 'girlfriend']),
            profileCheckpointStore: complete.store,
            env: betaProviderEnv,
        })(stageContext(
            'profile_fetch',
            state({ relationships: relationshipManifest(
                createAnalysisV2CollectionTopology('profiles', ['alice', 'girlfriend'])
            ) }),
            0
        ))).rejects.toThrow('ANALYSIS_V2_GIRLFRIEND_EXCLUSION_LEAK');

        const verifiedUnavailable = inMemoryProfileStore({
            ...completedResume(usernames, [success('alice'), failure('bob')]),
            frozenUnresolvedUsernames: ['bob'],
            fallbackResults: [
                unavailable('bob') as AnalysisV2ProfileFetchResume['fallbackResults'][number],
            ],
            fallbackCapturedAt: capturedAt,
        });
        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: verifiedUnavailable.store,
            env: betaProviderEnv,
        })(stageContext('profile_fetch', dagState, 0))).resolves.toMatchObject({
            checkpoint: { manifest: { itemCount: 2 } },
        });

        const ambiguousTerminal = inMemoryProfileStore({
            ...completedResume(usernames, [success('alice'), failure('bob')]),
            frozenUnresolvedUsernames: ['bob'],
            fallbackResults: [
                failure('bob', 'apify') as AnalysisV2ProfileFetchResume['fallbackResults'][number],
            ],
            fallbackCapturedAt: capturedAt,
        });
        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: ambiguousTerminal.store,
            runProfileRepair: repairRunner(),
            providerRunStore: providerStore().value,
            env: betaProviderEnv,
        })(stageContext('profile_fetch', dagState, 0))).rejects.toThrow(
            'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE'
        );

        const primaryOnly = inMemoryProfileStore(null);
        const ambiguousFetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1]
        ) => {
            await options.persistAttemptOutcomes({
                attempt: 'primary',
                source: 'selfhosted',
                requestedUsernames: requested,
                results: [success('alice'), failure('bob')],
            });
            throw new Error('SCRAPING_AMBIGUOUS_START_ERROR: unknown Actor start');
        });
        await expect(createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: primaryOnly.store,
            providerRunStore: providerStore().value,
            getProfilesBatchV2: ambiguousFetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
            env: betaProviderEnv,
        })(stageContext('profile_fetch', dagState, 0))).rejects.toThrow(
            'SCRAPING_AMBIGUOUS_START_ERROR'
        );
        expect(primaryOnly.store.checkpointPrimary).toHaveBeenCalledOnce();
        expect(primaryOnly.store.checkpointFallback).not.toHaveBeenCalled();
    });

    it('derives a stable batch result hash from the durable canonical checkpoint', async () => {
        const usernames = ['alice', 'bob'];
        const topology = createAnalysisV2CollectionTopology('profiles', usernames);
        const complete = inMemoryProfileStore(completedResume(usernames));
        const fetcher = vi.fn();
        const reportActiveProfile = vi.fn(async () => undefined);
        const executor = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(betaRequestContext()),
            evidenceStore: relationshipEvidence(usernames),
            profileCheckpointStore: complete.store,
            getProfilesBatchV2: fetcher,
            env: betaProviderEnv,
        });
        const dagState = state({ relationships: relationshipManifest(topology) });

        const first = await executor({
            ...stageContext('profile_fetch', dagState, 0),
            reportActiveProfile,
        });
        const second = await executor({
            ...stageContext('profile_fetch', dagState, 0),
            reportActiveProfile,
        });
        expect(first.checkpoint.manifest.resultHash).toBe(second.checkpoint.manifest.resultHash);
        expect(first.checkpoint.manifest.resultHash).toMatch(/^[a-f0-9]{64}$/);
        expect(fetcher).not.toHaveBeenCalled();
        expect(reportActiveProfile).not.toHaveBeenCalled();
    });

    it('routes Basic from the fresh public mutual snapshot, persists its durable selection, and schedules exactly 100 profiles', async () => {
        const mutualRows = routingMutualRows(101);
        const usernamesByOrdinal = new Map(mutualRows.map(row => [row.mutualOrdinal, row.username]));
        const routing = routingManifestStore(usernamesByOrdinal);
        const relationshipEvidenceStore = {
            checkpointRelationshipSide: vi.fn(async () => ({})),
            freezeRelationships: vi.fn(async () => ({
                revision: 1,
                resultHash,
                exclusionDecisionHash: 'f'.repeat(64),
                followersResultHash: resultHash,
                followingResultHash: resultHash,
                mutualCount: 101,
                publicCount: 101,
                privateCount: 0,
                detailedPublicCount: 101,
                unscreenedPublicCount: 0,
            })),
            loadRelationshipStaging: vi.fn(async () => ({
                excludedUsername: 'girlfriend',
                detailedPublicUsernames: mutualRows.slice(0, 100).map(row => row.username),
                privateMutualUsernames: [],
                mutualRows,
            })),
        } as unknown as AnalysisV2EvidenceStore;
        const assessor = vi.fn(async (candidates: readonly { candidateKey: string }[]) => new Map(
            candidates.map(candidate => [candidate.candidateKey, candidate.candidateKey === 'mutual:1'
                ? { femaleScore: 0.05, maleScore: 0.9, uncertaintyScore: 0.05, evidence: 'name_only' as const }
                : { femaleScore: 0.9, maleScore: 0.05, uncertaintyScore: 0.05, evidence: 'name_only' as const }])
        ));
        const assessorFactory = vi.fn(() => assessor);
        const request = requestContext({
            accessMode: 'test_entitlement',
            providerExecutionPolicy: authorizedProviderPolicy,
            followersDeclaredCount: 0,
            followingDeclaredCount: 0,
        });
        const relationshipExecutor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(request),
            evidenceStore: relationshipEvidenceStore,
            genderRoutingManifestStore: routing.store,
            revenueGenderRoutingAssessorFactory: assessorFactory,
            env: {
                ...authorizedProviderEnv,
                ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET: 'routing-test-secret-at-least-thirty-two-characters',
            },
        });

        const relationship = await relationshipExecutor(stageContext('relationships', state()));
        const selectedUsernames = routing.selected().map(row => (
            usernamesByOrdinal.get(row.mutualOrdinal)!
        ));
        expect(assessor).toHaveBeenCalledTimes(11);
        expect(assessorFactory).toHaveBeenCalledWith(expect.objectContaining({
            accessMode: 'test_entitlement',
            planId: 'basic',
            jobKey: 'track:relationships:collect',
        }));
        expect(assessor.mock.calls.every(([rows]) => rows.length <= 10)).toBe(true);
        expect(assessor.mock.calls.flatMap(([rows]) => rows)).toHaveLength(101);
        expect(JSON.stringify(assessor.mock.calls[0]?.[0])).not.toContain('mutualOrdinal');
        expect(relationship.checkpoint.manifest.detailedSelectedPublicCount).toBe(100);
        expect(relationship.checkpoint.manifest.profileBatches).toEqual(
            createAnalysisV2CollectionTopology('profiles', selectedUsernames)
        );

        const persistedState = state({
            relationships: relationship.checkpoint.manifest,
        });
        const persistedPlan = buildAnalysisV2DagPlan(requestId, persistedState);
        expect(persistedPlan.jobs.filter(job => job.track === 'profiles').reduce(
            (count, job) => count + (job.batch === null ? 0 : relationship.checkpoint.manifest
                .profileBatches[job.batch]!.itemCount),
            0,
        )).toBe(100);

        const profiles = inMemoryProfileStore(null);
        const profileFetcher = vi.fn(async (
            requested: readonly string[],
            options: Parameters<typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2>[1],
        ) => {
            const results = requested.map(username => success(username, 'apify'));
            await options.persistAttemptOutcomes({
                attempt: 'fresh_apify',
                source: 'apify',
                requestedUsernames: requested,
                results,
            });
            return {
                results,
                profiles: requested.map(username => profile(username)),
                primaryResults: results,
                fallbackResults: [],
                frozenUnresolvedUsernames: [],
            };
        });
        const profileExecutor = createAnalysisV2ProfileFetchExecutor({
            requestContextStore: contextStore(request),
            evidenceStore: relationshipEvidenceStore,
            profileCheckpointStore: profiles.store,
            providerRunStore: providerStore().value,
            genderRoutingManifestStore: routing.store,
            env: {
                ...authorizedProviderEnv,
                ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET: 'routing-test-secret-at-least-thirty-two-characters',
            },
            getProfilesBatchV2: profileFetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
        });
        await profileExecutor(stageContext('profile_fetch', state({
            relationships: relationship.checkpoint.manifest,
        }), 0));
        expect(profileFetcher).toHaveBeenCalledWith(selectedUsernames.slice(0, 30), expect.any(Object));
        expect(profileFetcher.mock.calls[0]?.[0]).not.toEqual(
            mutualRows.slice(0, 30).map(row => row.username)
        );
    });

    it('routes Standard through the DAG with its durable 200-row selection', async () => {
        const standardRows = routingMutualRows(201);
        const standardRouting = routingManifestStore(new Map(
            standardRows.map(row => [row.mutualOrdinal, row.username])
        ));
        const standardAssessor = vi.fn(async (candidates: readonly { candidateKey: string }[]) => new Map(
            candidates.map(candidate => [candidate.candidateKey, {
                femaleScore: 0.9,
                maleScore: 0.05,
                uncertaintyScore: 0.05,
                evidence: 'name_only' as const,
            }])
        ));
        const standardRequest = requestContext({
            accessMode: 'test_entitlement',
            providerExecutionPolicy: authorizedProviderPolicy,
            planId: 'standard',
            detailedMutualLimit: 600,
            followersDeclaredCount: 0,
            followingDeclaredCount: 0,
        });
        const standardExecutor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(standardRequest),
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(async () => ({})),
                freezeRelationships: vi.fn(async () => ({
                    revision: 1, resultHash, exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash, followingResultHash: resultHash,
                    mutualCount: 201, publicCount: 201, privateCount: 0,
                    detailedPublicCount: 201, unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend', detailedPublicUsernames: [],
                    privateMutualUsernames: [], mutualRows: standardRows,
                })),
            } as unknown as AnalysisV2EvidenceStore,
            genderRoutingManifestStore: standardRouting.store,
            revenueGenderRoutingAssessor: standardAssessor,
            env: {
                ...authorizedProviderEnv,
                ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET: 'routing-test-secret-at-least-thirty-two-characters',
            },
        });
        const standard = await standardExecutor(stageContext('relationships', state({ planId: 'standard' })));
        expect(standardAssessor).toHaveBeenCalledWith(expect.any(Array), 1);
        expect(standard.checkpoint.manifest.detailedSelectedPublicCount).toBe(200);
        expect(standard.checkpoint.manifest.profileBatches.reduce(
            (count, batch) => count + batch.itemCount,
            0,
        )).toBe(200);
        const persistedPlan = buildAnalysisV2DagPlan(requestId, state({
            planId: 'standard',
            relationships: standard.checkpoint.manifest,
        }));
        expect(persistedPlan.jobs.filter(job => job.track === 'profiles').reduce(
            (count, job) => count + (job.batch === null ? 0 : standard.checkpoint.manifest
                .profileBatches[job.batch]!.itemCount),
            0,
        )).toBe(200);

    });

    it('terminalizes a strict routing failure as manual review after exactly one failed-candidate retry', async () => {
        const publicRows = routingMutualRows(101);
        const routing = routingManifestStore(new Map(
            publicRows.map(row => [row.mutualOrdinal, row.username])
        ));
        const assessor = vi.fn(async (
            _candidates: readonly RevenueGenderRoutingModelCandidate[],
            _attempt: 1 | 2,
        ) => {
            void _candidates;
            void _attempt;
            return new Map();
        });
        const manualReview = vi.fn(async () => ({
            disposition: 'manual_review' as const,
            created: true,
            replayed: false,
        }));
        const request = requestContext({
            accessMode: 'test_entitlement',
            providerExecutionPolicy: authorizedProviderPolicy,
            followersDeclaredCount: 0,
            followingDeclaredCount: 0,
        });
        const executor = createAnalysisV2RelationshipsExecutor({
            requestContextStore: contextStore(request),
            evidenceStore: {
                checkpointRelationshipSide: vi.fn(async () => ({})),
                freezeRelationships: vi.fn(async () => ({
                    revision: 1, resultHash, exclusionDecisionHash: 'f'.repeat(64),
                    followersResultHash: resultHash, followingResultHash: resultHash,
                    mutualCount: 101, publicCount: 101, privateCount: 0,
                    detailedPublicCount: 101, unscreenedPublicCount: 0,
                })),
                loadRelationshipStaging: vi.fn(async () => ({
                    excludedUsername: 'girlfriend', detailedPublicUsernames: [],
                    privateMutualUsernames: [], mutualRows: publicRows,
                })),
            } as unknown as AnalysisV2EvidenceStore,
            genderRoutingManifestStore: routing.store,
            revenueGenderRoutingAssessor: assessor,
            revenueCostOperationStore: { manualReview } as unknown as RevenueCostOperationStore,
            env: {
                ...authorizedProviderEnv,
                ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET: 'routing-test-secret-at-least-thirty-two-characters',
            },
        });

        await expect(executor(stageContext('relationships', state())))
            .rejects.toThrow('GENDER_ROUTING_ROUTING_UNAVAILABLE');

        expect(assessor).toHaveBeenCalledTimes(22);
        expect(assessor.mock.calls.filter(([, attempt]) => attempt === 1)).toHaveLength(11);
        expect(assessor.mock.calls.filter(([, attempt]) => attempt === 2)).toHaveLength(11);
        expect(manualReview).toHaveBeenCalledWith({
            requestId,
            reasonCode: 'routing_failure',
        });
        expect(routing.publication.value).toBeNull();
    });

    it('fails closed for Basic 401 and Standard 801 before routing or provider work', async () => {
        for (const testCase of [
            { planId: 'basic' as const, population: 401, detailedCap: 300, injectAssessor: false },
            { planId: 'standard' as const, population: 801, detailedCap: 600, injectAssessor: true },
        ] as const) {
            const publicRows = routingMutualRows(testCase.population);
            const assessor = vi.fn();
            const getFollowers = vi.fn();
            const getFollowing = vi.fn();
            const manifestStore = {
                begin: vi.fn(),
                publish: vi.fn(),
                loadSelected: vi.fn(),
                loadSelectedUsernames: vi.fn(),
            } as unknown as AnalysisV2GenderRoutingManifestStore;
            const executor = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(requestContext({
                    accessMode: 'test_entitlement',
                    providerExecutionPolicy: authorizedProviderPolicy,
                    planId: testCase.planId,
                    detailedMutualLimit: testCase.detailedCap,
                    followersDeclaredCount: 0,
                    followingDeclaredCount: 0,
                })),
                evidenceStore: {
                    checkpointRelationshipSide: vi.fn(async () => ({})),
                    freezeRelationships: vi.fn(async () => ({
                        revision: 1, resultHash, exclusionDecisionHash: 'f'.repeat(64),
                        followersResultHash: resultHash, followingResultHash: resultHash,
                        mutualCount: testCase.population, publicCount: testCase.population,
                        privateCount: 0, detailedPublicCount: testCase.detailedCap,
                        unscreenedPublicCount: testCase.population - testCase.detailedCap,
                    })),
                    loadRelationshipStaging: vi.fn(async () => ({
                        excludedUsername: 'girlfriend', detailedPublicUsernames: [],
                        privateMutualUsernames: [], mutualRows: publicRows,
                    })),
                } as unknown as AnalysisV2EvidenceStore,
                genderRoutingManifestStore: manifestStore,
                revenueGenderRoutingAssessor: testCase.injectAssessor ? assessor : undefined,
                getFollowers: getFollowers as unknown as typeof import('@/lib/services/instagram/scraper').getFollowers,
                getFollowing: getFollowing as unknown as typeof import('@/lib/services/instagram/scraper').getFollowing,
                env: {
                    ...authorizedProviderEnv,
                    ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET: 'routing-test-secret-at-least-thirty-two-characters',
                },
            });

            await expect(executor(stageContext(
                'relationships',
                state({ planId: testCase.planId }),
            ))).rejects.toThrow('ANALYSIS_V2_GENDER_ROUTING_POPULATION_DRIFT');
            expect(assessor).not.toHaveBeenCalled();
            expect(manifestStore.begin).not.toHaveBeenCalled();
            expect(manifestStore.publish).not.toHaveBeenCalled();
            expect(manifestStore.loadSelected).not.toHaveBeenCalled();
            expect(manifestStore.loadSelectedUsernames).not.toHaveBeenCalled();
            expect(getFollowers).not.toHaveBeenCalled();
            expect(getFollowing).not.toHaveBeenCalled();
        }
    });

    it('fails closed at the paid profile boundary for Basic 401 and Standard 801', async () => {
        for (const testCase of [
            { planId: 'basic' as const, population: 401, detailedCap: 300 },
            { planId: 'standard' as const, population: 801, detailedCap: 600 },
        ] as const) {
            const selectedLoader = vi.fn();
            const profileFetcher = vi.fn();
            const executor = createAnalysisV2ProfileFetchExecutor({
                requestContextStore: contextStore(requestContext({
                    accessMode: 'test_entitlement',
                    providerExecutionPolicy: authorizedProviderPolicy,
                    planId: testCase.planId,
                    detailedMutualLimit: testCase.detailedCap,
                })),
                evidenceStore: {
                    loadRelationshipStaging: vi.fn(async () => ({
                        excludedUsername: 'girlfriend', detailedPublicUsernames: [],
                        privateMutualUsernames: [],
                        mutualRows: routingMutualRows(testCase.population),
                    })),
                } as unknown as AnalysisV2EvidenceStore,
                profileCheckpointStore: { load: vi.fn() } as unknown as AnalysisV2ProfileFetchCheckpointStore,
                genderRoutingManifestStore: {
                    loadSelectedUsernames: selectedLoader,
                } as unknown as AnalysisV2GenderRoutingManifestStore,
                getProfilesBatchV2: profileFetcher as unknown as typeof import('@/lib/services/instagram/scraper').getProfilesBatchV2,
                env: {
                    ...authorizedProviderEnv,
                    ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET: 'routing-test-secret-at-least-thirty-two-characters',
                },
            });

            await expect(executor(stageContext('profile_fetch', state({
                planId: testCase.planId,
                relationships: {
                    revision: 1,
                    resultHash,
                    detectedMutualCount: testCase.population,
                    publicCount: testCase.population,
                    privateCount: 0,
                    detailedSelectedPublicCount: testCase.detailedCap,
                    notScreenedPublicCount: testCase.population - testCase.detailedCap,
                    profileBatches: [],
                    privateNameBatches: [],
                },
            }), 0))).rejects.toThrow('ANALYSIS_V2_GENDER_ROUTING_POPULATION_DRIFT');
            expect(selectedLoader).not.toHaveBeenCalled();
            expect(profileFetcher).not.toHaveBeenCalled();
        }
    });

    it('leaves production, Plus, and beta free-pool relationship topology on the legacy path', async () => {
        const cases = [
            {
                request: requestContext({ followersDeclaredCount: 0, followingDeclaredCount: 0 }),
                dagState: state(),
            },
            {
                request: requestContext({
                    accessMode: 'test_entitlement',
                    providerExecutionPolicy: authorizedProviderPolicy,
                    planId: 'plus',
                    detailedMutualLimit: 900,
                    followersDeclaredCount: 0,
                    followingDeclaredCount: 0,
                }),
                dagState: state({ planId: 'plus' }),
            },
            {
                request: requestContext({
                    accessMode: 'test_entitlement',
                    providerExecutionPolicy: betaProviderPolicy,
                    followersDeclaredCount: 0,
                    followingDeclaredCount: 0,
                }),
                dagState: state(),
            },
        ];
        for (const testCase of cases) {
            const assessor = vi.fn();
            const assessorFactory = vi.fn(() => assessor);
            const manifestStore = {
                begin: vi.fn(async () => { throw new Error('routing should not begin'); }),
            } as unknown as AnalysisV2GenderRoutingManifestStore;
            const executor = createAnalysisV2RelationshipsExecutor({
                requestContextStore: contextStore(testCase.request),
                evidenceStore: {
                    checkpointRelationshipSide: vi.fn(async () => ({})),
                    freezeRelationships: vi.fn(async () => ({
                        revision: 1, resultHash, exclusionDecisionHash: 'f'.repeat(64),
                        followersResultHash: resultHash, followingResultHash: resultHash,
                        mutualCount: 1, publicCount: 1, privateCount: 0,
                        detailedPublicCount: 1, unscreenedPublicCount: 0,
                    })),
                    loadRelationshipStaging: vi.fn(async () => ({
                        excludedUsername: 'girlfriend',
                        detailedPublicUsernames: ['legacy_candidate'],
                        privateMutualUsernames: [],
                        mutualRows: routingMutualRows(1),
                    })),
                } as unknown as AnalysisV2EvidenceStore,
                genderRoutingManifestStore: manifestStore,
                revenueGenderRoutingAssessor: assessor,
                revenueGenderRoutingAssessorFactory: assessorFactory,
                env: { ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET: 'routing-test-secret-at-least-thirty-two-characters' },
            });
            const result = await executor(stageContext('relationships', testCase.dagState));
            expect(result.checkpoint.manifest.profileBatches).toEqual(
                createAnalysisV2CollectionTopology('profiles', ['legacy_candidate'])
            );
            expect(assessor).not.toHaveBeenCalled();
            expect(assessorFactory).not.toHaveBeenCalled();
            expect(manifestStore.begin).not.toHaveBeenCalled();
        }
    });
});

interface ProfilesBatchSnapshot {
    attempt: 'primary' | 'fallback';
    requested: string[];
}

function relationshipManifest(profileBatches: readonly {
    batch: number;
    itemCount: number;
    inputHash: string;
}[]) {
    return {
        revision: 1,
        resultHash,
        detectedMutualCount: profileBatches.reduce((sum, batch) => sum + batch.itemCount, 0),
        publicCount: profileBatches.reduce((sum, batch) => sum + batch.itemCount, 0),
        privateCount: 0,
        detailedSelectedPublicCount: profileBatches.reduce(
            (sum, batch) => sum + batch.itemCount,
            0
        ),
        notScreenedPublicCount: 0,
        profileBatches,
        privateNameBatches: [],
    };
}

function routingManifestStore(usernamesByOrdinal: ReadonlyMap<number, string>) {
    const publication: { value: AnalysisV2GenderRoutingManifestPublishInput | null } = { value: null };
    const complete = (input: AnalysisV2GenderRoutingManifestPublishInput) => ({
        status: 'complete' as const,
        attemptCount: 1,
        requestId: input.requestId,
        relationshipCheckpointId: input.relationshipCheckpointId,
        policyVersion: input.policyVersion,
        planId: input.planId,
        canonicalInputHmac: input.canonicalInputHmac,
        populationCount: input.populationCount,
        detailedCap: input.detailedCap,
        relationshipJobInputHash: input.jobInputHash,
        selectedCount: input.selectedCount,
        modelAttemptedCount: input.modelAttemptedCount,
        modelValidCount: input.modelValidCount,
        modelFailedCount: input.modelFailedCount,
        modelRetriedCount: input.modelRetriedCount,
        quotaFemaleShortfall: input.quotaShortfalls.female,
        quotaUncertaintyShortfall: input.quotaShortfalls.uncertainty,
        femalePriorityCount: input.bucketCounts.female_priority,
        uncertaintyCount: input.bucketCounts.uncertainty,
        maleDeprioritizedCount: input.bucketCounts.male_deprioritized,
        selectedFemalePriorityCount: input.selectedBucketCounts.female_priority,
        selectedUncertaintyCount: input.selectedBucketCounts.uncertainty,
        selectedMaleDeprioritizedCount: input.selectedBucketCounts.male_deprioritized,
    });
    const selected = () => publication.value!.rows
        .filter(row => row.selected)
        .sort((left, right) => left.ordinal! - right.ordinal!)
        .map(row => ({
            mutualOrdinal: row.mutualOrdinal,
            candidateKey: row.candidateKey,
            selectionSlot: row.selectionSlot!,
            ordinal: row.ordinal!,
        }));
    const store: AnalysisV2GenderRoutingManifestStore = {
        loadCurrentComplete: vi.fn(async () => null),
        begin: vi.fn(async input => ({
            status: 'building' as const,
            attemptCount: 1,
            requestId: input.requestId,
            relationshipCheckpointId: input.relationshipCheckpointId,
            policyVersion: input.policyVersion,
            planId: input.planId,
            canonicalInputHmac: input.canonicalInputHmac,
            populationCount: input.populationCount,
            detailedCap: input.detailedCap,
            relationshipJobInputHash: input.jobInputHash,
        })),
        publish: vi.fn(async input => {
            publication.value = input;
            return complete(input);
        }),
        loadSelected: vi.fn(async () => selected()),
        loadSelectedUsernames: vi.fn(async () => selected().map(row => ({
            ...row,
            username: usernamesByOrdinal.get(row.mutualOrdinal) ?? '',
        }))),
    };
    return { store, publication, selected };
}

function routingMutualRows(count: number) {
    return Array.from({ length: count }, (_, index) => ({
        username: `routing_${index + 1}`,
        isPrivate: false,
        isVerified: false,
        fullName: `Routing ${index + 1}`,
        profilePicUrl: `https://images.example/routing_${index + 1}.jpg`,
        mutualOrdinal: index + 1,
        followingOrdinal: index + 1,
        detailedOrdinal: index + 1,
    }));
}

function relationshipEvidence(usernames: readonly string[]): AnalysisV2EvidenceStore {
    return {
        loadRelationshipStaging: vi.fn(async () => ({
            detailedPublicUsernames: [...usernames],
        })),
    } as unknown as AnalysisV2EvidenceStore;
}
