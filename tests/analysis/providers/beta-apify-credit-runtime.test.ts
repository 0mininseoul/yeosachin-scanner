import { describe, expect, it, vi } from 'vitest';
import {
    BETA_APIFY_RUNTIME_CONFIG_ERROR,
    BETA_APIFY_POOL_CAPACITY_ERROR,
    BETA_APIFY_POOL_PERSISTENCE_ERROR,
    BETA_APIFY_TARGET_PROFILE_BUDGET_USD,
    BETA_APIFY_OPERATION_FAMILIES,
    createBetaApifyCreditPoolStore,
    getBetaApifyOperationBudgetCatalog,
    getRequiredBetaApifyOperationBudgetCatalog,
    getBetaApifyCreditPoolRuntimeConfig,
    planBetaApifyCreditAllocation,
    type BetaApifyPoolStoreClient,
} from '../../../lib/services/analysis/beta-apify-credit-runtime';
import { BETA_APIFY_FREE_CREDENTIAL_SLOTS } from '../../../lib/services/analysis/beta-apify-credit-pool';
import {
    interactionMaximumCharge,
    profileMaximumCharge,
    relationshipMaximumCharge,
} from '../../../lib/services/analysis/v2-collection-executors';
import { profileRepairMaximumCharge } from '../../../lib/services/analysis/v2-profile-repair';
import {
    MAX_REVERSE_CANDIDATES,
    reverseLikeMaximumCharge,
} from '../../../lib/services/analysis/v2-ai-scoring-runtime-deps';
import { ANALYSIS_V2_PROFILE_BATCH_LIMIT } from '../../../lib/services/analysis/v2-dag-planner';
import { getAnalysisPlan, PLAN_IDS } from '@/lib/domain/analysis/plan-catalog';

/** Free beta pools never serve Pro, which is a paid-only plan. */
const BETA_PLAN_IDS = PLAN_IDS.filter((planId): planId is Exclude<typeof planId, 'pro'> => planId !== 'pro');

const UUID = '974247fa-8d0e-4ab7-b6d2-ddf256ad6bdd';
const REQUEST_ID = '123e4567-e89b-42d3-a456-426614174001';
const timestamps = {
    billingCycleStartAt: '2026-08-01T00:00:00.000Z',
    billingCycleEndAt: '2026-09-01T00:00:00.000Z',
    observedAt: '2026-08-02T00:00:00.000Z',
} as const;

function slots(headroomUsd = 1) {
    return BETA_APIFY_FREE_CREDENTIAL_SLOTS.map(credentialSlot => ({
        credentialSlot,
        monthlyLimitUsd: 10,
        monthlyUsageUsd: 2,
        healthState: 'healthy' as const,
        effectiveHeadroomUsd: headroomUsd,
        ...timestamps,
    }));
}

function unhealthySlot(credentialSlot: (typeof BETA_APIFY_FREE_CREDENTIAL_SLOTS)[number]) {
    return {
        credentialSlot,
        monthlyLimitUsd: null,
        monthlyUsageUsd: null,
        billingCycleStartAt: null,
        billingCycleEndAt: null,
        observedAt: null,
        healthState: 'unhealthy' as const,
        effectiveHeadroomUsd: null,
    };
}

function rpcClient(result: unknown, error: { message?: string } | null = null) {
    return { rpc: vi.fn().mockResolvedValue({ data: result, error }) } satisfies BetaApifyPoolStoreClient;
}

