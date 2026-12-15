import { describe, expect, it, vi } from 'vitest';
import {
    PAID_RELATIONSHIP_COVERAGE_POLICY,
    RELATIONSHIP_COVERAGE_POLICY,
} from '@/lib/analysis/relationship-coverage-policy';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));

import {
    ANALYSIS_V2_COLLECTION_CONTEXT_DATABASE_NAMES,
    AnalysisV2CollectionContextFenceError,
    createAnalysisV2CollectionRequestContextStore,
    type AnalysisV2CollectionJobClaim,
    type AnalysisV2CollectionRequestContextSupabaseClient,
} from '../../../lib/services/analysis/v2-request-context';
import { getBetaApifyOperationBudgetCatalog } from '../../../lib/services/analysis/beta-apify-credit-runtime';

// gitleaks:allow -- deterministic UUID fixtures
const requestId = '7df77338-2672-4ef2-93fe-13a0683ec9b4';
// gitleaks:allow -- deterministic UUID fixtures
const claimToken = '51b42f42-204d-4dfb-86f8-9658d21c78f1';
const jobInputHash = 'a'.repeat(64);

function client(data: unknown, error: null | { code?: string; message?: string } = null) {
    const rpc = vi.fn(async () => ({ data, error }));
    return { rpc, value: { rpc } as AnalysisV2CollectionRequestContextSupabaseClient };
}

