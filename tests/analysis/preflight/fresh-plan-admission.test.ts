import { describe, expect, it, vi } from 'vitest';
import { currentDevStandardArchive } from '@/lib/services/dev-ui/standard-archive-runtime';
import type { InstagramProfile } from '@/lib/types/instagram';
import type { ProviderCallContext } from '@/lib/services/instagram/providers/types';
import {
    ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES,
    AnalysisV2FreshAdmissionError,
    AnalysisV2FreshAdmissionLeaseBusyError,
    processAnalysisV2FreshAdmission,
    markAnalysisV2FreshAdmissionDispatched,
    releaseAnalysisV2FreshAdmissionDispatch,
    reserveAnalysisV2FreshAdmission,
    type AnalysisV2FreshAdmissionRpcClient,
} from '../../../lib/services/analysis/fresh-plan-admission';
import { PreflightWorkerRetryError } from '../../../lib/services/analysis/preflight';
import type {
    PreflightProviderRunStore,
    StoredPreflightProviderRun,
} from '../../../lib/services/analysis/preflight-provider-run';
import { PREFLIGHT_PROVIDER_DEADLINE_MS } from '../../../lib/services/analysis/preflight-runtime-policy';

vi.mock('@/lib/services/dev-ui/standard-archive-runtime', () => ({
    currentDevStandardArchive: vi.fn(() => null),
}));

const PREFLIGHT_ID = '123e4567-e89b-42d3-a456-426614174000';
const USER_ID = '123e4567-e89b-42d3-b456-426614174001';
const ADMISSION_TOKEN = '123e4567-e89b-42d3-a456-426614174003';
const CLAIM_TOKEN = '123e4567-e89b-42d3-a456-426614174004';
const DISPATCH_TOKEN = '123e4567-e89b-42d3-a456-426614174005';
const DISPATCH_GENERATION = 3;
const ENTITLEMENT_JTI_HASH = 'a'.repeat(64);
const REFRESHED_AT = '2026-07-14T01:00:00.000Z';
const FRESH_ENV = Object.freeze({
    ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'quinary',
    ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET: Buffer.alloc(32, 7).toString('base64'),
});

// The dev paid worker is the only route that still reads the target through
// the anonymous self-hosted crawler, and only for test entitlements.
const SELFHOSTED_DEV_ENV = Object.freeze({
    ...FRESH_ENV,
    DEV_LIVE_WORKLOAD: 'paid',
    K_SERVICE: 'dev-live-paid',
});

const pricing = {
    basic: { status: 'deferred', currency: 'KRW', amountKrw: null },
    standard: { status: 'deferred', currency: 'KRW', amountKrw: null },
    plus: { status: 'deferred', currency: 'KRW', amountKrw: null },
} as const;

function cards(required: 'basic' | 'standard' | 'plus' = 'standard') {
    const order = ['basic', 'standard', 'plus'] as const;
    const capacities = {
        basic: { followers: 400, following: 400 },
        standard: { followers: 800, following: 800 },
        plus: { followers: 1_200, following: 1_200 },
    };
    const limits = { basic: 300, standard: 600, plus: 900 };
    return Object.fromEntries(order.map((planId, index) => {
        const requiredIndex = order.indexOf(required);
        return [planId, {
            launchStatus: 'test_only',
            relationshipCapacity: capacities[planId],
            detailedMutualLimit: limits[planId],
            selectionState: index < requiredIndex
                ? 'unavailable'
                : index === requiredIndex ? 'required' : 'available_upgrade',
            unavailableReason: index < requiredIndex ? 'below_required_plan' : null,
        }];
    }));
}

function pendingRow(overrides: Record<string, unknown> = {}) {
    return {
        admission_status: 'pending',
        should_enqueue: true,
        admission_generation: 2,
        dispatch_generation: DISPATCH_GENERATION,
        dispatch_token: DISPATCH_TOKEN,
        selected_plan_id: 'standard',
        selected_plan_allowed: null,
        admission_token: null,
        admission_refreshed_at: null,
        target_followers_count: null,
        target_following_count: null,
        capacity_required_plan_id: null,
        required_plan_id: null,
        plan_cards_snapshot: null,
        pricing_version: 'deferred',
        pricing_snapshot: pricing,
        admission_error_code: null,
        ...overrides,
    };
}

function readyRow(overrides: Record<string, unknown> = {}) {
    return {
        ...pendingRow(),
        admission_status: 'ready',
        should_enqueue: false,
        selected_plan_allowed: true,
        admission_token: ADMISSION_TOKEN,
        dispatch_token: null,
        admission_refreshed_at: REFRESHED_AT,
        target_followers_count: 620,
        target_following_count: 710,
        capacity_required_plan_id: 'standard',
        required_plan_id: 'standard',
        plan_cards_snapshot: cards(),
        ...overrides,
    };
}

function profile(overrides: Partial<InstagramProfile> = {}): InstagramProfile {
    return {
        username: 'target.account',
        followersCount: 620,
        followingCount: 710,
        postsCount: 8,
        isPrivate: false,
        isVerified: false,
        ...overrides,
    };
}

function succeedingApifyFetch(result: InstagramProfile, runId = 'FreshAdmissionRun456') {
    return vi.fn(async (_username: string, context?: ProviderCallContext) => {
        const identity = {
            logicalProvider: 'apify' as const,
            actorId: 'apify/instagram-profile-scraper',
            credentialSlot: 'quinary' as const,
            maxChargeUsd: 0.0026 as const,
        };
        await context?.onBeforeRunStart?.(identity);
        await context?.onRunStarted?.(runId);
        await context?.onCostRunStarted?.({ ...identity, runId });
        await context?.onCostRunFinished?.({
            ...identity,
            runId,
            status: 'succeeded',
            usageTotalUsd: null,
        });
        return result;
    });
}

function clientWith(handler: (
    name: string,
    params: Record<string, unknown>
) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>) {
    const rpc = vi.fn(handler);
    return { client: { rpc } as AnalysisV2FreshAdmissionRpcClient, rpc };
}

