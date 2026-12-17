import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: vi.fn() } }));

import {
    FRESH_ADMISSION_PROVIDER_RUN_DATABASE_NAMES,
    PREFLIGHT_PROVIDER_RECONCILIATION_BATCH_LIMIT,
    PREFLIGHT_PROVIDER_RECONCILIATION_CALL_TIMEOUT_MS,
    PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES,
    bindPreflightProviderRunCheckpoint,
    createFreshAdmissionProviderRunStore,
    createPreflightProviderRunStore,
    preflightProviderIdentity,
    reconcileSettledPreflightProviderCosts,
    type StoredPreflightProviderRun,
} from '../../../lib/services/analysis/preflight-provider-run';
import type { ClaimedPreflight } from '../../../lib/services/analysis/preflight';
import {
    AnalysisProviderAdmissionCapacityPendingError,
    analysisProviderAdmissionId,
    createAnalysisProviderAdmissionStore,
} from '../../../lib/services/analysis/provider-admission-store';

const preflightId = '123e4567-e89b-42d3-a456-426614174000';
const claimToken = '323e4567-e89b-42d3-a456-426614174000'; // gitleaks:allow -- fixture
const inputHash = 'ba942c19b6d4896505db8b3a400802896e9ef5a7fb3155d564d852e934215c7e';
const runId = 'StoredRun12345678';

function row(
    status: StoredPreflightProviderRun['status'] = 'running',
    overrides: Record<string, unknown> = {}
) {
    const reservedAt = '2026-07-14T17:59:00.000Z';
    const runStartedAt = status === 'starting' ? null : '2026-07-14T17:59:30.000Z';
    const terminalizedAt = ['starting', 'running'].includes(status)
        ? null
        : '2026-07-14T18:05:00.000Z';
    return {
        preflightId,
        operationKey: 'target-profile-fallback',
        inputHash,
        logicalProvider: 'apify',
        actorId: 'apify/instagram-profile-scraper',
        credentialSlot: 'quinary',
        maxChargeUsd: 0.0026,
        status,
        runId: status === 'starting' ? null : runId,
        actualUsageUsd: null,
        reservedAt,
        runStartedAt,
        terminalizedAt,
        usageReconciledAt: overrides.actualUsageUsd === undefined
            || overrides.actualUsageUsd === null
            ? null
            : '2026-07-14T18:05:00.000Z',
        ...overrides,
    };
}

function admissionStoreWithRpc() {
    const rpc = vi.fn(async (
        _name: string,
        params: Record<string, unknown>,
    ) => {
        const admissionInput = {
            workloadRole: params.p_workload_role as 'preflight' | 'paid',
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
                workloadRole: admissionInput.workloadRole,
                logicalProvider: admissionInput.logicalProvider,
                credentialSlot: admissionInput.credentialSlot,
                budgetKey: admissionInput.budgetKey,
                requestId: admissionInput.requestId,
                jobKey: admissionInput.jobKey,
                operationKey: admissionInput.operationKey,
                leaseToken: '423e4567-e89b-42d3-a456-426614174000',
                fence: 1,
                expiresAt: '2026-09-04T12:00:00.000Z',
                activeCount: 1,
                maxActive: 16,
            },
            error: null,
        };
    });
    return {
        rpc,
        store: createAnalysisProviderAdmissionStore({
            rpc,
            randomUuid: () => '523e4567-e89b-42d3-a456-426614174000',
        }),
    };
}