describe('analysis V2 collection request context', () => {
    it('loads the exact immutable plan and preflight count snapshot under the live claim', async () => {
        const fake = client({
            requestId,
            targetUsername: 'target',
            excludedUsername: 'girlfriend',
            accessMode: 'production',
            providerExecutionPolicy: null,
            planId: 'standard',
            followersDeclaredCount: 799,
            followingDeclaredCount: 800,
            detailedMutualLimit: 600,
        });
        const store = createAnalysisV2CollectionRequestContextStore(fake.value);

        await expect(store.load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).resolves.toMatchObject({ planId: 'standard', detailedMutualLimit: 600 });
        expect(fake.rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_COLLECTION_CONTEXT_DATABASE_NAMES.loadRpc,
            {
                p_request_id: requestId,
                p_job_key: 'track:relationships:collect',
                p_claim_token: claimToken,
                p_job_input_hash: jobInputHash,
            }
        );
    });

    it('fails closed on stale claims and plan/count drift', async () => {
        const stale = client(null, {
            code: 'P0001',
            message: 'ANALYSIS_V2_COLLECTION_CONTEXT_FENCE_MISMATCH',
        });
        await expect(createAnalysisV2CollectionRequestContextStore(stale.value).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).rejects.toBeInstanceOf(AnalysisV2CollectionContextFenceError);

        const drift = client({
            requestId,
            targetUsername: 'target',
            excludedUsername: null,
            accessMode: 'production',
            providerExecutionPolicy: null,
            planId: 'basic',
            followersDeclaredCount: 401,
            followingDeclaredCount: 1,
            detailedMutualLimit: 300,
        });
        await expect(createAnalysisV2CollectionRequestContextStore(drift.value).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
    });

    it('accepts the paid relationship policy on production relationship recovery jobs', async () => {
        const data = {
            requestId, targetUsername: 'target', excludedUsername: null, accessMode: 'production',
            providerExecutionPolicy: null, planId: 'standard', followersDeclaredCount: 100,
            followingDeclaredCount: 0, detailedMutualLimit: 600, relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
        };
        const claim = { requestId, claimToken, jobInputHash, jobKey: 'track:relationships:collect' };
        const store = createAnalysisV2CollectionRequestContextStore(client(data).value);
        await expect(store.load(claim)).resolves.toMatchObject({ relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY });
        await expect(store.load({ ...claim, jobKey: 'track:target-evidence:collect' })).rejects.toThrow('SNAPSHOT_DRIFT');
        const recoveryStore = createAnalysisV2CollectionRequestContextStore(
            client({ ...data, paidVertexIncidentRecovery: true }).value
        );
        await expect(recoveryStore.load(claim)).resolves.toMatchObject({
            paidVertexIncidentRecovery: true,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
        });
        const testContext = createAnalysisV2CollectionRequestContextStore(
            client({ ...data, accessMode: 'test_entitlement' }).value
        );
        await expect(testContext.load(claim)).rejects.toThrow('SNAPSHOT_DRIFT');
    });

    it('loads a Pro-sized request and validates the relationship coverage policy literal', async () => {
        const claim = { requestId, claimToken, jobInputHash, jobKey: 'track:relationships:collect' };
        const pro = {
            requestId, targetUsername: 'target', excludedUsername: null, accessMode: 'production',
            providerExecutionPolicy: null, planId: 'pro', followersDeclaredCount: 1_500,
            followingDeclaredCount: 1_500, detailedMutualLimit: 1_200,
            relationshipCoveragePolicy: PAID_RELATIONSHIP_COVERAGE_POLICY,
        };
        const store = createAnalysisV2CollectionRequestContextStore(client(pro).value);
        await expect(store.load(claim)).resolves.toMatchObject({
            planId: 'pro', followersDeclaredCount: 1_500, followingDeclaredCount: 1_500,
            detailedMutualLimit: 1_200, relationshipCoveragePolicy: PAID_RELATIONSHIP_COVERAGE_POLICY,
        });
        await expect(createAnalysisV2CollectionRequestContextStore(
            client({ ...pro, followersDeclaredCount: 1_501 }).value
        ).load(claim)).rejects.toThrow();
        await expect(createAnalysisV2CollectionRequestContextStore(
            client({ ...pro, detailedMutualLimit: 1_000 }).value
        ).load(claim)).rejects.toThrow();
        await expect(createAnalysisV2CollectionRequestContextStore(
            client({ ...pro, relationshipCoveragePolicy: 'allow_missing_unknown_v9' }).value
        ).load(claim)).rejects.toThrow();
    });

    it('allows a scoped original paid Basic follower repair only on the relationship job', async () => {
        const fake = client({
            requestId,
            targetUsername: 'target',
            excludedUsername: null,
            accessMode: 'production',
            providerExecutionPolicy: null,
            planId: 'basic',
            orderScopedCredentialSlot: 'secondary',
            paidBasicFollowerPair: true,
            followersDeclaredCount: 283,
            followingDeclaredCount: 321,
            detailedMutualLimit: 300,
        });
        const store = createAnalysisV2CollectionRequestContextStore(fake.value);
        const claim = { requestId, claimToken, jobInputHash };

        await expect(store.load({ ...claim, jobKey: 'track:relationships:collect' }))
            .resolves.toMatchObject({ paidBasicFollowerPair: true, followersDeclaredCount: 283 });
        await expect(store.load({ ...claim, jobKey: 'track:target-evidence:collect' }))
            .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
    });

    it.each([[380, 357], [292, 285]] as const)(
        'accepts a retained paid Basic pair only on its production relationship claim (%s/%s)', async (followers, following) => {
        const scope = {
            requestId, targetUsername: 'target', excludedUsername: null, accessMode: 'production',
            providerExecutionPolicy: null, planId: 'basic', orderScopedCredentialSlot: 'secondary',
            paidBasicCoregentDual: 'ready', followersDeclaredCount: followers, followingDeclaredCount: following,
            detailedMutualLimit: 300,
        };
        const claim = { requestId, claimToken, jobInputHash, jobKey: 'track:relationships:collect' } as const;
        const load = (data: unknown, input: AnalysisV2CollectionJobClaim = claim) =>
            createAnalysisV2CollectionRequestContextStore(client(data).value).load(input);
        await expect(load(scope)).resolves.toMatchObject({ paidBasicCoregentDual: 'ready' });
        await expect(load({ ...scope, followingDeclaredCount: following + 1 }))
            .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        await expect(load({ ...scope, orderScopedCredentialSlot: 'primary' }))
            .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        await expect(load(scope, { ...claim, jobKey: 'track:target-evidence:collect' }))
            .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        const retained0251 = { ...scope, paidBasic0251CoregentFollowers: true, paidBasic0251RetainedPair: true };
        if (followers === 380) {
            await expect(load(retained0251)).resolves.toMatchObject({ paidBasic0251RetainedPair: true });
        } else {
            await expect(load(retained0251)).rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        }
        await expect(load({ ...retained0251, paidBasic0251CoregentFollowers: undefined }))
            .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
    });

    it.each([[137, 159], [50, 50]] as const)(
        'accepts the scoped NoLogin relationship repair only for the exact ready Basic claim (%s/%s)', async (followers, following) => {
        const scope = {
            requestId, targetUsername: 'target', excludedUsername: null, accessMode: 'production',
            providerExecutionPolicy: null, planId: 'basic', orderScopedCredentialSlot: 'secondary',
            paidVertexIncidentRecovery: true, paidBasicCoregentDual: 'ready', paidBasicNologinRelationshipRepair: true,
            followersDeclaredCount: followers, followingDeclaredCount: following, detailedMutualLimit: 300,
        };
        const claim = { requestId, claimToken, jobInputHash, jobKey: 'track:relationships:collect' } as const;
        const load = (data: object, input: AnalysisV2CollectionJobClaim = claim) =>
            createAnalysisV2CollectionRequestContextStore(client(data).value).load(input);
        await expect(load(scope)).resolves.toMatchObject({ paidBasicNologinRelationshipRepair: true });
        for (const drift of [
            { paidBasicCoregentDual: 'blocked' }, { followingDeclaredCount: following + 1 },
            { orderScopedCredentialSlot: 'primary' }, { followersDeclaredCount: 380, followingDeclaredCount: 357 },
        ]) {
            await expect(load({ ...scope, ...drift })).rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        }
        await expect(load(scope, { ...claim, jobKey: 'track:target-evidence:collect' }))
            .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
    });

    it('accepts the 18:50 follower waiver only with the exact ready production scope', async () => {
        const scope = {
            requestId, targetUsername: 'target', excludedUsername: null, accessMode: 'production',
            providerExecutionPolicy: null, planId: 'basic', orderScopedCredentialSlot: 'secondary',
            paidBasicCoregentExhaustedFollowerPair: 'ready', paidBasic1850FollowerWaiver: true,
            followersDeclaredCount: 193, followingDeclaredCount: 343, detailedMutualLimit: 300,
        };
        const claim = { requestId, claimToken, jobInputHash, jobKey: 'track:relationships:collect' } as const;
        const load = (data: object, input: AnalysisV2CollectionJobClaim = claim) =>
            createAnalysisV2CollectionRequestContextStore(client(data).value).load(input);
        await expect(load(scope)).resolves.toMatchObject({ paidBasic1850FollowerWaiver: true });
        for (const drift of [
            { paidBasicCoregentExhaustedFollowerPair: undefined }, { paidBasicCoregentExhaustedFollowerPair: 'blocked' },
            { followingDeclaredCount: 342 }, { followersDeclaredCount: 192 }, { orderScopedCredentialSlot: 'primary' },
            { paidBasic0251RetainedPair: true },
        ]) {
            await expect(load({ ...scope, ...drift })).rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        }
        await expect(load(scope, { ...claim, jobKey: 'track:target-evidence:collect' }))
            .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
    });

    it('accepts the 18:43 following shortfall only with the exact recovery scope', async () => {
        const scope = {
            requestId, targetUsername: 'target', excludedUsername: null, accessMode: 'production',
            providerExecutionPolicy: null, planId: 'basic', orderScopedCredentialSlot: 'secondary',
            paidVertexIncidentRecovery: true, relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
            paidBasic1843FollowingShortfall: true,
            followersDeclaredCount: 204, followingDeclaredCount: 209, detailedMutualLimit: 300,
        };
        const claim = { requestId, claimToken, jobInputHash, jobKey: 'track:relationships:collect' } as const;
        const load = (data: object, input: AnalysisV2CollectionJobClaim = claim) =>
            createAnalysisV2CollectionRequestContextStore(client(data).value).load(input);
        await expect(load(scope)).resolves.toMatchObject({ paidBasic1843FollowingShortfall: true });
        for (const drift of [
            { followingDeclaredCount: 210 }, { followersDeclaredCount: 203 }, { planId: 'standard', detailedMutualLimit: 600 },
            { orderScopedCredentialSlot: 'primary' }, { paidVertexIncidentRecovery: undefined },
            { relationshipCoveragePolicy: undefined }, { paidBasic1850FollowerWaiver: true },
            { paidBasicRetainedRelationships: 'ready' },
        ]) {
            await expect(load({ ...scope, ...drift })).rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        }
        await expect(load(scope, { ...claim, jobKey: 'track:target-evidence:collect' }))
            .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
    });

    it.each([[363, 263, true], [358, 331, true], [358, 263, false], [193, 343, false]] as const)(
        'requires an exact Coregent follower recovery admission (%s / %s)', async (followers, following, allowed) => {
            const fake = client({
                requestId, targetUsername: 'target', excludedUsername: null, accessMode: 'production',
                providerExecutionPolicy: null, planId: 'basic', orderScopedCredentialSlot: 'secondary',
                paidVertexIncidentRecovery: true, paidBasicCoregentFollowers: true, detailedMutualLimit: 300,
                followersDeclaredCount: followers, followingDeclaredCount: following,
            });
            const context = createAnalysisV2CollectionRequestContextStore(fake.value).load({
                requestId, claimToken, jobInputHash, jobKey: 'track:relationships:collect',
            });
            if (allowed) await expect(context).resolves.toMatchObject({ paidBasicCoregentFollowers: true });
            else await expect(context).rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        }
    );

    it.each([[426, 431, true], [539, 499, true], [534, 527, true], [539, 431, false], [534, 499, false]] as const)(
        'checks the paid Standard reverse likes snapshot (%s / %s)', async (followers, following, allowed) => {
            const fake = client({
                requestId, targetUsername: 'target', excludedUsername: null, accessMode: 'production',
                providerExecutionPolicy: null, planId: 'standard', orderScopedCredentialSlot: 'secondary',
                paidVertexIncidentRecovery: true, paidStandardProfileReverseLikes: true, detailedMutualLimit: 600,
                followersDeclaredCount: followers, followingDeclaredCount: following,
            });
            const store = createAnalysisV2CollectionRequestContextStore(fake.value);
            const claim = { requestId, claimToken, jobInputHash };
            const context = store.load({ ...claim, jobKey: 'track:reverse-likes:collect' });
            if (allowed) await expect(context).resolves.toMatchObject({ paidStandardProfileReverseLikes: true });
            else await expect(context).rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
            await expect(store.load({ ...claim, jobKey: 'track:target-evidence:collect' }))
                .rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
        }
    );

    it('emits only a structural code when the context RPC payload is invalid', async () => {
        const invalid = client({ requestId });

        await expect(createAnalysisV2CollectionRequestContextStore(invalid.value).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).rejects.toMatchObject({
            message: 'ANALYSIS_V2_COLLECTION_CONTEXT_INVALID_RESULT',
        });
    });

    it('emits only a structural code when the context RPC fails', async () => {
        const rpcFailure = client(null, {
            code: '42501',
            message: 'database detail that must not reach the job ledger',
        });

        await expect(createAnalysisV2CollectionRequestContextStore(rpcFailure.value).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).rejects.toMatchObject({
            message: 'ANALYSIS_V2_COLLECTION_CONTEXT_RPC_PERSISTENCE_ERROR',
        });
    });

    it('fails closed when the context RPC rejects its validated input', async () => {
        const invalidInput = client(null, {
            code: 'P0001',
            message: 'ANALYSIS_V2_COLLECTION_CONTEXT_INVALID',
        });

        await expect(createAnalysisV2CollectionRequestContextStore(invalidInput.value).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).rejects.toMatchObject({
            message: 'ANALYSIS_V2_COLLECTION_CONTEXT_VALIDATION_ERROR',
        });
    });

    it('loads an immutable operation split only for a signed test access snapshot', async () => {
        const providerExecutionPolicy = {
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
        const authorized = client({
            requestId,
            targetUsername: 'target',
            excludedUsername: null,
            accessMode: 'test_entitlement',
            providerExecutionPolicy,
            planId: 'basic',
            followersDeclaredCount: 2,
            followingDeclaredCount: 2,
            detailedMutualLimit: 300,
        });
        await expect(createAnalysisV2CollectionRequestContextStore(authorized.value).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).resolves.toMatchObject({ accessMode: 'test_entitlement', providerExecutionPolicy });

        const invalidProduction = client({
            requestId,
            targetUsername: 'target',
            excludedUsername: null,
            accessMode: 'production',
            providerExecutionPolicy,
            planId: 'basic',
            followersDeclaredCount: 2,
            followingDeclaredCount: 2,
            detailedMutualLimit: 300,
        });
        await expect(createAnalysisV2CollectionRequestContextStore(invalidProduction.value).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).rejects.toThrow('ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT');
    });

    it('loads the exact beta eight-family policy only on a production snapshot', async () => {
        const operationBudgets = getBetaApifyOperationBudgetCatalog('basic', {});
        const providerExecutionPolicy = {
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
            operationBudgets,
        } as const;
        const beta = client({
            requestId,
            targetUsername: 'target',
            excludedUsername: null,
            accessMode: 'production',
            providerExecutionPolicy,
            planId: 'basic',
            followersDeclaredCount: 2,
            followingDeclaredCount: 2,
            detailedMutualLimit: 300,
        });
        await expect(createAnalysisV2CollectionRequestContextStore(beta.value, {}).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).resolves.toMatchObject({ accessMode: 'production', providerExecutionPolicy });

        const drifted = client({
            requestId,
            targetUsername: 'target',
            excludedUsername: null,
            accessMode: 'production',
            providerExecutionPolicy: {
                ...providerExecutionPolicy,
                operationBudgets: {
                    ...operationBudgets,
                    'candidate-likers': operationBudgets['candidate-likers'] - 0.000000000001,
                },
            },
            planId: 'basic',
            followersDeclaredCount: 2,
            followingDeclaredCount: 2,
            detailedMutualLimit: 300,
        });
        await expect(createAnalysisV2CollectionRequestContextStore(drifted.value, {}).load({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            jobInputHash,
        })).rejects.toThrow('ANALYSIS_BETA_POOL_BUDGET_DRIFT');
    });
});