function reservationInput(selectedPlanId: 'basic' | 'standard' | 'plus' = 'standard') {
    return {
        preflightId: PREFLIGHT_ID,
        userId: USER_ID,
        selectedPlanId,
        entitlementJtiHash: ENTITLEMENT_JTI_HASH,
    };
}

function workerInput() {
    return {
        preflightId: PREFLIGHT_ID,
        generation: 2,
        dispatchGeneration: DISPATCH_GENERATION,
        dispatchToken: DISPATCH_TOKEN,
    };
}

function storedProviderRun(
    status: StoredPreflightProviderRun['status'] = 'succeeded'
): StoredPreflightProviderRun {
    const rejected = status === 'rejected';
    return {
        preflightId: PREFLIGHT_ID,
        operationKey: 'target-profile-fresh-admission:g4',
        inputHash: 'f'.repeat(64),
        logicalProvider: 'apify',
        actorId: 'apify/instagram-profile-scraper',
        credentialSlot: 'quinary',
        maxChargeUsd: 0.0026,
        status,
        runId: status === 'starting' || rejected ? null : 'FreshAdmissionRun123',
        actualUsageUsd: status === 'succeeded' ? 0.0026 : rejected ? 0 : null,
        reservedAt: '2026-07-14T01:00:00.000Z',
        runStartedAt: status === 'starting' || rejected
            ? null
            : '2026-07-14T01:00:01.000Z',
        terminalizedAt: ['starting', 'running'].includes(status)
            ? null
            : '2026-07-14T01:00:02.000Z',
        usageReconciledAt: status === 'succeeded' || rejected
            ? '2026-07-14T01:00:02.000Z'
            : null,
    };
}

function providerRunStore(
    existing: StoredPreflightProviderRun | null = null
): PreflightProviderRunStore & {
    markReusableProfileSchemaV1: ReturnType<typeof vi.fn>;
} {
    let current = existing;
    return {
        load: vi.fn(async input => current ? { ...current, inputHash: input.inputHash } : null),
        reserve: vi.fn(async input => {
            current = {
                ...storedProviderRun('starting'),
                inputHash: input.inputHash,
                credentialSlot: input.credentialSlot,
            };
            return { created: true, run: current };
        }),
        reserveFree: vi.fn(async input => {
            current = {
                ...storedProviderRun('starting'),
                inputHash: input.inputHash,
                credentialSlot: 'quinary',
            };
            return { created: true, run: current };
        }),
        checkpointStarted: vi.fn(async input => {
            current = {
                ...storedProviderRun('running'),
                inputHash: input.inputHash,
                credentialSlot: input.credentialSlot,
                runId: input.runId,
            };
            return current;
        }),
        checkpointRejected: vi.fn(async input => {
            current = {
                ...storedProviderRun('rejected'),
                inputHash: input.inputHash,
                credentialSlot: input.credentialSlot,
            };
            return current;
        }),
        checkpointTerminal: vi.fn(async input => {
            current = {
                ...storedProviderRun(input.status),
                inputHash: input.inputHash,
                credentialSlot: input.credentialSlot,
                runId: input.runId,
                actualUsageUsd: input.actualUsageUsd,
            };
            return current;
        }),
        markReusableProfileSchemaV1: vi.fn(async () => 'marked' as const),
    };
}