describe('preflight provider-run adapter', () => {
    it('binds fresh admission to its generation-scoped RPC and operation', async () => {
        const rpc = vi.fn(async () => ({
            data: row('running', {
                operationKey: 'target-profile-fresh-admission:g4',
            }),
            error: null,
        }));
        const store = createFreshAdmissionProviderRunStore({ rpc }, 4);

        await expect(store.load({ preflightId, claimToken, inputHash })).resolves.toMatchObject({
            operationKey: 'target-profile-fresh-admission:g4',
            runId,
        });
        expect(rpc).toHaveBeenCalledWith(
            FRESH_ADMISSION_PROVIDER_RUN_DATABASE_NAMES.loadRpc,
            {
                p_preflight_id: preflightId,
                p_claim_token: claimToken,
                p_input_hash: inputHash,
                p_admission_generation: 4,
            }
        );

        const wrongOperation = createFreshAdmissionProviderRunStore({
            rpc: vi.fn(async () => ({ data: row(), error: null })),
        }, 4);
        await expect(wrongOperation.load({ preflightId, claimToken, inputHash }))
            .rejects.toThrow('IDENTITY_CONFLICT');
    });

    it('marks one exact fresh-admission run as schema-v1 reusable through its generation fence', async () => {
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data: true, error: null })
            .mockResolvedValueOnce({ data: false, error: null });
        const store = createFreshAdmissionProviderRunStore({ rpc }, 4);
        const input = { preflightId, claimToken, inputHash, runId };

        await expect(store.markReusableProfileSchemaV1(input)).resolves.toBe('marked');
        await expect(store.markReusableProfileSchemaV1(input)).resolves.toBe('already_marked');
        expect(rpc).toHaveBeenNthCalledWith(
            1,
            FRESH_ADMISSION_PROVIDER_RUN_DATABASE_NAMES.markReusableProfileSchemaV1Rpc,
            {
                p_preflight_id: preflightId,
                p_admission_generation: 4,
                p_claim_token: claimToken,
                p_input_hash: inputHash,
                p_run_id: runId,
            }
        );
        expect(JSON.stringify(rpc.mock.calls)).not.toContain('target.name');
    });

    it('loads a fenced hashed identity without sending raw provider input', async () => {
        const rpc = vi.fn(async () => ({ data: row(), error: null }));
        const store = createPreflightProviderRunStore({ rpc });

        await expect(store.load({ preflightId, claimToken, inputHash })).resolves.toMatchObject({
            credentialSlot: 'quinary',
            status: 'running',
            runId,
        });
        expect(rpc).toHaveBeenCalledWith(PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.loadRpc, {
            p_preflight_id: preflightId,
            p_claim_token: claimToken,
            p_input_hash: inputHash,
        });
        expect(JSON.stringify(rpc.mock.calls)).not.toContain('target.name');
    });

    it('loads stored identities for every canonical credential slot', async () => {
        for (const credentialSlot of [
            'primary',
            'secondary',
            'tertiary',
            'quaternary',
            'quinary',
            'senary',
            'septenary',
            'octonary',
            'nonary',
            'tenth',
        ] as const) {
            const store = createPreflightProviderRunStore({
                rpc: vi.fn(async () => ({
                    data: row('running', { credentialSlot }),
                    error: null,
                })),
            });
            await expect(store.load({ preflightId, claimToken, inputHash }))
                .resolves.toMatchObject({ credentialSlot });
        }

        const unsupportedStore = createPreflightProviderRunStore({
            rpc: vi.fn(async () => ({
                data: row('running', { credentialSlot: 'unsupported-slot' }),
                error: null,
            })),
        });
        await expect(unsupportedStore.load({ preflightId, claimToken, inputHash }))
            .rejects.toThrow('invalid run identity');
    });

    it('fails closed when an RPC returns a different hash or billing identity', async () => {
        const wrongHash = createPreflightProviderRunStore({
            rpc: vi.fn(async () => ({
                data: row('running', { inputHash: 'a'.repeat(64) }),
                error: null,
            })),
        });
        await expect(wrongHash.load({ preflightId, claimToken, inputHash }))
            .rejects.toThrow('IDENTITY_CONFLICT');

        const wrongCharge = createPreflightProviderRunStore({
            rpc: vi.fn(async () => ({
                data: { created: true, run: row('starting', { maxChargeUsd: 0.01 }) },
                error: null,
            })),
        });
        await expect(wrongCharge.reserve({
            preflightId,
            claimToken,
            inputHash,
            ...preflightProviderIdentity('quinary'),
        })).rejects.toThrow('invalid money');
    });

    it('reserves a new free-pool slot through the null-slot RPC fence', async () => {
        const rpc = vi.fn(async () => ({
            data: { created: true, run: row('starting', { credentialSlot: 'tertiary' }) },
            error: null,
        }));
        const store = createPreflightProviderRunStore({ rpc });

        await expect(store.reserveFree!({
            preflightId,
            claimToken,
            inputHash,
            logicalProvider: 'apify',
            actorId: 'apify/instagram-profile-scraper',
            maxChargeUsd: 0.0026,
        })).resolves.toMatchObject({
            created: true,
            run: { credentialSlot: 'tertiary' },
        });
        expect(rpc).toHaveBeenCalledWith(
            PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.reserveRpc,
            expect.objectContaining({
                p_credential_slot: null,
                p_max_charge_usd: 0.0026,
            }),
        );
    });

    it('binds a free-pool reservation before an external start and never calls reserve twice', async () => {
        const reserved = row('starting', { credentialSlot: 'octonary' }) as StoredPreflightProviderRun;
        const store = {
            load: vi.fn(async () => null),
            reserve: vi.fn(),
            reserveFree: vi.fn(async () => ({ created: true, run: reserved })),
            checkpointStarted: vi.fn(async () => row('running', {
                credentialSlot: 'octonary',
            }) as StoredPreflightProviderRun),
            checkpointRejected: vi.fn(),
            checkpointTerminal: vi.fn(),
        };
        const refreshFreePoolCredits = vi.fn();
        const result = await bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            refreshFreePoolCredits,
        });

        expect(refreshFreePoolCredits).not.toHaveBeenCalled();
        expect(result.stored).toMatchObject({ credentialSlot: 'octonary' });
        expect(result.checkpoint).toMatchObject({ credentialSlot: 'octonary' });
        await result.checkpoint.onBeforeRunStart?.({
            ...preflightProviderIdentity('octonary'),
        });
        expect(store.reserveFree).toHaveBeenCalledOnce();
        expect(store.reserve).not.toHaveBeenCalled();
        await result.checkpoint.onRunStarted?.(runId);
        expect(store.checkpointStarted).toHaveBeenCalledWith(expect.objectContaining({
            credentialSlot: 'octonary',
            runId,
        }));
    });

    it('fences a new B-lite start and its actual usage to the reserved $0.003 cap', async () => {
        const identity = preflightProviderIdentity('quinary', 0.003);
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data: null, error: null })
            .mockResolvedValueOnce({
                data: { created: true, run: row('starting', { maxChargeUsd: 0.003 }) },
                error: null,
            })
            .mockResolvedValueOnce({ data: row('running', { maxChargeUsd: 0.003 }), error: null })
            .mockResolvedValueOnce({ data: row('succeeded', { maxChargeUsd: 0.003 }), error: null })
            .mockResolvedValueOnce({
                data: row('succeeded', { maxChargeUsd: 0.003, actualUsageUsd: 0.0029 }),
                error: null,
            });
        const store = createPreflightProviderRunStore({ rpc });
        const { checkpoint } = await bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken },
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            preferBliteHeadroom: true,
        });

        expect(checkpoint).toMatchObject(identity);
        await checkpoint.onBeforeRunStart?.(identity);
        await checkpoint.onRunStarted?.(runId);
        await checkpoint.onCostRunFinished?.({
            ...identity, runId, status: 'succeeded', usageTotalUsd: null,
        });
        const receipt = {
            preflightId, inputHash, ...identity, runId,
            status: 'succeeded' as const,
            providerFinishedAt: '2026-07-14T18:04:00.000Z',
        };
        await expect(store.reconcileUsage({ ...receipt, actualUsageUsd: 0.0031 }))
            .rejects.toThrow('VALIDATION_ERROR');
        await expect(store.reconcileUsage({ ...receipt, actualUsageUsd: 0.0029 }))
            .resolves.toMatchObject({ maxChargeUsd: 0.003, actualUsageUsd: 0.0029 });

        const names = PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES;
        expect(rpc.mock.calls).toEqual([
            [names.loadRpc, expect.any(Object)],
            [names.reserveBliteFreeRpc, { p_preflight_id: preflightId, p_claim_token: claimToken, p_input_hash: inputHash }],
            [names.checkpointStartedRpc, expect.objectContaining({ p_max_charge_usd: 0.003, p_run_id: runId })],
            [names.checkpointTerminalRpc, expect.objectContaining({ p_max_charge_usd: 0.003, p_run_id: runId })],
            [names.reconcileUsageRpc, expect.objectContaining({
                p_max_charge_usd: 0.003, p_actual_usage_usd: 0.0029,
            })],
        ]);
    });

    it('uses the legacy reservation only when the B-lite RPC is missing', async () => {
        const input = { preflightId, claimToken, inputHash, ...preflightProviderIdentity('primary') };
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data: null, error: { code: 'PGRST202' } })
            .mockResolvedValueOnce({
                data: { created: true, run: row('starting') },
                error: null,
            })
            .mockResolvedValueOnce({ data: null, error: { code: '42501' } });
        const store = createPreflightProviderRunStore({ rpc });

        await expect(store.reserveBliteFree!(input)).resolves.toMatchObject({
            created: true,
            run: { maxChargeUsd: 0.0026 },
        });
        expect(rpc).toHaveBeenNthCalledWith(2, PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.reserveRpc,
            expect.objectContaining({ p_max_charge_usd: 0.0026, p_credential_slot: null }));
        await expect(store.reserveBliteFree!(input)).rejects.toThrow('42501');
        expect(rpc).toHaveBeenCalledTimes(3);
    });

    it('refreshes a capacity-blocked free pool before choosing a new provider slot', async () => {
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data: null, error: null })
            .mockResolvedValueOnce({
                data: null,
                error: { message: 'ANALYSIS_APIFY_FREE_POOL_CAPACITY_UNAVAILABLE' },
            })
            .mockResolvedValueOnce({
                data: { created: true, run: row('starting', { credentialSlot: 'octonary' }) },
                error: null,
            });
        const refreshFreePoolCredits = vi.fn(async () => {
            // The initial null-slot RPC must fail before any provider metadata lookup.
            expect(rpc).toHaveBeenCalledTimes(2);
        });

        await expect(bindPreflightProviderRunCheckpoint({
            store: createPreflightProviderRunStore({ rpc }),
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            refreshFreePoolCredits,
        })).resolves.toMatchObject({ checkpoint: { credentialSlot: 'octonary' } });
        expect(refreshFreePoolCredits).toHaveBeenCalledOnce();
        expect(rpc).toHaveBeenCalledTimes(3);
        expect(rpc.mock.calls[2]).toEqual(rpc.mock.calls[1]);
    });

    it('keeps the free pool closed when refreshing its capacity fails', async () => {
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data: null, error: null })
            .mockResolvedValueOnce({
                data: null,
                error: { message: 'ANALYSIS_APIFY_FREE_POOL_CAPACITY_UNAVAILABLE' },
            });
        const refreshFreePoolCredits = vi.fn(async () => {
            throw new Error('fixture refresh failure');
        });

        await expect(bindPreflightProviderRunCheckpoint({
            store: createPreflightProviderRunStore({ rpc }),
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            refreshFreePoolCredits,
        })).rejects.toBeInstanceOf(AnalysisProviderAdmissionCapacityPendingError);
        expect(refreshFreePoolCredits).toHaveBeenCalledOnce();
        expect(rpc).toHaveBeenCalledTimes(2);
    });

    it('reads on the paid secondary account when no free account can take a new read', async () => {
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data: null, error: null })
            .mockResolvedValueOnce({
                data: null,
                error: { message: 'ANALYSIS_APIFY_FREE_POOL_CAPACITY_UNAVAILABLE' },
            })
            .mockResolvedValueOnce({
                data: null,
                error: { message: 'ANALYSIS_APIFY_FREE_POOL_CAPACITY_UNAVAILABLE' },
            })
            .mockResolvedValueOnce({
                data: { created: true, run: row('starting', { credentialSlot: 'secondary' }) },
                error: null,
            });
        const refreshFreePoolCredits = vi.fn(async () => undefined);
        const admission = admissionStoreWithRpc();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const bound = await bindPreflightProviderRunCheckpoint({
                store: createPreflightProviderRunStore({ rpc }),
                claim: { preflightId, claimToken } as ClaimedPreflight,
                inputHash,
                identity: preflightProviderIdentity('primary'),
                freePool: true,
                paidFallback: true,
                refreshFreePoolCredits,
                env: { NODE_ENV: 'test', ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true' },
                providerAdmissionStore: admission.store,
            });

            expect(bound.stored).toBeNull();
            expect(bound.checkpoint).toMatchObject({ credentialSlot: 'secondary', maxChargeUsd: 0.0026 });
            expect(refreshFreePoolCredits).toHaveBeenCalledOnce();
            await bound.checkpoint.onBeforeRunStart!(preflightProviderIdentity('secondary'));
            expect(admission.rpc).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
                p_workload_role: 'preflight',
                p_credential_slot: 'secondary',
                p_budget_key: 'preflight:apify:secondary',
            }));
            expect(rpc).toHaveBeenCalledTimes(4);
            expect(rpc).toHaveBeenLastCalledWith(PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.reserveRpc, expect.objectContaining({
                p_credential_slot: 'secondary',
                p_max_charge_usd: 0.0026,
            }));
            expect(warn).toHaveBeenCalledWith('[preflight] profile read on secondary', {
                reason: 'free_pool_unavailable', blite: false,
            });
        } finally {
            warn.mockRestore();
        }
    });

    it('keeps other free-pool failures and a closed start window off the paid account', async () => {
        const capacityThenPersistence = vi.fn()
            .mockResolvedValueOnce({ data: null, error: null })
            .mockResolvedValueOnce({ data: null, error: { code: '57014', message: 'statement timeout' } });
        await expect(bindPreflightProviderRunCheckpoint({
            store: createPreflightProviderRunStore({ rpc: capacityThenPersistence }),
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            paidFallback: true,
        })).rejects.toThrow('PREFLIGHT_PROVIDER_RUN_PERSISTENCE_ERROR');
        expect(capacityThenPersistence).toHaveBeenCalledTimes(2);

        vi.useFakeTimers({ now: Date.parse('2026-12-18T00:00:00.000Z') });
        try {
            const lateCapacity = vi.fn()
                .mockResolvedValueOnce({ data: null, error: null })
                .mockImplementationOnce(async () => {
                    // The free pool answers only after the start window has closed.
                    vi.setSystemTime(Date.now() + 120_000);
                    return { data: null, error: { message: 'ANALYSIS_APIFY_FREE_POOL_CAPACITY_UNAVAILABLE' } };
                });
            await expect(bindPreflightProviderRunCheckpoint({
                store: createPreflightProviderRunStore({ rpc: lateCapacity }),
                claim: { preflightId, claimToken } as ClaimedPreflight,
                inputHash,
                identity: preflightProviderIdentity('primary'),
                freePool: true,
                paidFallback: true,
                freshStartDeadlineAtMs: Date.now() + 60_000,
            })).rejects.toBeInstanceOf(AnalysisProviderAdmissionCapacityPendingError);
            expect(lateCapacity).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('admits the durable free-pool slot with its exact preflight budget before start', async () => {
        const reserved = row('starting', { credentialSlot: 'octonary' }) as StoredPreflightProviderRun;
        const store = {
            load: vi.fn(async () => null),
            reserve: vi.fn(),
            reserveFree: vi.fn(async () => ({ created: true, run: reserved })),
            checkpointStarted: vi.fn(async () => row('running', {
                credentialSlot: 'octonary',
            }) as StoredPreflightProviderRun),
            checkpointRejected: vi.fn(),
            checkpointTerminal: vi.fn(),
        };
        const admission = {
            acquire: vi.fn(async () => ({
                outcome: 'acquired' as const,
                admissionId: 'a'.repeat(64),
                workloadRole: 'preflight' as const,
                logicalProvider: 'apify' as const,
                credentialSlot: 'octonary' as const,
                budgetKey: 'preflight:apify:octonary',
                requestId: preflightId,
                jobKey: 'preflight:provider',
                operationKey: 'target-profile-fallback',
                claimToken,
                jobClaimToken: claimToken,
                leaseSeconds: 120,
                leaseToken: claimToken,
                fence: 1,
                expiresAt: '2026-09-04T12:00:00.000Z',
                activeCount: 1,
                maxActive: 16,
            })),
            renew: vi.fn(),
            release: vi.fn(),
            recoverExpired: vi.fn(),
            resolve: vi.fn(),
            listExpired: vi.fn(),
        };

        const result = await bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            env: {
                NODE_ENV: 'test',
                ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true',
            },
            providerAdmissionStore: admission,
        });

        expect(admission.acquire).toHaveBeenCalledWith(expect.objectContaining({
            workloadRole: 'preflight',
            credentialSlot: 'octonary',
            budgetKey: 'preflight:apify:octonary',
            leaseSeconds: 120,
        }));
        await result.checkpoint.onBeforeRunStart?.({
            ...preflightProviderIdentity('octonary'),
        });
        expect(store.checkpointStarted).not.toHaveBeenCalled();
    });

    it('passes the preflight lease duration to the admission RPC caller', async () => {
        const reserved = row('starting', { credentialSlot: 'octonary' }) as StoredPreflightProviderRun;
        const providerRuns = {
            load: vi.fn(async () => null),
            reserve: vi.fn(),
            reserveFree: vi.fn(async () => ({ created: true, run: reserved })),
            checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(),
            checkpointTerminal: vi.fn(),
        };
        const admission = admissionStoreWithRpc();
        const result = await bindPreflightProviderRunCheckpoint({
            store: providerRuns,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            env: {
                NODE_ENV: 'test',
                ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true',
            },
            providerAdmissionStore: admission.store,
        });

        await result.checkpoint.onBeforeRunStart?.({
            ...preflightProviderIdentity('octonary'),
        });

        expect(admission.rpc).toHaveBeenCalledWith(
            'acquire_analysis_provider_admission',
            expect.objectContaining({
                p_workload_role: 'preflight',
                p_budget_key: 'preflight:apify:octonary',
                p_lease_seconds: 120,
            }),
        );
    });

    it('passes the paid target lease duration to the admission RPC caller', async () => {
        const reserved = row('starting', {
            credentialSlot: 'quinary',
        }) as StoredPreflightProviderRun;
        const providerRuns = {
            load: vi.fn(async () => null),
            reserve: vi.fn(async () => ({ created: true, run: reserved })),
            reserveFree: vi.fn(),
            checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(),
            checkpointTerminal: vi.fn(),
        };
        const admission = admissionStoreWithRpc();
        const result = await bindPreflightProviderRunCheckpoint({
            store: providerRuns,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('quinary'),
            operationKey: 'target-profile-fallback',
            workloadRole: 'paid',
            env: {
                NODE_ENV: 'test',
                ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true',
            },
            providerAdmissionStore: admission.store,
        });

        await result.checkpoint.onBeforeRunStart?.({
            ...preflightProviderIdentity('quinary'),
        });

        expect(admission.rpc).toHaveBeenCalledWith(
            'acquire_analysis_provider_admission',
            expect.objectContaining({
                p_workload_role: 'paid',
                p_budget_key: 'paid:apify:quinary',
                p_lease_seconds: 30,
            }),
        );
    });

    it('defers before reserving and cancels only its own fresh pre-POST reservation if binding runs late', async () => {
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        const reserved = row('starting') as StoredPreflightProviderRun;
        const store = {
            load: vi.fn(async (): Promise<StoredPreflightProviderRun | null> => null), reserve: vi.fn(),
            reserveFree: vi.fn(async () => ({ created: true, run: reserved })),
            cancelUnstarted: vi.fn(async () => {}), checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(), checkpointTerminal: vi.fn(),
        };
        const options = { store, claim: { preflightId, claimToken }, inputHash,
            identity: preflightProviderIdentity('primary'), freePool: true, freshStartDeadlineAtMs: now + 20_999 };
        try {
            await expect(bindPreflightProviderRunCheckpoint(options)).rejects.toBeInstanceOf(AnalysisProviderAdmissionCapacityPendingError);
            expect(store.reserveFree).not.toHaveBeenCalled();
            const bound = await bindPreflightProviderRunCheckpoint({ ...options, freshStartDeadlineAtMs: now + 21_000 });
            clock.mockReturnValue(now + 1);
            await expect(bound.checkpoint.checkFreshStartWindow!()).rejects.toBeInstanceOf(AnalysisProviderAdmissionCapacityPendingError);
            expect(store.cancelUnstarted).toHaveBeenCalledWith(expect.objectContaining({ reservedAt: reserved.reservedAt, claimToken }));
            store.load.mockResolvedValue(reserved);
            const replay = await bindPreflightProviderRunCheckpoint(options);
            expect(replay.checkpoint.startReserved).toBe(true);
            expect(replay.checkpoint.checkFreshStartWindow).toBeUndefined();
        } finally {
            clock.mockRestore();
        }
    });

    it.each([true, false])('handles a definitive capacity denial after free slot reservation (ordinary worker %s)', async ordinaryWorker => {
        const reserved = row('starting', { credentialSlot: 'octonary' }) as StoredPreflightProviderRun;
        const rejected = row('rejected', { credentialSlot: 'octonary' }) as StoredPreflightProviderRun;
        const store = {
            load: vi.fn(async () => null),
            reserve: vi.fn(),
            cancelUnstarted: vi.fn(async () => {}),
            reserveFree: vi.fn(async () => ({ created: true, run: reserved })),
            checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(async () => rejected),
            checkpointTerminal: vi.fn(),
        };
        const admission = {
            acquire: vi.fn(async () => {
                throw new AnalysisProviderAdmissionCapacityPendingError();
            }),
            renew: vi.fn(),
            release: vi.fn(),
            recoverExpired: vi.fn(),
            resolve: vi.fn(),
            listExpired: vi.fn(),
        };

        await expect(bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            ...(ordinaryWorker ? { freshStartDeadlineAtMs: Date.now() + 105_000 } : {}),
            env: {
                NODE_ENV: 'test',
                ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true',
            },
            providerAdmissionStore: admission,
        })).rejects.toBeInstanceOf(AnalysisProviderAdmissionCapacityPendingError);

        if (ordinaryWorker) {
            expect(store.cancelUnstarted).toHaveBeenCalledWith(expect.objectContaining({
                credentialSlot: 'octonary', reservedAt: reserved.reservedAt,
            }));
            expect(store.checkpointRejected).not.toHaveBeenCalled();
        } else {
            expect(store.checkpointRejected).toHaveBeenCalledWith(expect.objectContaining({ credentialSlot: 'octonary' }));
            expect(store.cancelUnstarted).not.toHaveBeenCalled();
        }
        expect(store.checkpointStarted).not.toHaveBeenCalled();
    });

    it('denies admission before reserving a new provider run', async () => {
        const identity = preflightProviderIdentity('primary');
        const store = {
            load: vi.fn(async () => null),
            reserve: vi.fn(async () => ({ created: true, run: row('starting') as StoredPreflightProviderRun })),
            checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(),
            checkpointTerminal: vi.fn(),
        };
        const admission = {
            acquire: vi.fn(async () => {
                throw new AnalysisProviderAdmissionCapacityPendingError();
            }),
            renew: vi.fn(),
            release: vi.fn(),
            recoverExpired: vi.fn(),
            resolve: vi.fn(),
            listExpired: vi.fn(),
        };
        const result = await bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity,
            env: {
                NODE_ENV: 'test',
                ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true',
            },
            providerAdmissionStore: admission,
        });

        await expect(result.checkpoint.onBeforeRunStart?.(identity))
            .rejects.toBeInstanceOf(AnalysisProviderAdmissionCapacityPendingError);
        expect(store.reserve).not.toHaveBeenCalled();
        expect(store.checkpointStarted).not.toHaveBeenCalled();
    });

    it('uses the database-selected free slot for terminal cost reconciliation', async () => {
        const reserved = row('running', {
            credentialSlot: 'octonary',
        }) as StoredPreflightProviderRun;
        const store = {
            load: vi.fn(async () => null),
            reserve: vi.fn(),
            reserveFree: vi.fn(async () => ({ created: true, run: reserved })),
            checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(),
            checkpointTerminal: vi.fn(async () => reserved),
        };
        const result = await bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
        });

        await result.checkpoint.onCostRunFinished?.({
            ...preflightProviderIdentity('octonary'),
            runId,
            status: 'succeeded',
            usageTotalUsd: 0.001,
        });
        expect(store.checkpointTerminal).toHaveBeenCalledWith(expect.objectContaining({
            credentialSlot: 'octonary',
        }));
    });

    it('replays starting without exposing a new start callback', async () => {
        const store = {
            load: vi.fn(async () => row('starting') as StoredPreflightProviderRun),
            reserve: vi.fn(),
            reserveFree: vi.fn(),
            checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(),
            checkpointTerminal: vi.fn(),
        };
        const refreshFreePoolCredits = vi.fn();
        const result = await bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('primary'),
            freePool: true,
            refreshFreePoolCredits,
        });

        expect(result.checkpoint).toMatchObject({ startReserved: true, credentialSlot: 'quinary' });
        expect(result.checkpoint.onBeforeRunStart).toBeUndefined();
        expect(result.checkpoint.onRunStarted).toBeUndefined();
        expect(store.reserve).not.toHaveBeenCalled();
        expect(store.reserveFree).not.toHaveBeenCalled();
        expect(refreshFreePoolCredits).not.toHaveBeenCalled();
    });

    it('persists a definite start rejection against the exact reserved identity', async () => {
        const rejected = row('rejected', {
            actualUsageUsd: 0,
            runId: null,
            runStartedAt: null,
            usageReconciledAt: '2026-07-14T18:00:00.000Z',
        }) as StoredPreflightProviderRun;
        const store = {
            load: vi.fn(async () => null),
            reserve: vi.fn(async () => ({
                created: true,
                run: row('starting') as StoredPreflightProviderRun,
            })),
            checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(async () => rejected),
            checkpointTerminal: vi.fn(),
        };
        const identity = preflightProviderIdentity('secondary');
        const result = await bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity,
        });

        await result.checkpoint.onBeforeRunStart?.(identity);
        await result.checkpoint.onRunStartRejected?.({
            ...identity,
            statusCode: 402,
            errorType: 'usage-limit-exceeded',
        });

        expect(store.checkpointRejected).toHaveBeenCalledOnce();
        expect(store.checkpointRejected).toHaveBeenCalledWith({
            preflightId,
            claimToken,
            inputHash,
            ...identity,
        });
        expect(store.checkpointStarted).not.toHaveBeenCalled();
        expect(store.checkpointTerminal).not.toHaveBeenCalled();
    });

    it('resumes a terminal success by the same run for a bounded dataset reread', async () => {
        const store = {
            load: vi.fn(async () => row('succeeded') as StoredPreflightProviderRun),
            reserve: vi.fn(),
            checkpointStarted: vi.fn(),
            checkpointRejected: vi.fn(),
            checkpointTerminal: vi.fn(),
        };
        const result = await bindPreflightProviderRunCheckpoint({
            store,
            claim: { preflightId, claimToken } as ClaimedPreflight,
            inputHash,
            identity: preflightProviderIdentity('quinary'),
        });

        expect(result.checkpoint).toMatchObject({
            resumeRunId: runId,
            credentialSlot: 'quinary',
            maxChargeUsd: 0.0026,
        });
        expect(store.reserve).not.toHaveBeenCalled();
    });

    it.each([
        { name: 'stable', ageMs: 60_000, usage: 0.0025, dbError: false, settles: true },
        { name: 'stable zero', ageMs: 60_000, usage: 0, dbError: false, settles: true },
        { name: 'preliminary', ageMs: 5_000, usage: 0.0025, dbError: false, settles: false },
        { name: 'out of budget', ageMs: 60_000, usage: 0.05, dbError: false, settles: false },
        { name: 'unavailable ledger', ageMs: 60_000, usage: 0.0025, dbError: true, settles: false },
    ])('handles a $name receipt from the adopted Dev Actor without blocking its terminal checkpoint', async scenario => {
        // Keep all synthetic receipt and run times relative to the same clock.
        const now = Date.now();
        const finishedAt = new Date(now - scenario.ageMs);
        let durable = row('running', {
            reservedAt: new Date(now - 180_000).toISOString(),
            runStartedAt: new Date(now - 170_000).toISOString(),
        }) as StoredPreflightProviderRun;
        const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
            switch (name) {
                case PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.loadRpc:
                    break;
                case PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.reconcileUsageRpc:
                    expect(args).toMatchObject({
                        p_run_id: runId, p_preflight_id: preflightId, p_input_hash: inputHash,
                        p_credential_slot: 'quinary', p_actual_usage_usd: scenario.usage,
                        p_provider_finished_at: finishedAt.toISOString(),
                    });
                    if (scenario.dbError) return { data: null, error: { code: '57014' } };
                    durable = {
                        ...durable, status: 'succeeded', actualUsageUsd: scenario.usage,
                        usageReconciledAt: new Date(now).toISOString(), terminalizedAt: finishedAt.toISOString(),
                    };
                    break;
                case PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.checkpointTerminalRpc:
                    expect(args.p_actual_usage_usd).toBeNull();
                    durable = { ...durable, status: 'succeeded', terminalizedAt: durable.terminalizedAt ?? new Date(now).toISOString() };
                    break;
                default:
                    throw new Error('unexpected provider start or reservation');
            }
            return { data: durable, error: null };
        });
        const store = createPreflightProviderRunStore({ rpc });
        for (let attempt = 0; attempt < 2; attempt++) {
            const { checkpoint } = await bindPreflightProviderRunCheckpoint({
                store, claim: { preflightId, claimToken }, inputHash, identity: preflightProviderIdentity('quinary'),
            });
            expect(checkpoint.resumeRunId).toBe(runId);
            await checkpoint.onCostRunFinished?.({
                ...preflightProviderIdentity('quinary'), runId, status: 'succeeded', usageTotalUsd: null,
                resumedReceipt: { finishedAt, usageTotalUsd: scenario.usage },
            });
        }
        const calls = rpc.mock.calls.map(([name]) => name);
        const settled = PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.reconcileUsageRpc;
        const terminal = PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.checkpointTerminalRpc;
        expect(calls.filter(name => name === terminal)).toHaveLength(2);
        expect(calls.filter(name => name === settled)).toHaveLength(scenario.settles ? 1 : scenario.dbError ? 2 : 0);
        if (scenario.settles) expect(calls.indexOf(settled)).toBeLessThan(calls.indexOf(terminal));
        expect(durable).toMatchObject({ status: 'succeeded', actualUsageUsd: scenario.settles ? scenario.usage : null });
    });

    it('rejects terminal usage above the fixed charge before any RPC', async () => {
        const rpc = vi.fn();
        const store = createPreflightProviderRunStore({ rpc });

        await expect(store.checkpointTerminal({
            preflightId,
            claimToken,
            inputHash,
            ...preflightProviderIdentity('quinary'),
            runId,
            status: 'succeeded',
            actualUsageUsd: 0.0027,
        })).rejects.toThrow('VALIDATION_ERROR');
        expect(rpc).not.toHaveBeenCalled();
    });

    it('lists and reconciles one PII-free terminal identity through service RPCs', async () => {
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data: [row('succeeded')], error: null })
            .mockResolvedValueOnce({
                data: row('succeeded', { actualUsageUsd: 0.0025 }),
                error: null,
            });
        const store = createPreflightProviderRunStore({ rpc });

        const [candidate] = await store.listUnreconciled(1);
        await expect(store.reconcileUsage({
            preflightId: candidate.preflightId,
            inputHash: candidate.inputHash,
            ...preflightProviderIdentity(candidate.credentialSlot),
            runId: candidate.runId!,
            status: 'succeeded',
            actualUsageUsd: 0.0025,
            providerFinishedAt: '2026-07-14T18:04:00.000Z',
        })).resolves.toMatchObject({ actualUsageUsd: 0.0025 });

        expect(rpc.mock.calls).toEqual([
            [PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.listUnreconciledRpc, { p_limit: 1 }],
            [PREFLIGHT_PROVIDER_RUN_DATABASE_NAMES.reconcileUsageRpc, {
                p_preflight_id: preflightId,
                p_input_hash: inputHash,
                p_run_id: runId,
                p_logical_provider: 'apify',
                p_actor_id: 'apify/instagram-profile-scraper',
                p_credential_slot: 'quinary',
                p_max_charge_usd: 0.0026,
                p_status: 'succeeded',
                p_actual_usage_usd: 0.0025,
                p_provider_finished_at: '2026-07-14T18:04:00.000Z',
            }],
        ]);
        expect(JSON.stringify(rpc.mock.calls)).not.toContain('target.name');
        expect(JSON.stringify(rpc.mock.calls)).not.toContain('api-token');
    });

    it('reconciles all seven credential slots and rejects unstable status or over-cap usage', async () => {
        const slots = [
            'primary',
            'secondary',
            'tertiary',
            'quaternary',
            'quinary',
            'senary',
            'septenary',
        ] as const;
        const stable = slots.map((credentialSlot, index) => row('succeeded', {
            preflightId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
            inputHash: String(index + 1).repeat(64),
            credentialSlot,
            runId: `StableRun000000${index + 1}`,
        })) as StoredPreflightProviderRun[];
        const reconcileUsage = vi.fn(async input => ({
            ...stable.find(item => item.preflightId === input.preflightId)!,
            actualUsageUsd: input.actualUsageUsd,
        }));
        const store = {
            listUnreconciled: vi.fn(async () => stable),
            reconcileUsage,
        };
        const selectedSlots: string[] = [];

        await expect(reconcileSettledPreflightProviderCosts(store, {
            clientForSlot: slot => {
                selectedSlots.push(slot);
                return {
                    run: () => ({
                        get: async () => ({
                            status: 'SUCCEEDED',
                            usageTotalUsd: 0.0025,
                            finishedAt: '2026-07-14T18:04:00.000Z',
                        }),
                    }),
                };
            },
        })).resolves.toEqual({ eligible: 7, finalized: 7, failed: 0, hasMore: false });
        expect(new Set(selectedSlots)).toEqual(new Set(slots));
        expect(reconcileUsage).toHaveBeenCalledTimes(7);

        const unsafeStore = {
            listUnreconciled: vi.fn(async () => [stable[0], stable[1]]),
            reconcileUsage: vi.fn(),
        };
        await expect(reconcileSettledPreflightProviderCosts(unsafeStore, {
            clientForSlot: () => ({
                run: id => ({
                    get: async () => id === stable[0].runId
                        ? {
                            status: 'FAILED',
                            usageTotalUsd: 0.0025,
                            finishedAt: '2026-07-14T18:04:00.000Z',
                        }
                        : {
                            status: 'SUCCEEDED',
                            usageTotalUsd: 0.0027,
                            finishedAt: '2026-07-14T18:04:00.000Z',
                        },
                }),
            }),
        })).resolves.toEqual({ eligible: 2, finalized: 0, failed: 2, hasMore: false });
        expect(unsafeStore.reconcileUsage).not.toHaveBeenCalled();
    });

    it('settles a stale local running row only from a matching remote terminal snapshot', async () => {
        const candidate = row('running') as StoredPreflightProviderRun;
        const reconcileUsage = vi.fn(async input => ({
            ...candidate,
            status: input.status,
            actualUsageUsd: input.actualUsageUsd,
        }));
        const store = {
            listUnreconciled: vi.fn(async () => [candidate]),
            reconcileUsage,
        };

        await expect(reconcileSettledPreflightProviderCosts(store, {
            clientForSlot: () => ({
                run: () => ({
                    get: async () => ({
                        status: 'SUCCEEDED',
                        usageTotalUsd: 0.0025,
                        finishedAt: '2026-07-14T18:04:00.000Z',
                    }),
                }),
            }),
        })).resolves.toEqual({ eligible: 1, finalized: 1, failed: 0, hasMore: false });
        expect(reconcileUsage).toHaveBeenCalledWith(expect.objectContaining({
            preflightId,
            runId,
            status: 'succeeded',
            actualUsageUsd: 0.0025,
            providerFinishedAt: '2026-07-14T18:04:00.000Z',
        }));

        reconcileUsage.mockClear();
        await expect(reconcileSettledPreflightProviderCosts(store, {
            clientForSlot: () => ({
                run: () => ({
                    get: async () => ({
                        status: 'RUNNING',
                        usageTotalUsd: 0.0025,
                        finishedAt: '2026-07-14T18:04:00.000Z',
                    }),
                }),
            }),
        })).resolves.toEqual({ eligible: 1, finalized: 0, failed: 1, hasMore: false });
        expect(reconcileUsage).not.toHaveBeenCalled();
    });

    it('accepts the exact 30-second boundary and rejects unstable provider finish times', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-14T18:04:30.000Z'));
        try {
            const candidate = row('running') as StoredPreflightProviderRun;
            const reconcileUsage = vi.fn(async input => ({
                ...candidate,
                status: input.status,
                actualUsageUsd: input.actualUsageUsd,
            }));
            const store = {
                listUnreconciled: vi.fn(async () => [candidate]),
                reconcileUsage,
            };
            const finishValues: unknown[] = [
                undefined,
                'July 14, 2026 18:04 UTC',
                '2026-02-30T18:04:00.000Z',
                new Date(Date.now() + 60_000),
                '2026-07-14T17:58:59.000Z',
                '2026-07-14T18:04:00.001Z',
            ];
            for (const finishedAt of finishValues) {
                await expect(reconcileSettledPreflightProviderCosts(store, {
                    clientForSlot: () => ({
                        run: () => ({
                            get: async () => ({
                                status: 'SUCCEEDED',
                                usageTotalUsd: 0.0025,
                                finishedAt,
                            }),
                        }),
                    }),
                })).resolves.toEqual({ eligible: 1, finalized: 0, failed: 1, hasMore: false });
            }
            expect(reconcileUsage).not.toHaveBeenCalled();

            await expect(reconcileSettledPreflightProviderCosts(store, {
                clientForSlot: () => ({
                    run: () => ({
                        get: async () => ({
                            status: 'SUCCEEDED',
                            usageTotalUsd: 0.0025,
                            finishedAt: new Date('2026-07-14T18:04:00.000Z'),
                        }),
                    }),
                }),
            })).resolves.toEqual({ eligible: 1, finalized: 1, failed: 0, hasMore: false });
            expect(reconcileUsage).toHaveBeenCalledWith(expect.objectContaining({
                providerFinishedAt: '2026-07-14T18:04:00.000Z',
            }));
        } finally {
            vi.useRealTimers();
        }
    });

    it('reconciles only the bounded page and reports a remaining backlog', async () => {
        const candidates = Array.from(
            { length: PREFLIGHT_PROVIDER_RECONCILIATION_BATCH_LIMIT + 1 },
            (_, index) => row('succeeded', {
                preflightId: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
                inputHash: (index % 10).toString().repeat(64),
                runId: `BoundedRun0000${String(index).padStart(4, '0')}`,
            }) as StoredPreflightProviderRun
        );
        const store = {
            listUnreconciled: vi.fn(async () => candidates),
            reconcileUsage: vi.fn(async input => ({
                ...candidates.find(item => item.preflightId === input.preflightId)!,
                actualUsageUsd: input.actualUsageUsd,
            })),
        };

        await expect(reconcileSettledPreflightProviderCosts(store, {
            clientForSlot: () => ({
                run: () => ({
                    get: async () => ({
                        status: 'SUCCEEDED',
                        usageTotalUsd: 0.0025,
                        finishedAt: '2026-07-14T18:04:00.000Z',
                    }),
                }),
            }),
        })).resolves.toEqual({
            eligible: PREFLIGHT_PROVIDER_RECONCILIATION_BATCH_LIMIT,
            finalized: PREFLIGHT_PROVIDER_RECONCILIATION_BATCH_LIMIT,
            failed: 0,
            hasMore: true,
        });
        expect(store.reconcileUsage).toHaveBeenCalledTimes(
            PREFLIGHT_PROVIDER_RECONCILIATION_BATCH_LIMIT
        );
    });

    it('bounds a stuck run read and retries the same candidate on the next sweep', async () => {
        vi.useFakeTimers();
        try {
            const candidate = row('running') as StoredPreflightProviderRun;
            const store = {
                listUnreconciled: vi.fn(async () => [candidate]),
                reconcileUsage: vi.fn(),
            };
            const get = vi.fn(() => new Promise<never>(() => undefined));
            const dependencies = {
                clientForSlot: () => ({ run: () => ({ get }) }),
            };

            const firstSweep = reconcileSettledPreflightProviderCosts(store, dependencies);
            await vi.advanceTimersByTimeAsync(PREFLIGHT_PROVIDER_RECONCILIATION_CALL_TIMEOUT_MS);
            await expect(firstSweep).resolves.toEqual({
                eligible: 1,
                finalized: 0,
                failed: 1,
                hasMore: false,
            });

            const secondSweep = reconcileSettledPreflightProviderCosts(store, dependencies);
            await vi.advanceTimersByTimeAsync(PREFLIGHT_PROVIDER_RECONCILIATION_CALL_TIMEOUT_MS);
            await expect(secondSweep).resolves.toEqual({
                eligible: 1,
                finalized: 0,
                failed: 1,
                hasMore: false,
            });

            expect(get).toHaveBeenCalledTimes(2);
            expect(store.reconcileUsage).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});