describe('beta Apify runtime foundation', () => {
    it('is disabled by default and rejects invalid bounded settings without exposing env values', () => {
        expect(getBetaApifyCreditPoolRuntimeConfig({})).toEqual({
            enabled: false,
            maxSnapshotAgeSeconds: 300,
            refreshIntervalSeconds: 60,
        });
        expect(() => getBetaApifyCreditPoolRuntimeConfig({
            BETATEST_FREE_POOL_ENABLED: 'sometimes',
        })).toThrow(BETA_APIFY_RUNTIME_CONFIG_ERROR);
        expect(() => getBetaApifyCreditPoolRuntimeConfig({
            BETATEST_FREE_POOL_MAX_SNAPSHOT_AGE_SECONDS: '901',
        })).toThrow(BETA_APIFY_RUNTIME_CONFIG_ERROR);
    });

    it('serializes only exact-nine sanitized snapshots and validates the final RPC response', async () => {
        const client = rpcClient(slots());
        const store = createBetaApifyCreditPoolStore(client);
        await expect(store.upsertSnapshots(slots())).resolves.toEqual(slots());
        expect(client.rpc).toHaveBeenCalledWith(
            'upsert_analysis_beta_apify_credit_snapshots',
            { p_snapshots: slots().map(snapshot => ({
                credentialSlot: snapshot.credentialSlot,
                monthlyLimitUsd: snapshot.monthlyLimitUsd,
                monthlyUsageUsd: snapshot.monthlyUsageUsd,
                billingCycleStartAt: snapshot.billingCycleStartAt,
                billingCycleEndAt: snapshot.billingCycleEndAt,
                observedAt: snapshot.observedAt,
                healthState: snapshot.healthState,
            })) }
        );

        const invalid = rpcClient([{ ...slots()[0], credentialSlot: 'secondary' }]);
        await expect(createBetaApifyCreditPoolStore(invalid).loadSnapshots(300))
            .rejects.toThrow(BETA_APIFY_POOL_PERSISTENCE_ERROR);
    });

    it('maps known persistence capacity/staleness errors to a stable sanitized domain error', async () => {
        const client = rpcClient(null, {
            message: 'ANALYSIS_BETA_POOL_SNAPSHOT_STALE provider-account-id secret-token',
        });
        await expect(createBetaApifyCreditPoolStore(client).loadSnapshots(300))
            .rejects.toThrow(BETA_APIFY_POOL_CAPACITY_ERROR);
    });

    it('loads only the frozen target reservation identity without a user id', async () => {
        const client = rpcClient({
            allocationId: UUID,
            preflightId: UUID,
            credentialSlot: 'septenary',
            targetProfileBudgetUsd: BETA_APIFY_TARGET_PROFILE_BUDGET_USD,
        });
        const store = createBetaApifyCreditPoolStore(client);
        await expect(store.loadPreflightHold(UUID)).resolves.toEqual({
            allocationId: UUID,
            preflightId: UUID,
            credentialSlot: 'septenary',
            targetProfileBudgetUsd: BETA_APIFY_TARGET_PROFILE_BUDGET_USD,
        });
        expect(client.rpc).toHaveBeenCalledWith(
            'load_analysis_beta_apify_preflight_hold',
            { p_preflight_id: UUID }
        );
        expect(JSON.stringify(client.rpc.mock.calls[0]?.[1])).not.toMatch(/user_id|token|account/i);
    });

    it('sends the persisted prepare generation/token/claim to the atomic hold boundary', async () => {
        const client = rpcClient({
            allocationId: UUID,
            preflightId: UUID,
            requestId: null,
            lifecycleState: 'preflight_held',
            policyVersion: 'betatest-free-pool-v1',
            selectedPlanId: null,
            operationSlotMap: null,
            operationBudgetMap: null,
            expiresAt: '2026-08-02T01:00:00.000Z',
        });
        const store = createBetaApifyCreditPoolStore(client);
        await store.holdPreflight({
            preflightId: UUID,
            userId: UUID,
            prepareGeneration: 2,
            prepareToken: UUID,
            claimToken: REQUEST_ID,
            credentialSlot: 'primary',
            maxSnapshotAgeSeconds: 300,
        });
        expect(client.rpc).toHaveBeenCalledWith(
            'prepare_analysis_beta_apify_preflight_credit',
            expect.objectContaining({
                p_prepare_generation: 2,
                p_prepare_token: UUID,
                p_claim_token: REQUEST_ID,
                p_credential_slot: 'primary',
            })
        );
    });

    it('sanitizes a rejected RPC promise without leaking provider or account details', async () => {
        const rawSecret = 'fake-apify-token-at-https://api.apify.com/v2/users/account-123';
        const client: BetaApifyPoolStoreClient = {
            rpc: vi.fn().mockRejectedValue(new Error(rawSecret)),
        };
        const error = await createBetaApifyCreditPoolStore(client)
            .loadSnapshots(300)
            .catch((caught: unknown) => caught);

        expect(error).toEqual(new Error(BETA_APIFY_POOL_PERSISTENCE_ERROR));
        expect(JSON.stringify(error)).not.toContain(rawSecret);
        expect(String(error)).not.toMatch(/api\.apify\.com|account-123|fake-apify-token/);
    });

    it('plans an immutable deterministic complete map, preserving target-profile hold', () => {
        const input = slots(10);
        const planned = planBetaApifyCreditAllocation({
            effectiveHeadrooms: input,
            targetProfileSlot: 'primary',
            selectedPlanId: 'basic',
        });
        expect(planned.operationSlotMap['target-profile']).toBe('primary');
        expect(Object.keys(planned.operationSlotMap).sort()).toEqual([...BETA_APIFY_OPERATION_FAMILIES].sort());
        expect(Object.values(planned.operationSlotMap)).not.toContain('secondary');
        expect(planned.perSlotReservedUsd.primary).toBeGreaterThanOrEqual(
            BETA_APIFY_TARGET_PROFILE_BUDGET_USD
        );
        expect(Object.isFrozen(planned.operationSlotMap)).toBe(true);
        expect(input).toEqual(slots(10));
    });

    it('fails closed on missing slots or exhausted capacity', () => {
        expect(() => planBetaApifyCreditAllocation({
            effectiveHeadrooms: slots().slice(1),
            targetProfileSlot: 'primary',
            selectedPlanId: 'basic',
        })).toThrow(BETA_APIFY_POOL_CAPACITY_ERROR);
        expect(() => planBetaApifyCreditAllocation({
            effectiveHeadrooms: slots(0),
            targetProfileSlot: 'primary',
            selectedPlanId: 'plus',
        })).toThrow(BETA_APIFY_POOL_CAPACITY_ERROR);
    });

    it('treats unhealthy, missing, stale, manually excluded, and null-headroom rows as zero candidates', () => {
        const unavailable = new Set(['quinary', 'senary', 'septenary', 'octonary', 'nonary']);
        const input = slots(10).map(row => {
            if (row.credentialSlot === 'quinary' || row.credentialSlot === 'nonary') {
                return unhealthySlot(row.credentialSlot);
            }
            if (row.credentialSlot === 'senary') {
                return { ...row, freshnessState: 'missing' as const };
            }
            if (row.credentialSlot === 'septenary') {
                return { ...row, freshnessState: 'stale' as const };
            }
            if (row.credentialSlot === 'octonary') {
                return { ...row, manuallyExcluded: true, effectiveHeadroomUsd: null };
            }
            return row;
        });
        const planned = planBetaApifyCreditAllocation({
            effectiveHeadrooms: input,
            targetProfileSlot: 'primary',
            selectedPlanId: 'basic',
        });

        expect(Object.values(planned.operationSlotMap).every(slot => !unavailable.has(slot)))
            .toBe(true);
    });

    it('plans with eight healthy peers when one exact-nine row is unhealthy', () => {
        const input = slots(10).map(row => (
            row.credentialSlot === 'quinary' ? unhealthySlot(row.credentialSlot) : row
        ));
        const planned = planBetaApifyCreditAllocation({
            effectiveHeadrooms: input,
            targetProfileSlot: 'primary',
            selectedPlanId: 'basic',
        });

        expect(Object.values(planned.operationSlotMap)).not.toContain('quinary');
    });

    it('returns capacity unavailable when every exact-nine row is unhealthy', () => {
        expect(() => planBetaApifyCreditAllocation({
            effectiveHeadrooms: BETA_APIFY_FREE_CREDENTIAL_SLOTS.map(unhealthySlot),
            targetProfileSlot: 'primary',
            selectedPlanId: 'basic',
        })).toThrow(BETA_APIFY_POOL_CAPACITY_ERROR);
    });

    it('never allocates an unhealthy target slot even when healthy peers have capacity', () => {
        expect(() => planBetaApifyCreditAllocation({
            effectiveHeadrooms: slots(10).map(row => (
                row.credentialSlot === 'quinary' ? unhealthySlot(row.credentialSlot) : row
            )),
            targetProfileSlot: 'quinary',
            selectedPlanId: 'basic',
        })).toThrow(BETA_APIFY_POOL_CAPACITY_ERROR);
    });

    it('sends immutable identity and exact map/budget activation parameters only', async () => {
        const client = rpcClient({
            allocationId: UUID,
            preflightId: UUID,
            requestId: REQUEST_ID,
            lifecycleState: 'active',
            policyVersion: 'betatest-free-pool-v1',
            selectedPlanId: 'basic',
            operationSlotMap: Object.fromEntries(BETA_APIFY_OPERATION_FAMILIES.map(key => [key, 'primary'])),
            operationBudgetMap: Object.fromEntries(BETA_APIFY_OPERATION_FAMILIES.map(key => [key, 0.0052])),
            expiresAt: '2026-08-02T01:00:00.000Z',
        });
        const store = createBetaApifyCreditPoolStore(client);
        const plan = planBetaApifyCreditAllocation({
            effectiveHeadrooms: slots(10), targetProfileSlot: 'primary', selectedPlanId: 'basic',
        });
        await store.activateRequest({
            preflightId: UUID, requestId: REQUEST_ID, userId: UUID, selectedPlanId: 'basic',
            ...plan, maxSnapshotAgeSeconds: 300,
        });
        expect(client.rpc.mock.calls[0]?.[0]).toBe('activate_analysis_beta_apify_request_credit');
        expect(JSON.stringify(client.rpc.mock.calls[0]?.[1])).not.toMatch(/token|account|userId/i);
    });

    it('rejects malformed settlement and recovery RPC results', async () => {
        const store = createBetaApifyCreditPoolStore(rpcClient({ rawProviderPayload: 'secret' }));
        await expect(store.settle(UUID, 'request_terminal'))
            .rejects.toThrow(BETA_APIFY_POOL_PERSISTENCE_ERROR);
        await expect(store.recover()).rejects.toThrow(BETA_APIFY_POOL_PERSISTENCE_ERROR);
    });

    it('refuses the free beta pool budgets for the paid-only Pro plan', () => {
        expect(() => getRequiredBetaApifyOperationBudgetCatalog('pro', {}))
            .toThrow('ANALYSIS_BETA_POOL_CAPACITY_UNAVAILABLE');
        expect(() => getBetaApifyOperationBudgetCatalog('pro'))
            .toThrow('ANALYSIS_BETA_POOL_CAPACITY_UNAVAILABLE');
    });

    it.each(BETA_PLAN_IDS)('reserves at least every bounded executor start for %s', planId => {
        const plan = getAnalysisPlan(planId);
        const catalog = getBetaApifyOperationBudgetCatalog(planId);
        const batches = Math.ceil(plan.detailedMutualLimit / 30);
        expect(catalog['target-profile']).toBe(BETA_APIFY_TARGET_PROFILE_BUDGET_USD);
        expect(catalog['relationship-followers']).toBeGreaterThanOrEqual(
            relationshipMaximumCharge(plan.relationshipCapacity.followers, {}) * 2
        );
        expect(catalog['relationship-following']).toBeGreaterThanOrEqual(
            relationshipMaximumCharge(plan.relationshipCapacity.following, {}) * 2
        );
        expect(catalog['profile-fallback']).toBeGreaterThanOrEqual(
            profileMaximumCharge(30, {}) * batches
        );
        expect(catalog['profile-repair']).toBeGreaterThanOrEqual(
            profileRepairMaximumCharge(30) * batches
        );
        expect(catalog['target-likers']).toBeGreaterThanOrEqual(
            interactionMaximumCharge('likers', 4, 150, {})
        );
        expect(catalog['target-comments']).toBeGreaterThanOrEqual(
            interactionMaximumCharge('comments', 6, 15, {})
        );
        expect(catalog['candidate-likers']).toBeGreaterThanOrEqual(
            reverseLikeMaximumCharge(MAX_REVERSE_CANDIDATES, {})
        );
        for (const value of Object.values(catalog)) {
            expect(value).toBeGreaterThan(0);
            expect(Number(value.toFixed(12))).toBe(value);
        }
    });

    it.each(BETA_PLAN_IDS)(
        'freezes every candidate profile batch plus one independent target fallback for %s',
        planId => {
            const plan = getAnalysisPlan(planId);
            const maximumCandidateBatches = Math.ceil(
                plan.detailedMutualLimit / ANALYSIS_V2_PROFILE_BATCH_LIMIT
            );
            const cumulativeMaximum = Number((
                profileMaximumCharge(ANALYSIS_V2_PROFILE_BATCH_LIMIT, {})
                    * maximumCandidateBatches
                + profileMaximumCharge(1, {})
            ).toFixed(12));

            expect(cumulativeMaximum).toBeLessThanOrEqual(
                getBetaApifyOperationBudgetCatalog(planId, {})['profile-fallback']
            );
        }
    );

    it('rounds a fractional profile-family topology upward at twelve decimals', () => {
        const env = {
            APIFY_PROFILE_ESTIMATED_COST_PER_RESULT_USD: '0.0026000000004',
        };
        const plan = getAnalysisPlan('basic');
        const maximumCandidateBatches = Math.ceil(
            plan.detailedMutualLimit / ANALYSIS_V2_PROFILE_BATCH_LIMIT
        );
        const rawMaximum = profileMaximumCharge(
            ANALYSIS_V2_PROFILE_BATCH_LIMIT,
            env
        ) * maximumCandidateBatches + profileMaximumCharge(1, env);
        const expectedConservativeBudget = Math.ceil(
            rawMaximum * 1_000_000_000_000
        ) / 1_000_000_000_000;
        const requiredBudget = getRequiredBetaApifyOperationBudgetCatalog(
            'basic',
            env
        )['profile-fallback'];

        expect(requiredBudget).toBe(expectedConservativeBudget);
        expect(requiredBudget).toBeGreaterThanOrEqual(rawMaximum);
    });

    it.each(BETA_PLAN_IDS)('keeps the %s frozen beta policy catalog immutable across general cost env overrides', planId => {
        const baseline = getBetaApifyOperationBudgetCatalog(planId, {});
        const cheaper = getBetaApifyOperationBudgetCatalog(planId, {
            APIFY_PROFILE_ESTIMATED_COST_PER_RESULT_USD: '0.000001',
            APIFY_RELATIONSHIP_ESTIMATED_COST_PER_RESULT_USD: '0.000001',
        });
        const expensive = getBetaApifyOperationBudgetCatalog(planId, {
            APIFY_PROFILE_ESTIMATED_COST_PER_RESULT_USD: '0.005',
            APIFY_RELATIONSHIP_ESTIMATED_COST_PER_RESULT_USD: '0.002',
        });
        expect(cheaper).toEqual(baseline);
        expect(expensive).toEqual(baseline);
        expect(Object.isFrozen(baseline)).toBe(true);

        const expensiveRequired = getRequiredBetaApifyOperationBudgetCatalog(planId, {
            APIFY_PROFILE_ESTIMATED_COST_PER_RESULT_USD: '0.005',
            APIFY_RELATIONSHIP_ESTIMATED_COST_PER_RESULT_USD: '0.002',
            APIFY_RELATIONSHIP_MAX_ESTIMATED_COST_USD_PER_OPERATION: '10',
        });
        expect(expensiveRequired['profile-fallback']).toBeGreaterThan(
            baseline['profile-fallback']
        );
    });
});
