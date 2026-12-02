import { describe, expect, it, vi } from 'vitest';
import {
    VertexAiBudgetCapacityPendingError,
    VertexAiBudgetExceededError,
    type VertexAiBudgetLimits,
    type VertexAiBudgetReservationInput,
} from '../../lib/services/ai/vertex-ai-cost-policy';
import {
    createSupabaseVertexAiBudgetStore,
    type VertexAiBudgetRpcClient,
} from '../../lib/services/ai/vertex-ai-budget-store';
import { withPaidStandardCapacityJob } from '../../lib/services/analysis/paid-standard-capacity';

const input: VertexAiBudgetReservationInput = {
    reservationKey: 'run-1:feature:1',
    runId: 'run-1',
    orderId: 'order-1',
    operationKey: 'feature:1',
    attempt: 1,
    route: 'high_value',
    modelName: 'gemini-3.7-flash',
    location: 'global',
    inputTokens: 1_000,
    maxOutputTokens: 1_000,
};

const row = {
    reservation_id: 'b9f0f21d-7f4f-45a5-b3a8-0b3a7be9b43f',
    reservation_key: input.reservationKey,
    run_id: input.runId,
    order_id: input.orderId,
    day_key: '2026-09-02',
    route: input.route,
    model_name: input.modelName,
    attempt: input.attempt,
    estimated_cost_usd: 0.009,
    actual_cost_usd: null,
};