describe('durable fresh V2 admission reservation', () => {
    it('reserves one idempotent Cloud Run refresh without fetching Instagram in-process', async () => {
        const { client, rpc } = clientWith(async () => ({
            data: [pendingRow()],
            error: null,
        }));

        await expect(reserveAnalysisV2FreshAdmission(client, reservationInput(), {
            createAdmissionToken: () => ADMISSION_TOKEN,
            createDispatchToken: () => DISPATCH_TOKEN,
        })).resolves.toEqual({
            state: 'pending',
            shouldEnqueue: true,
            generation: 2,
            dispatchGeneration: DISPATCH_GENERATION,
            dispatchToken: DISPATCH_TOKEN,
        });
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.reserveRpc,
            {
                p_preflight_id: PREFLIGHT_ID,
                p_user_id: USER_ID,
                p_selected_plan_id: 'standard',
                p_entitlement_jti_hash: ENTITLEMENT_JTI_HASH,
                p_admission_token: ADMISSION_TOKEN,
                p_dispatch_token: DISPATCH_TOKEN,
                p_workload_role: 'paid',
                p_contract_version: 2,
            }
        );
    });

    it('does not request another task while the exact generation holds an active lease', async () => {
        const { client } = clientWith(async () => ({
            data: [pendingRow({
                admission_status: 'processing',
                should_enqueue: false,
                dispatch_token: null,
            })],
            error: null,
        }));

        await expect(reserveAnalysisV2FreshAdmission(client, reservationInput(), {
            createAdmissionToken: () => ADMISSION_TOKEN,
            createDispatchToken: () => DISPATCH_TOKEN,
        })).resolves.toEqual({
            state: 'pending',
            shouldEnqueue: false,
            generation: 2,
            dispatchGeneration: DISPATCH_GENERATION,
            dispatchToken: null,
        });
    });

    it('does not recreate a task after the durable dispatch is already reserved or enqueued', async () => {
        const { client } = clientWith(async () => ({
            data: [pendingRow({
                should_enqueue: false,
                dispatch_token: null,
            })],
            error: null,
        }));

        await expect(reserveAnalysisV2FreshAdmission(client, reservationInput(), {
            createAdmissionToken: () => ADMISSION_TOKEN,
            createDispatchToken: () => DISPATCH_TOKEN,
        })).resolves.toEqual({
            state: 'pending',
            shouldEnqueue: false,
            generation: 2,
            dispatchGeneration: DISPATCH_GENERATION,
            dispatchToken: null,
        });
    });

    it('marks success and releases failure with the exact owner-bound dispatch fence', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.markDispatchedRpc) {
                return { data: true, error: null };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseDispatchRpc) {
                return { data: false, error: null };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const dispatch = {
            preflightId: PREFLIGHT_ID,
            userId: USER_ID,
            generation: 2,
            dispatchGeneration: DISPATCH_GENERATION,
            dispatchToken: DISPATCH_TOKEN,
        };

        await expect(markAnalysisV2FreshAdmissionDispatched(client, dispatch))
            .resolves.toBe('marked');
        await expect(releaseAnalysisV2FreshAdmissionDispatch(client, dispatch))
            .resolves.toBe('already_settled');
        expect(rpc.mock.calls).toContainEqual([
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.markDispatchedRpc,
            {
                p_preflight_id: PREFLIGHT_ID,
                p_user_id: USER_ID,
                p_admission_generation: 2,
                p_dispatch_generation: DISPATCH_GENERATION,
                p_dispatch_token: DISPATCH_TOKEN,
                p_workload_role: 'paid',
                p_contract_version: 2,
            },
        ]);
        expect(rpc.mock.calls).toContainEqual([
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseDispatchRpc,
            {
                p_preflight_id: PREFLIGHT_ID,
                p_user_id: USER_ID,
                p_admission_generation: 2,
                p_dispatch_generation: DISPATCH_GENERATION,
                p_dispatch_token: DISPATCH_TOKEN,
            },
        ]);
    });

    it('returns the committed latest counts and canonical plan cards before consumption', async () => {
        const { client } = clientWith(async () => ({ data: [readyRow()], error: null }));

        await expect(reserveAnalysisV2FreshAdmission(client, reservationInput(), {
            createAdmissionToken: () => ADMISSION_TOKEN,
            createDispatchToken: () => DISPATCH_TOKEN,
        })).resolves.toMatchObject({
            state: 'ready',
            selectedPlanAllowed: true,
            admissionToken: ADMISSION_TOKEN,
            snapshot: {
                followersCount: 620,
                followingCount: 710,
                capacityRequiredPlanId: 'standard',
                requiredPlanId: 'standard',
                selectedPlanId: 'standard',
                plans: [
                    { planId: 'basic', selectionState: 'unavailable' },
                    { planId: 'standard', selectionState: 'required' },
                    { planId: 'plus', selectionState: 'available_upgrade' },
                ],
            },
        });
    });

    it('accepts the stable token already reserved by the same entitlement attempt', async () => {
        const { client } = clientWith(async () => ({ data: [readyRow()], error: null }));

        await expect(reserveAnalysisV2FreshAdmission(client, reservationInput(), {
            createAdmissionToken: () => CLAIM_TOKEN,
            createDispatchToken: () => DISPATCH_TOKEN,
        })).resolves.toMatchObject({
            state: 'ready',
            admissionToken: ADMISSION_TOKEN,
        });
    });

    it('surfaces stale cheap-plan rejection with the already committed latest snapshot', async () => {
        const { client } = clientWith(async () => ({
            data: [readyRow({
                selected_plan_id: 'basic',
                selected_plan_allowed: false,
            })],
            error: null,
        }));

        await expect(reserveAnalysisV2FreshAdmission(
            client,
            reservationInput('basic'),
            {
                createAdmissionToken: () => ADMISSION_TOKEN,
                createDispatchToken: () => DISPATCH_TOKEN,
            }
        )).resolves.toMatchObject({
            state: 'ready',
            selectedPlanAllowed: false,
            snapshot: {
                followersCount: 620,
                requiredPlanId: 'standard',
                selectedPlanId: 'basic',
            },
        });
    });

    it('maps only bounded database errors and rejects inconsistent results', async () => {
        const bounded = clientWith(async () => ({
            data: null,
            error: { code: 'P0001', message: 'ANALYSIS_V2_PREFLIGHT_EXPIRED' },
        }));
        await expect(reserveAnalysisV2FreshAdmission(
            bounded.client,
            reservationInput()
        )).rejects.toEqual(
            new AnalysisV2FreshAdmissionError('ANALYSIS_V2_PREFLIGHT_EXPIRED')
        );

        const malformed = clientWith(async () => ({
            data: [readyRow({ admission_token: null })],
            error: null,
        }));
        await expect(reserveAnalysisV2FreshAdmission(
            malformed.client,
            reservationInput(),
            {
                createAdmissionToken: () => ADMISSION_TOKEN,
                createDispatchToken: () => DISPATCH_TOKEN,
            }
        )).rejects.toThrow('invalid ready result');
    });
});