describe('Supabase Vertex AI budget store adapter', () => {
    it('sends strict pre-dispatch estimates and maps settlement telemetry', async () => {
        const calls: Array<{ name: string; args: Readonly<Record<string, unknown>> }> = [];
        const client: VertexAiBudgetRpcClient = {
            rpc: vi.fn(async (name, args) => {
                calls.push({ name, args });
                if (name === 'reserve_vertex_ai_budget') {
                    return { data: [row], error: null };
                }
                if (name === 'settle_vertex_ai_budget') {
                    return { data: [{ ...row, actual_cost_usd: 0.004 }], error: null };
                }
                if (name === 'cancel_vertex_ai_budget') return { data: null, error: null };
                return {
                    data: {
                        run: { 'run-1': 0.004 },
                        order: { 'order-1': 0.004 },
                        day: { '2026-09-02': 0.004 },
                    },
                    error: null,
                };
            }),
        };
        const limits: VertexAiBudgetLimits = {
            perRunUsd: 1.25,
            perOrderUsd: 2.5,
            dailyUsd: 12.5,
        };
        const store = createSupabaseVertexAiBudgetStore(client, limits);

        const reservation = await store.reserve(input);
        expect(reservation.estimatedCostUsd).toBe(0.009);
        expect(calls[0]).toMatchObject({
            name: 'reserve_vertex_ai_budget',
            args: expect.objectContaining({
                p_reservation_key: input.reservationKey,
                p_order_id: input.orderId,
                p_estimated_cost_usd: 0.009,
                p_per_run_limit_usd: limits.perRunUsd,
                p_per_order_limit_usd: limits.perOrderUsd,
                p_daily_limit_usd: limits.dailyUsd,
            }),
        });
        const settled = await store.settle(reservation, { actualCostUsd: 0.004 });
        expect(settled.actualCostUsd).toBe(0.004);
        await store.cancel(reservation);
        expect(await store.snapshot()).toEqual({
            run: { 'run-1': 0.004 },
            order: { 'order-1': 0.004 },
            day: { '2026-09-02': 0.004 },
        });
    });

    it('maps a database budget denial to a typed fail-closed error', async () => {
        const client: VertexAiBudgetRpcClient = {
            rpc: async () => ({
                data: null,
                error: { message: 'VERTEX_AI_BUDGET_EXCEEDED:day:2026-09-02' },
            }),
        };
        await expect(createSupabaseVertexAiBudgetStore(client).reserve(input))
            .rejects.toBeInstanceOf(VertexAiBudgetExceededError);
    });

    it.each(['open', 'hard', 'dev'] as const)(
        'uses only a database-confirmed open hold for production paid continuation (%s)', async mode => {
            vi.stubEnv('NODE_ENV', 'production');
            vi.stubEnv('K_SERVICE', 'analysis-paid-worker');
            vi.stubEnv('ANALYSIS_WORKLOAD_ROLE', 'paid');
            vi.stubEnv('DEV_LIVE_WORKLOAD', mode === 'dev' ? 'true' : undefined);
            vi.stubEnv('CLOUD_RUN_JOB', undefined);
            const store = createSupabaseVertexAiBudgetStore({
                rpc: async () => ({
                    data: null,
                    error: {
                        message: 'VERTEX_AI_BUDGET_EXCEEDED:run:fixture-run',
                        code: 'P0001',
                        hint: mode === 'hard' ? null : 'VERTEX_AI_BUDGET_CAPACITY_PENDING',
                    },
                }),
            });
            try {
                await expect(store.reserve(input)).rejects.toBeInstanceOf(
                    mode === 'open' ? VertexAiBudgetCapacityPendingError : VertexAiBudgetExceededError,
                );
            } finally {
                vi.unstubAllEnvs();
            }
        },
    );

    it.each(['paid', 'temporary-hold', 'preflight', 'dev'] as const)(
        'waits for a confirmed daily reset only on the production paid worker (%s)', async worker => {
            vi.stubEnv('NODE_ENV', 'production');
            vi.stubEnv('K_SERVICE', worker === 'preflight' ? 'analysis-preflight-worker' : 'analysis-paid-worker');
            vi.stubEnv('ANALYSIS_WORKLOAD_ROLE', worker === 'preflight' ? 'preflight' : 'paid');
            vi.stubEnv('DEV_LIVE_WORKLOAD', worker === 'dev' ? 'true' : undefined);
            vi.stubEnv('CLOUD_RUN_JOB', undefined);
            const rpc = vi.fn().mockResolvedValue({
                data: null,
                error: { code: 'P0001', message: 'VERTEX_AI_BUDGET_EXCEEDED:day:2026-12-02',
                    hint: worker === 'temporary-hold' ? 'VERTEX_AI_BUDGET_CAPACITY_PENDING' : null },
            });
            try {
                const reservation = createSupabaseVertexAiBudgetStore({ rpc }).reserve(input);
                if (worker === 'paid' || worker === 'temporary-hold') {
                    await expect(reservation).rejects.toBeInstanceOf(VertexAiBudgetCapacityPendingError);
                    await expect(reservation).rejects.toMatchObject({ retryDelaySeconds: worker === 'paid' ? 300 : 5 });
                } else {
                    await expect(reservation).rejects.toBeInstanceOf(VertexAiBudgetExceededError);
                }
                expect(rpc).toHaveBeenCalledTimes(1);
            } finally {
                vi.unstubAllEnvs();
            }
        },
    );

    it.each([
        ['approved', true], ['outside-worker', false], ['different-run', false], ['unapproved', false],
        ['verification-error', false], ['ordinary-denial', false], ['wrong-code', false],
    ] as const)('classifies database-confirmed open holds only for the registered paid request (%s)', async (mode, pending) => {
        const store = createSupabaseVertexAiBudgetStore({
            rpc: async () => ({
                data: null,
                error: { message: 'VERTEX_AI_BUDGET_EXCEEDED:run:fixture-run', code: mode === 'wrong-code' ? '57014' : 'P0001',
                    hint: mode === 'ordinary-denial' ? null : 'VERTEX_AI_BUDGET_CAPACITY_PENDING' },
            }),
        });
        const run = withPaidStandardCapacityJob(
            { requestId: mode === 'different-run' ? 'another-run' : input.runId, jobKey: 'job', claimToken: 'test-claim' },
            async () => {
                if (mode === 'verification-error') throw new Error('TEST_OFFLINE');
                return mode !== 'unapproved';
            },
            () => store.reserve(input),
            { NODE_ENV: 'production', K_SERVICE: 'analysis-paid-worker', ANALYSIS_WORKLOAD_ROLE: 'paid',
                PAID_STANDARD_VERTEX_CAPACITY_MODE: mode === 'outside-worker' ? 'off' : 'expanded128',
                ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true' },
        );
        await expect(run).rejects.toBeInstanceOf(pending ? VertexAiBudgetCapacityPendingError : VertexAiBudgetExceededError);
        if (pending) await expect(run).rejects.toThrow(/^VERTEX_AI_BUDGET_CAPACITY_PENDING$/);
    });

    it.each(['exact', 'recovered', 'generic-lock', 'different-run'] as const)(
        'retries only the exact approved Dev lock rollback with the same reservation (%s)', async mode => {
            const rpc = vi.fn<VertexAiBudgetRpcClient['rpc']>()
                .mockResolvedValue({
                    data: null,
                    error: {
                        code: '55P03',
                        message: mode === 'generic-lock'
                            ? 'could not obtain lock'
                            : 'DEV_CLOUD_SIX_VERTEX_BUDGET_BUSY',
                    },
                });
            if (mode === 'recovered') {
                rpc.mockImplementationOnce(async () => ({
                    data: null, error: { code: '55P03', message: 'DEV_CLOUD_SIX_VERTEX_BUDGET_BUSY' },
                })).mockResolvedValue({ data: [row], error: null });
            }
            const store = createSupabaseVertexAiBudgetStore({ rpc });
            const reservation = withPaidStandardCapacityJob(
                { requestId: mode === 'different-run' ? 'another-run' : input.runId, jobKey: 'job', claimToken: 'test-claim' },
                async () => true,
                () => store.reserve(input),
                { NODE_ENV: 'production', K_SERVICE: 'analysis-paid-worker', ANALYSIS_WORKLOAD_ROLE: 'paid',
                    PAID_STANDARD_VERTEX_CAPACITY_MODE: 'expanded128', ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true' },
            );
            if (mode === 'recovered') {
                await expect(reservation).resolves.toMatchObject({ reservationKey: input.reservationKey });
            } else if (mode === 'exact') await expect(reservation).rejects.toBeInstanceOf(VertexAiBudgetCapacityPendingError);
            else await expect(reservation).rejects.toThrow(/^VERTEX_AI_BUDGET_RPC_FAILED:/);
            expect(rpc).toHaveBeenCalledTimes(mode === 'exact' || mode === 'recovered' ? 2 : 1);
            if (rpc.mock.calls.length === 2) expect(rpc.mock.calls[1]).toEqual(rpc.mock.calls[0]);
        },
    );
});