describe('durable fresh V2 admission worker', () => {
    it.each(['valid', 'missing', 'other target', 'invalid count'] as const)(
        'handles a %s archived count confirmation before any provider reservation', async caseName => {
            const load = vi.fn(async () => {
                if (caseName === 'missing') throw new Error('DEV_STANDARD_ARCHIVE_UNAVAILABLE');
                return {
                    username: caseName === 'other target' ? 'other.account' : 'target.account',
                    followersCount: caseName === 'invalid count' ? 10_000_001 : 620,
                    followingCount: 710, isPrivate: false,
                };
            });
            vi.mocked(currentDevStandardArchive).mockReturnValueOnce({
                mode: 'replay', load, find: vi.fn(), capture: vi.fn(), seal: vi.fn(),
                ready: () => true, beginPreflightCapture: vi.fn(),
                fail: () => { throw new Error('DEV_STANDARD_ARCHIVE_UNAVAILABLE'); },
            });
            const complete = ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc;
            const failure = ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc;
            const claimRpc = ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc;
            const { client, rpc } = clientWith(async name => {
                if (name === claimRpc) return { data: [{
                    claimed: true, admission_status: 'processing', target_instagram_id: 'target.account',
                    access_mode: 'test_entitlement', analysis_entry_channel: 'standard',
                }], error: null };
                if (name === complete) return {
                    data: [{ admission_status: 'ready', admission_error_code: null }], error: null,
                };
                if (name === failure) return { data: [{
                    admission_status: 'blocked', failure_count: 3,
                    admission_error_code: 'ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE',
                }], error: null };
                throw new Error(`unexpected RPC ${name}`);
            });
            const runs = providerRunStore();
            const getProfile = vi.fn();
            const getAuthenticatedProfile = vi.fn();
            const getFallbackProfile = vi.fn();
            const onClaimed = vi.fn();
            await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
                getProfile, getAuthenticatedProfile, getFallbackProfile, onClaimed,
                providerRunStore: runs, createClaimToken: () => CLAIM_TOKEN, env: {},
            })).resolves.toBe(caseName === 'valid' ? 'ready' : 'blocked');
            expect(load).toHaveBeenCalledExactlyOnceWith('fresh-profile-v1', ['target.account']);
            expect(rpc.mock.invocationCallOrder[0]!).toBeLessThan(load.mock.invocationCallOrder[0]!);
            expect(rpc.mock.calls.map(([name]) => name)).toEqual([
                claimRpc, caseName === 'valid' ? complete : failure,
            ]);
            if (caseName === 'valid') expect(rpc).toHaveBeenLastCalledWith(complete, expect.objectContaining({
                p_claim_token: CLAIM_TOKEN, p_target_instagram_id: 'target.account',
                p_target_followers_count: 620, p_target_following_count: 710, p_target_is_private: false,
            }));
            for (const hook of [
                getProfile, getAuthenticatedProfile, getFallbackProfile, onClaimed,
                runs.load, runs.reserve, runs.reserveFree, runs.markReusableProfileSchemaV1,
            ]) expect(hook).not.toHaveBeenCalled();
        },
    );

    it('uses the count-only self-hosted contract on the dev paid worker and completes the exact claimed generation', async () => {
        const capture = vi.fn(async () => undefined);
        vi.mocked(currentDevStandardArchive).mockReturnValueOnce({
            mode: 'capture', capture, load: vi.fn(), seal: vi.fn(), find: vi.fn(),
            ready: () => true, beginPreflightCapture: vi.fn(),
            fail: () => { throw new Error('capture failed'); },
        });
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'test_entitlement',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                expect(capture).toHaveBeenCalledExactlyOnceWith('fresh-profile-v1', ['target.account'], {
                    username: 'target.account', followersCount: profile().followersCount,
                    followingCount: profile().followingCount, isPrivate: false,
                });
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const getProfile = vi.fn().mockResolvedValue(profile({
            // No latestPosts: count admission is independent from media completeness.
            postsCount: 50,
        }));
        const workerStartedAt = Date.now();

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile,
            providerRunStore: providerRunStore(),
            env: SELFHOSTED_DEV_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('ready');

        expect(getProfile).toHaveBeenCalledWith('target.account', {
            invocationDeadlineAtMs: expect.any(Number),
        });
        const invocationDeadlineAtMs = getProfile.mock.calls[0][1]?.invocationDeadlineAtMs;
        expect(invocationDeadlineAtMs).toBeGreaterThanOrEqual(
            workerStartedAt + PREFLIGHT_PROVIDER_DEADLINE_MS
        );
        expect(invocationDeadlineAtMs).toBeLessThanOrEqual(
            Date.now() + PREFLIGHT_PROVIDER_DEADLINE_MS
        );
        expect(rpc).toHaveBeenNthCalledWith(
            1,
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc,
            expect.objectContaining({
                p_preflight_id: PREFLIGHT_ID,
                p_admission_generation: 2,
                p_dispatch_generation: DISPATCH_GENERATION,
                p_dispatch_token: DISPATCH_TOKEN,
                p_claim_token: CLAIM_TOKEN,
            })
        );
        expect(rpc).toHaveBeenNthCalledWith(
            2,
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc,
            expect.objectContaining({
                p_target_followers_count: 620,
                p_target_following_count: 710,
                p_target_is_private: false,
            })
        );
    });

    it('reads a production paid order straight from Apify without the self-hosted crawler', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const callOrder: string[] = [];
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                callOrder.push('complete');
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore();
        const getProfile = vi.fn();
        const fallback = succeedingApifyFetch(profile({ postsCount: 0, latestPosts: [] }));
        vi.mocked(runs.markReusableProfileSchemaV1).mockImplementationOnce(async () => {
            callOrder.push('attest');
            return 'marked';
        });

        try {
            await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
                getProfile,
                getFallbackProfile: fallback,
                providerRunStore: runs,
                env: FRESH_ENV,
                createClaimToken: () => CLAIM_TOKEN,
            })).resolves.toBe('ready');

            expect(getProfile).not.toHaveBeenCalled();
            expect(fallback).toHaveBeenCalledOnce();
            expect(runs.reserve).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ credentialSlot: 'quinary' })
            );
            expect(runs.reserveFree).not.toHaveBeenCalled();
            expect(callOrder).toEqual(['attest', 'complete']);
            expect(info.mock.calls.flat().join('\n')).not.toContain(
                'preflight_profile_fallback_entered'
            );
            expect(rpc).toHaveBeenLastCalledWith(
                ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc,
                expect.objectContaining({
                    p_target_followers_count: 620,
                    p_target_following_count: 710,
                    p_target_is_private: false,
                })
            );
        } finally {
            info.mockRestore();
        }
    });

    it('settles a failed first Apify read of a production order without a second paid read', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc) {
                return {
                    data: [{ admission_status: 'pending', failure_count: 1, admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const getProfile = vi.fn();
        // A schema failure is fallback-eligible on the self-hosted route.
        const fallback = vi.fn().mockRejectedValue(
            new Error('SCRAPING_SCHEMA_ERROR: malformed profile dataset')
        );

        try {
            await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
                getProfile,
                getFallbackProfile: fallback,
                providerRunStore: providerRunStore(),
                env: FRESH_ENV,
                createClaimToken: () => CLAIM_TOKEN,
            })).rejects.toMatchObject({
                message: 'PREFLIGHT_WORKER_RETRY',
                classification: { category: 'schema', workerAttemptCount: 1 },
            });
            expect(getProfile).not.toHaveBeenCalled();
            expect(fallback).toHaveBeenCalledOnce();
            expect(info.mock.calls.flat().join('\n')).not.toContain(
                'preflight_profile_fallback_entered'
            );
            expect(rpc).toHaveBeenLastCalledWith(
                ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc,
                expect.objectContaining({ p_claim_token: CLAIM_TOKEN })
            );
        } finally {
            info.mockRestore();
        }
    });

    it('uses the marker-free legacy claim only for an explicitly marked drain invocation', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === 'claim_analysis_v2_preflight_admission_v3') {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getFallbackProfile: succeedingApifyFetch(profile({ latestPosts: [] })),
            providerRunStore: providerRunStore(),
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
            legacyDrain: true,
        })).resolves.toBe('ready');

        expect(rpc).toHaveBeenNthCalledWith(
            1,
            'claim_analysis_v2_preflight_admission_v3',
            expect.not.objectContaining({
                p_workload_role: expect.anything(),
                p_contract_version: expect.anything(),
            })
        );
    });

    it('starts paid fresh admission with the authenticated profile provider', async () => {
        const { client } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const getProfile = vi.fn();
        const getFallbackProfile = vi.fn();
        const getAuthenticatedProfile = vi.fn().mockResolvedValue(profile());
        const env = {
            ...FRESH_ENV,
            ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1',
            SELFHOSTED_AUTH_ENABLED: 'true',
            SCRAPER_FOLLOWERS: 'selfhosted_auth',
            SCRAPER_FOLLOWING: 'selfhosted_auth',
            SCRAPER_LIKERS: 'selfhosted_auth',
            SCRAPER_COMMENTS: 'selfhosted_auth',
        };

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile,
            getAuthenticatedProfile,
            getFallbackProfile,
            providerRunStore: providerRunStore(),
            env,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('ready');

        expect(getAuthenticatedProfile).toHaveBeenCalledWith(
            'target.account',
            expect.objectContaining({
                selfHostedAuthIdentity: {
                    operationKey: expect.stringMatching(/^target-profile:[0-9a-f]{64}$/),
                    inputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
                },
            })
        );
        expect(getProfile).not.toHaveBeenCalled();
        expect(getFallbackProfile).not.toHaveBeenCalled();
    });

    it('uses a durable Apify fresh-admission run for a test-entitlement claim despite self-hosted collection selectors', async () => {
        const { client } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'test_entitlement',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore();
        const getProfile = vi.fn();
        const getAuthenticatedProfile = vi.fn().mockResolvedValue(profile());
        const getFallbackProfile = vi.fn(async (
            _username: string,
            context?: ProviderCallContext
        ) => {
            const identity = {
                logicalProvider: 'apify' as const,
                actorId: 'apify/instagram-profile-scraper',
                credentialSlot: 'quinary' as const,
                maxChargeUsd: 0.0026 as const,
            };
            await context?.onBeforeRunStart?.(identity);
            await context?.onRunStarted?.('FreshAdmissionRevenueRun1');
            await context?.onCostRunStarted?.({
                ...identity,
                runId: 'FreshAdmissionRevenueRun1',
            });
            await context?.onCostRunFinished?.({
                ...identity,
                runId: 'FreshAdmissionRevenueRun1',
                status: 'succeeded',
                usageTotalUsd: 0.0026,
            });
            return profile({ postsCount: 0, latestPosts: [] });
        });
        const env = {
            ...FRESH_ENV,
            SELFHOSTED_AUTH_ENABLED: 'true',
            SCRAPER_FOLLOWERS: 'selfhosted_auth',
            SCRAPER_FOLLOWING: 'selfhosted_auth',
            SCRAPER_LIKERS: 'selfhosted_auth',
            SCRAPER_COMMENTS: 'selfhosted_auth',
        };

        await expect(processAnalysisV2FreshAdmission(client, {
            ...workerInput(),
            generation: 1,
        }, {
            getProfile,
            getAuthenticatedProfile,
            getFallbackProfile,
            providerRunStore: runs,
            env,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('ready');

        expect(getProfile).not.toHaveBeenCalled();
        expect(getAuthenticatedProfile).not.toHaveBeenCalled();
        expect(getFallbackProfile).toHaveBeenCalledOnce();
        expect(runs.reserveFree).toHaveBeenCalledOnce();
        expect(runs.checkpointStarted).toHaveBeenCalledOnce();
        expect(runs.checkpointTerminal).toHaveBeenCalledOnce();
        expect(runs.markReusableProfileSchemaV1).toHaveBeenCalledOnce();
    });

    it('settles a test-entitlement paid-fetch error without re-entering the paid provider', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'test_entitlement',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc) {
                return {
                    data: [{
                        admission_status: 'pending',
                        failure_count: 1,
                        admission_error_code: null,
                    }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const getProfile = vi.fn();
        const getAuthenticatedProfile = vi.fn();
        const getFallbackProfile = vi.fn().mockRejectedValue(
            new Error('paid provider unavailable')
        );

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile,
            getAuthenticatedProfile,
            getFallbackProfile,
            providerRunStore: providerRunStore(),
            env: {
                ...FRESH_ENV,
                SELFHOSTED_AUTH_ENABLED: 'true',
                SCRAPER_FOLLOWERS: 'selfhosted_auth',
                SCRAPER_FOLLOWING: 'selfhosted_auth',
                SCRAPER_LIKERS: 'selfhosted_auth',
                SCRAPER_COMMENTS: 'selfhosted_auth',
            },
            createClaimToken: () => CLAIM_TOKEN,
        })).rejects.toMatchObject({
            message: 'PREFLIGHT_WORKER_RETRY',
            classification: { workerAttemptCount: 1 },
        });

        expect(getProfile).not.toHaveBeenCalled();
        expect(getAuthenticatedProfile).not.toHaveBeenCalled();
        expect(getFallbackProfile).toHaveBeenCalledOnce();
        expect(rpc).toHaveBeenLastCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc,
            expect.objectContaining({ p_claim_token: CLAIM_TOKEN })
        );
    });

    it('rejects a claimed admission row without its authoritative access mode', async () => {
        const { client } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile: vi.fn().mockResolvedValue(profile()),
            providerRunStore: providerRunStore(),
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).rejects.toThrow('invalid claim result');
    });

    it.each([
        ['missing', null, 'ANALYSIS_V2_TARGET_NOT_FOUND'],
        ['private', profile({ isPrivate: true }), 'ANALYSIS_V2_TARGET_PRIVATE'],
    ] as const)('terminalizes a %s target without completing', async (_label, value, code) => {
        const { client, rpc } = clientWith(async (name, params) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.blockRpc) {
                return {
                    data: [{
                        admission_status: 'blocked',
                        admission_error_code: params.p_error_code,
                    }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getFallbackProfile: vi.fn().mockResolvedValue(value),
            providerRunStore: providerRunStore(),
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('blocked');
        expect(rpc).toHaveBeenLastCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.blockRpc,
            expect.objectContaining({ p_error_code: code })
        );
    });

    it('resumes an existing successful Apify run before a paid route flip without a second paid run', async () => {
        const callOrder: string[] = [];
        const { client } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                callOrder.push('claim');
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                callOrder.push('complete');
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore(storedProviderRun('succeeded'));
        const getAuthenticatedProfile = vi.fn().mockResolvedValue(profile());
        vi.mocked(runs.markReusableProfileSchemaV1).mockImplementationOnce(async () => {
            callOrder.push('attest');
            return 'already_marked';
        });
        const fallback = vi.fn(async (
            _username: string,
            context?: ProviderCallContext
        ) => {
            expect(callOrder).toEqual(['claim', 'capture']);
            expect(context).toMatchObject({
                resumeRunId: 'FreshAdmissionRun123',
                credentialSlot: 'quinary',
                maxChargeUsd: 0.0026,
            });
            return profile({
                followersCount: 621,
                followingCount: 711,
                postsCount: 0,
                latestPosts: [],
            });
        });

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            onClaimed: async () => { callOrder.push('capture'); },
            getProfile: vi.fn().mockRejectedValue(
                new Error('SCRAPING_SCHEMA_ERROR: selfhosted fixture')
            ),
            getAuthenticatedProfile,
            getFallbackProfile: fallback,
            providerRunStore: runs,
            env: {
                ...FRESH_ENV,
                ANALYSIS_V2_INSTAGRAM_ROUTE: 'selfhosted_auth_v1',
                SELFHOSTED_AUTH_ENABLED: 'true',
            },
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('ready');

        expect(fallback).toHaveBeenCalledOnce();
        expect(getAuthenticatedProfile).not.toHaveBeenCalled();
        expect(runs.reserve).not.toHaveBeenCalled();
        expect(runs.checkpointStarted).not.toHaveBeenCalled();
        expect(runs.markReusableProfileSchemaV1).toHaveBeenCalledWith({
            preflightId: PREFLIGHT_ID,
            claimToken: CLAIM_TOKEN,
            inputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
            runId: 'FreshAdmissionRun123',
        });
        expect(callOrder).toEqual(['claim', 'capture', 'attest', 'complete']);
    });

    it('keeps a pending existing run retryable without consuming the failure budget', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc) {
                return { data: true, error: null };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore(storedProviderRun('running'));
        const fallback = vi.fn(async (
            _username: string,
            context?: ProviderCallContext
        ) => {
            expect(context?.resumeRunId).toBe('FreshAdmissionRun123');
            throw new Error('SCRAPING_RUN_PENDING_ERROR: fixture is still running');
        });

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile: vi.fn().mockRejectedValue(
                new Error('SCRAPING_SCHEMA_ERROR: selfhosted fixture')
            ),
            getFallbackProfile: fallback,
            providerRunStore: runs,
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).rejects.toMatchObject({
            message: 'PREFLIGHT_WORKER_RETRY',
            classification: {
                category: 'run_pending',
                retryable: true,
                workerAttemptCount: null,
            },
        });

        expect(runs.reserve).not.toHaveBeenCalled();
        expect(runs.checkpointStarted).not.toHaveBeenCalled();
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc,
            expect.objectContaining({ p_claim_token: CLAIM_TOKEN })
        );
        expect(rpc).not.toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc,
            expect.anything()
        );
        info.mockRestore();
    });

    it('keeps a replayed definite start rejection out of the paid provider path', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc) {
                return {
                    data: [{
                        admission_status: 'pending',
                        failure_count: 1,
                        admission_error_code: null,
                    }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore(storedProviderRun('rejected'));
        const fallback = vi.fn().mockRejectedValue(
            new Error('paid provider must not be re-entered')
        );

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile: vi.fn().mockRejectedValue(
                new Error('SCRAPING_SCHEMA_ERROR: selfhosted fixture')
            ),
            getFallbackProfile: fallback,
            providerRunStore: runs,
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).rejects.toMatchObject({
            message: 'PREFLIGHT_WORKER_RETRY',
            classification: {
                category: 'provider',
                retryable: true,
                workerAttemptCount: 1,
            },
        });

        expect(fallback).not.toHaveBeenCalled();
        expect(runs.reserve).not.toHaveBeenCalled();
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc,
            expect.objectContaining({ p_claim_token: CLAIM_TOKEN })
        );
    });

    it('releases a transient provider-run persistence failure without consuming the budget', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc) {
                return { data: true, error: null };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore();
        vi.mocked(runs.load).mockRejectedValueOnce(new Error(
            'PREFLIGHT_PROVIDER_RUN_PERSISTENCE_ERROR: transient database failure.'
        ));

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile: vi.fn().mockRejectedValue(
                new Error('SCRAPING_SCHEMA_ERROR: selfhosted fixture')
            ),
            providerRunStore: runs,
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).rejects.toMatchObject({
            message: 'PREFLIGHT_WORKER_RETRY',
            classification: {
                category: 'persistence',
                retryable: true,
                workerAttemptCount: null,
            },
        });
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc,
            expect.objectContaining({ p_claim_token: CLAIM_TOKEN })
        );
        expect(rpc).not.toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc,
            expect.anything()
        );
    });

    it('reserves the one paid fallback when the dev self-hosted read is the first eligible failure', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const callOrder: string[] = [];
        const { client } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'test_entitlement',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                callOrder.push('complete');
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore();
        const fallback = vi.fn(async (
            _username: string,
            context?: ProviderCallContext
        ) => {
            const identity = {
                logicalProvider: 'apify' as const,
                actorId: 'apify/instagram-profile-scraper',
                credentialSlot: 'quinary' as const,
                maxChargeUsd: 0.0026 as const,
            };
            await context?.onBeforeRunStart?.(identity);
            await context?.onRunStarted?.('FreshAdmissionRun456');
            await context?.onCostRunStarted?.({
                ...identity,
                runId: 'FreshAdmissionRun456',
            });
            await context?.onCostRunFinished?.({
                ...identity,
                runId: 'FreshAdmissionRun456',
                status: 'succeeded',
                usageTotalUsd: null,
            });
            return profile({ postsCount: 0, latestPosts: [] });
        });
        vi.mocked(runs.markReusableProfileSchemaV1).mockImplementationOnce(async () => {
            callOrder.push('attest');
            return 'marked';
        });

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile: vi.fn().mockRejectedValue(
                new Error('SCRAPING_SCHEMA_ERROR: selfhosted fixture')
            ),
            getFallbackProfile: fallback,
            providerRunStore: runs,
            env: SELFHOSTED_DEV_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('ready');

        expect(runs.reserve).toHaveBeenCalledOnce();
        expect(runs.checkpointStarted).toHaveBeenCalledOnce();
        expect(runs.checkpointTerminal).toHaveBeenCalledOnce();
        expect(runs.markReusableProfileSchemaV1).toHaveBeenCalledWith(expect.objectContaining({
            runId: 'FreshAdmissionRun456',
        }));
        expect(callOrder).toEqual(['attest', 'complete']);
        expect(JSON.stringify(vi.mocked(runs.reserve).mock.calls)).not.toContain(
            'target.account'
        );
        info.mockRestore();
    });

    it('admits a paid order using counts from the same succeeded run without attesting a missing post snapshot', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc) {
                return {
                    data: [{ admission_status: 'ready', admission_error_code: null }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore(storedProviderRun('succeeded'));
        const fallback = vi.fn().mockResolvedValue(profile({ latestPosts: undefined }));

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getFallbackProfile: fallback,
            providerRunStore: runs,
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('ready');

        expect(fallback).toHaveBeenCalledExactlyOnceWith(
            'target.account',
            expect.objectContaining({ resumeRunId: 'FreshAdmissionRun123' }),
            { allowIncompletePostsForAdmission: true },
        );
        expect(runs.reserve).not.toHaveBeenCalled();
        expect(runs.checkpointStarted).not.toHaveBeenCalled();
        expect(runs.markReusableProfileSchemaV1).not.toHaveBeenCalled();
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc,
            expect.objectContaining({
                p_target_followers_count: 620,
                p_target_following_count: 710,
                p_target_is_private: false,
            }),
        );
    });

    it('never attests or completes when the paid full-profile dataset fails schema parsing', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc) {
                return {
                    data: [{
                        admission_status: 'pending',
                        failure_count: 1,
                        admission_error_code: null,
                    }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore(storedProviderRun('succeeded'));
        const fallback = vi.fn().mockRejectedValue(
            new Error('SCRAPING_SCHEMA_ERROR: malformed latestPosts')
        );

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile: vi.fn().mockRejectedValue(
                new Error('SCRAPING_SCHEMA_ERROR: selfhosted fixture')
            ),
            getFallbackProfile: fallback,
            providerRunStore: runs,
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).rejects.toMatchObject({
            message: 'PREFLIGHT_WORKER_RETRY',
            classification: { category: 'schema', workerAttemptCount: 1 },
        });

        expect(fallback).toHaveBeenCalledOnce();
        expect(runs.markReusableProfileSchemaV1).not.toHaveBeenCalled();
        expect(rpc).not.toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.completeRpc,
            expect.anything()
        );
    });

    it('keeps an explicit dev self-hosted not-found result free and terminal', async () => {
        const { client } = clientWith(async (name, params) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'test_entitlement',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.blockRpc) {
                return {
                    data: [{
                        admission_status: 'blocked',
                        admission_error_code: params.p_error_code,
                    }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const runs = providerRunStore();
        const fallback = vi.fn();

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile: vi.fn().mockResolvedValue(null),
            getFallbackProfile: fallback,
            providerRunStore: runs,
            env: SELFHOSTED_DEV_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('blocked');

        expect(fallback).not.toHaveBeenCalled();
        expect(runs.load).toHaveBeenCalledOnce();
        expect(runs.reserve).not.toHaveBeenCalled();
    });

    it.each([
        ['transport', new Error('transient transport failure')],
        ['identity', profile({ username: 'different.account' })],
    ])('records a bounded %s failure and leaves Cloud Tasks retryable', async (_label, failure) => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc) {
                return {
                    data: [{
                        admission_status: 'pending',
                        failure_count: 1,
                        admission_error_code: null,
                    }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const getFallbackProfile = failure instanceof Error
            ? vi.fn().mockRejectedValue(failure)
            : vi.fn().mockResolvedValue(failure);

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getFallbackProfile,
            providerRunStore: providerRunStore(),
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).rejects.toMatchObject({
            message: 'PREFLIGHT_WORKER_RETRY',
            classification: {
                category: 'unknown',
                workerAttemptCount: 1,
            },
        });
        expect(rpc).toHaveBeenLastCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc,
            expect.objectContaining({ p_claim_token: CLAIM_TOKEN })
        );
        expect(rpc).not.toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc,
            expect.anything()
        );
    });

    it('settles the third paid profile failure as a user-visible blocked admission', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc) {
                return {
                    data: [{
                        admission_status: 'blocked',
                        failure_count: 3,
                        admission_error_code: 'ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE',
                    }],
                    error: null,
                };
            }
            throw new Error(`unexpected RPC ${name}`);
        });

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getFallbackProfile: vi.fn().mockRejectedValue(new Error('provider unavailable')),
            providerRunStore: providerRunStore(),
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('blocked');
        expect(rpc).toHaveBeenLastCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc,
            expect.objectContaining({ p_claim_token: CLAIM_TOKEN })
        );
    });

    it('durably blocks the third persistent beta hold-reuse failure before profile I/O', async () => {
        let failureCount = 0;
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        analysis_entry_channel: 'betatest',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc) {
                failureCount++;
                return {
                    data: [{
                        admission_status: failureCount === 3 ? 'blocked' : 'pending',
                        failure_count: failureCount,
                        admission_error_code: failureCount === 3
                            ? 'ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE'
                            : null,
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc) {
                return { data: true, error: null };
            }
            throw new Error(`unexpected RPC ${name}`);
        });
        const getProfile = vi.fn();
        const getFallbackProfile = vi.fn();
        const betaCreditCoordinator = {
            prepare: vi.fn(),
            reuse: vi.fn().mockRejectedValue(
                new Error('ANALYSIS_BETA_POOL_CAPACITY_UNAVAILABLE')
            ),
        };

        for (const expectedAttempt of [1, 2]) {
            await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
                getProfile,
                getFallbackProfile,
                betaCreditCoordinator,
                providerRunStore: providerRunStore(),
                env: FRESH_ENV,
                createClaimToken: () => CLAIM_TOKEN,
            })).rejects.toMatchObject({
                message: 'PREFLIGHT_WORKER_RETRY',
                classification: { workerAttemptCount: expectedAttempt },
            });
        }
        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getProfile,
            getFallbackProfile,
            betaCreditCoordinator,
            providerRunStore: providerRunStore(),
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).resolves.toBe('blocked');

        expect(failureCount).toBe(3);
        expect(betaCreditCoordinator.reuse).toHaveBeenCalledTimes(3);
        expect(getProfile).not.toHaveBeenCalled();
        expect(getFallbackProfile).not.toHaveBeenCalled();
        expect(rpc).not.toHaveBeenCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc,
            expect.anything()
        );
    });

    it('releases the exact claim when terminal block persistence fails', async () => {
        const { client, rpc } = clientWith(async (name) => {
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                return {
                    data: [{
                        claimed: true,
                        admission_status: 'processing',
                        target_instagram_id: 'target.account',
                        access_mode: 'production',
                    }],
                    error: null,
                };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.blockRpc) {
                return { data: null, error: { code: 'XX000', message: 'private detail' } };
            }
            if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc) {
                return { data: true, error: null };
            }
            throw new Error(`unexpected RPC ${name}`);
        });

        await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
            getFallbackProfile: vi.fn().mockResolvedValue(null),
            providerRunStore: providerRunStore(),
            env: FRESH_ENV,
            createClaimToken: () => CLAIM_TOKEN,
        })).rejects.toThrow('block failed');
        expect(rpc).toHaveBeenLastCalledWith(
            ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.releaseRpc,
            expect.objectContaining({ p_claim_token: CLAIM_TOKEN })
        );
    });

    it('applies the preflight runtime budget before the dev self-hosted count summary', async () => {
        const previousRetries = process.env.SELFHOSTED_PROFILE_RETRIES;
        const previousTimeout = process.env.SELFHOSTED_PROFILE_TIMEOUT_MS;
        process.env.SELFHOSTED_PROFILE_RETRIES = '3';
        process.env.SELFHOSTED_PROFILE_TIMEOUT_MS = '60000';
        try {
            const { client } = clientWith(async (name) => {
                if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.claimRpc) {
                    return {
                        data: [{
                            claimed: true,
                            admission_status: 'processing',
                            target_instagram_id: 'target.account',
                            access_mode: 'test_entitlement',
                        }],
                        error: null,
                    };
                }
                if (name === ANALYSIS_V2_FRESH_ADMISSION_DATABASE_NAMES.failureRpc) {
                    return {
                        data: [{
                            admission_status: 'pending',
                            failure_count: 1,
                            admission_error_code: null,
                        }],
                        error: null,
                    };
                }
                throw new Error(`unexpected RPC ${name}`);
            });
            const getProfile = vi.fn();

            await expect(processAnalysisV2FreshAdmission(client, workerInput(), {
                getProfile,
                providerRunStore: providerRunStore(),
                env: {
                    ...SELFHOSTED_DEV_ENV,
                    SELFHOSTED_PROFILE_RETRIES: '3',
                    SELFHOSTED_PROFILE_TIMEOUT_MS: '60000',
                },
                createClaimToken: () => CLAIM_TOKEN,
            })).rejects.toBeInstanceOf(PreflightWorkerRetryError);
            expect(getProfile).not.toHaveBeenCalled();
        } finally {
            if (previousRetries === undefined) delete process.env.SELFHOSTED_PROFILE_RETRIES;
            else process.env.SELFHOSTED_PROFILE_RETRIES = previousRetries;
            if (previousTimeout === undefined) delete process.env.SELFHOSTED_PROFILE_TIMEOUT_MS;
            else process.env.SELFHOSTED_PROFILE_TIMEOUT_MS = previousTimeout;
        }
    });

    it('keeps an active duplicate lease retryable instead of acknowledging it', async () => {
        const onClaimed = vi.fn();
        const { client } = clientWith(async () => ({
            data: [{
                claimed: false,
                admission_status: 'processing',
                target_instagram_id: null,
                access_mode: 'production',
            }],
            error: null,
        }));
        await expect(processAnalysisV2FreshAdmission(
            client,
            workerInput(),
            { createClaimToken: () => CLAIM_TOKEN, onClaimed }
        )).rejects.toBeInstanceOf(
            AnalysisV2FreshAdmissionLeaseBusyError
        );
        expect(onClaimed).not.toHaveBeenCalled();
    });
});
