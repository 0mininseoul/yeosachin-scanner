import { describe, expect, it, vi } from 'vitest';
import { AnalysisV2FreshAdmissionError } from '@/lib/services/analysis/fresh-plan-admission';
import { AnalysisV2TaskEnqueueError } from '@/lib/services/analysis/v2-tasks';
import {
    admitAndAdvanceEarlybirdFulfillment,
    advanceAdmittedEarlybirdFulfillment,
    createEarlybirdFulfillmentStore,
    earlybirdFulfillmentAdmissionHash,
    isEarlybirdAutomaticFulfillmentEnabled,
    recoverAndAdvanceEarlybirdFreshAdmissionProviderFailure,
    recoverEarlybirdFulfillments,
    type EarlybirdFulfillmentIdentity,
    type EarlybirdFulfillmentStore,
} from '../../../lib/services/earlybird/fulfillment-store';

const ORDER = '123e4567-e89b-42d3-a456-426614174001';
const PREFLIGHT = '223e4567-e89b-42d3-a456-426614174001';
const USER = '323e4567-e89b-42d3-a456-426614174001';
const CLAIM = '423e4567-e89b-42d3-a456-426614174001'; // gitleaks:allow
const REQUEST = '523e4567-e89b-42d3-a456-426614174001';
const REBOUND_PREFLIGHT = '623e4567-e89b-42d3-a456-426614174001';
const OTHER_ORDER = '723e4567-e89b-42d3-a456-426614174001';

function identity(
    overrides: Partial<EarlybirdFulfillmentIdentity> = {}
): EarlybirdFulfillmentIdentity {
    return {
        orderId: ORDER,
        status: 'admission_pending',
        preflightId: PREFLIGHT,
        userId: USER,
        planId: 'basic',
        requestId: null,
        ...overrides,
    };
}

function rpcResult(data: unknown, error: unknown = null) {
    return Promise.resolve({ data, error });
}

function store(
    overrides: Partial<EarlybirdFulfillmentStore> = {}
): EarlybirdFulfillmentStore {
    return {
        recoverSignedAdmissions: vi.fn(async () => {}),
        claimCapacity: vi.fn(async () => 'ready' as const),
        admit: vi.fn(async () => identity()),
        autoAdmitEligible: vi.fn(async () => []),
        listRecoverable: vi.fn(async () => [identity()]),
        claim: vi.fn(async () => ({
            claimed: true,
            status: 'admission_pending' as const,
            claimToken: CLAIM,
            fence: 1,
            attemptCount: 1,
        })),
        createOrReplayRequest: vi.fn(async () => ({
            orderId: ORDER,
            status: 'analysis_in_progress' as const,
            requestId: REQUEST,
            created: true,
            initialJobKey: 'coordinator:bootstrap' as const,
        })),
        markManualReview: vi.fn(async () => 'manual_review' as const),
        recoverSchemaFailed: vi.fn(async () => ({
            orderId: ORDER,
            status: 'admission_pending' as const,
            preflightId: PREFLIGHT,
        })),
        recoverFreshAdmissionProviderFailure: vi.fn(async () => identity({
            status: 'retryable_failure',
            preflightId: REBOUND_PREFLIGHT,
        })),
        reconcile: vi.fn(async () => ({
            scanned: 0,
            completed: 0,
            manualReview: 0,
            retryable: 0,
        })),
        ...overrides,
    };
}

describe('earlybird fulfillment store', () => {
    it('repeats the same admission once after PostgreSQL cancels the statement on timeout', async () => {
        const rpc = vi.fn()
            .mockImplementationOnce(() => rpcResult(null, {
                code: '57014', message: 'canceling statement due to statement timeout',
            }))
            .mockImplementationOnce(() => rpcResult([{
                order_id: ORDER, fulfillment_status: 'admission_pending',
                preflight_id: PREFLIGHT, user_id: USER, plan_id: 'plus', request_id: null,
            }]));
        const fulfillmentStore = createEarlybirdFulfillmentStore({ rpc, randomUuid: () => CLAIM });

        await expect(fulfillmentStore.admit(ORDER)).resolves.toEqual(identity({ planId: 'plus' }));
        expect(rpc.mock.calls).toEqual([
            ['admit_earlybird_fulfillment', { p_order_id: ORDER }],
            ['admit_earlybird_fulfillment', { p_order_id: ORDER }],
        ]);
    });

    it('does not repeat an admission cancelled by the caller', async () => {
        const rpc = vi.fn(() => rpcResult(null, {
            code: '57014', message: 'canceling statement due to user request',
        }));
        const fulfillmentStore = createEarlybirdFulfillmentStore({ rpc, randomUuid: () => CLAIM });

        await expect(fulfillmentStore.admit(ORDER)).rejects.toMatchObject({
            code: 'EARLYBIRD_FULFILLMENT_FAILED',
        });
        expect(rpc).toHaveBeenCalledTimes(1);
    });

    it('returns the existing retry outcome after a confirmed capacity claim timeout', async () => {
        const rpc = vi.fn()
            .mockImplementationOnce(() => rpcResult(null, {
                code: '57014', message: 'canceling statement due to statement timeout',
            }))
            .mockImplementationOnce(() => rpcResult('waiting'));
        const fulfillmentStore = createEarlybirdFulfillmentStore({ rpc, randomUuid: () => CLAIM });

        await expect(fulfillmentStore.claimCapacity(ORDER)).resolves.toBe('retry');
        expect(rpc).toHaveBeenCalledTimes(1);
        await expect(fulfillmentStore.claimCapacity(ORDER)).resolves.toBe('waiting');
        expect(rpc.mock.calls).toEqual([
            ['claim_paid_analysis_capacity_v1', { p_order_id: ORDER }],
            ['claim_paid_analysis_capacity_v1', { p_order_id: ORDER }],
        ]);
    });

    it('surfaces a different cancellation of the capacity claim without repeating it', async () => {
        const rpc = vi.fn(() => rpcResult(null, {
            code: '57014', message: 'canceling statement due to user request',
        }));
        const fulfillmentStore = createEarlybirdFulfillmentStore({ rpc, randomUuid: () => CLAIM });

        await expect(fulfillmentStore.claimCapacity(ORDER)).rejects.toMatchObject({
            code: 'EARLYBIRD_FULFILLMENT_FAILED',
        });
        expect(rpc).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['waiting', 'wait_for_capacity'],
        ['ineligible', 'no_longer_eligible'],
        ['retry', 'retry_handoff'],
    ] as const)('keeps a %s payment out of fresh admission and billing', async (capacity, action) => {
        const orderStore = store({ claimCapacity: vi.fn(async () => capacity) });
        const deps = {
            store: orderStore, rebindExpiredPaidPreflight: vi.fn(), reserveFreshAdmission: vi.fn(),
            enqueueFreshAdmission: vi.fn(), markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(), dispatchAnalysisJob: vi.fn(),
        };
        const advanced = await advanceAdmittedEarlybirdFulfillment(identity(), deps);
        expect(advanced.nextAction).toBe(action);
        expect(deps.reserveFreshAdmission).not.toHaveBeenCalled();
        expect(orderStore.claim).not.toHaveBeenCalled();
        expect(deps.enqueueFreshAdmission).not.toHaveBeenCalled();
    });

    it.each([
        ['waiting', 'wait_for_capacity'],
        ['resumed', 'monitor_analysis'],
    ] as const)('uses the shared narrative queue for a linked order when %s', async (state, action) => {
        const orderStore = store({ resumePaidNarrative: vi.fn().mockResolvedValue(state) });
        const deps = {
            store: orderStore, rebindExpiredPaidPreflight: vi.fn(), reserveFreshAdmission: vi.fn(),
            enqueueFreshAdmission: vi.fn(), markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(), dispatchAnalysisJob: vi.fn(),
        };
        const linked = { ...identity(), requestId: REQUEST };
        const advanced = await advanceAdmittedEarlybirdFulfillment(linked, deps);
        expect(advanced.nextAction).toBe(action);
        expect(orderStore.claimCapacity).not.toHaveBeenCalled();
        expect(deps.reserveFreshAdmission).not.toHaveBeenCalled();
        if (state === 'resumed') {
            expect(deps.dispatchAnalysisJob).toHaveBeenCalledExactlyOnceWith(REQUEST, 'track:narratives:batch:0');
        } else {
            expect(deps.dispatchAnalysisJob).not.toHaveBeenCalled();
        }
    });

    it('preserves a safe admission boundary diagnostic without the RPC message', async () => {
        const secret = 'Bearer service-role-secret-do-not-print';
        const orderStore = store({
            admit: vi.fn(async () => {
                throw new Error(`RPC failed: ${secret}`);
            }),
        });

        await expect(admitAndAdvanceEarlybirdFulfillment(ORDER, {
            store: orderStore,
            rebindExpiredPaidPreflight: vi.fn(),
            reserveFreshAdmission: vi.fn(),
            enqueueFreshAdmission: vi.fn(),
            markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(),
            dispatchAnalysisJob: vi.fn(),
        })).rejects.toMatchObject({
            stage: 'admit',
            category: 'persistence',
            code: 'EARLYBIRD_FULFILLMENT_FAILED',
        });
        await expect(admitAndAdvanceEarlybirdFulfillment(ORDER, {
            store: orderStore,
            rebindExpiredPaidPreflight: vi.fn(),
            reserveFreshAdmission: vi.fn(),
            enqueueFreshAdmission: vi.fn(),
            markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(),
            dispatchAnalysisJob: vi.fn(),
        })).rejects.not.toThrow(secret);
    });

    it('parses only the bounded fresh-admission provider recovery identity', async () => {
        const rpc = vi.fn((name: string, params: Record<string, unknown>) => {
            expect(name).toBe(
                'recover_earlybird_fresh_admission_provider_failure'
            );
            expect(params).toEqual({ p_order_id: ORDER });
            return rpcResult([{
                order_id: ORDER,
                fulfillment_status: 'retryable_failure',
                preflight_id: REBOUND_PREFLIGHT,
                user_id: USER,
                plan_id: 'basic',
                request_id: null,
            }]);
        });
        const fulfillmentStore = createEarlybirdFulfillmentStore({
            rpc,
            randomUuid: () => CLAIM,
        });

        await expect(
            fulfillmentStore.recoverFreshAdmissionProviderFailure(ORDER)
        ).resolves.toEqual(identity({
            status: 'retryable_failure',
            preflightId: REBOUND_PREFLIGHT,
        }));
    });

    it.each([
        'analysis_in_progress',
        'completed',
    ] as const)(
        'accepts an idempotent %s recovery replay with its existing request',
        async fulfillmentStatus => {
            const rpc = vi.fn(() => rpcResult([{
                order_id: ORDER,
                fulfillment_status: fulfillmentStatus,
                preflight_id: REBOUND_PREFLIGHT,
                user_id: USER,
                plan_id: 'basic',
                request_id: REQUEST,
            }]));
            const fulfillmentStore = createEarlybirdFulfillmentStore({
                rpc,
                randomUuid: () => CLAIM,
            });

            await expect(
                fulfillmentStore.recoverFreshAdmissionProviderFailure(ORDER)
            ).resolves.toEqual(identity({
                status: fulfillmentStatus,
                preflightId: REBOUND_PREFLIGHT,
                requestId: REQUEST,
            }));
        }
    );

    it('advances the rebound preflight without trying normal manual-review admission', async () => {
        const orderStore = store();
        const recover = vi.mocked(
            orderStore.recoverFreshAdmissionProviderFailure
        );
        const reserveFreshAdmission = vi.fn(async (
            _client: unknown,
            input: { preflightId: string }
        ) => {
            expect(input.preflightId).toBe(REBOUND_PREFLIGHT);
            return {
                state: 'pending' as const,
                shouldEnqueue: false,
                generation: 1,
                dispatchGeneration: 0,
                dispatchToken: null,
            };
        });

        await expect(
            recoverAndAdvanceEarlybirdFreshAdmissionProviderFailure(ORDER, {
                store: orderStore,
                rebindExpiredPaidPreflight: vi.fn(),
                reserveFreshAdmission,
                enqueueFreshAdmission: vi.fn(),
                markFreshAdmissionDispatched: vi.fn(),
                releaseFreshAdmissionDispatch: vi.fn(),
                dispatchAnalysisJob: vi.fn(),
            })
        ).resolves.toEqual({
            orderId: ORDER,
            status: 'admission_pending',
            requestId: null,
            nextAction: 'wait_for_fresh_admission',
        });
        expect(recover).toHaveBeenCalledWith(ORDER);
        expect(orderStore.admit).not.toHaveBeenCalled();
    });

    it('opens automatic fulfillment only for the exact true flag', () => {
        expect(isEarlybirdAutomaticFulfillmentEnabled({})).toBe(false);
        expect(isEarlybirdAutomaticFulfillmentEnabled({
            EARLYBIRD_AUTOMATIC_FULFILLMENT_ENABLED: 'TRUE',
        })).toBe(false);
        expect(isEarlybirdAutomaticFulfillmentEnabled({
            EARLYBIRD_AUTOMATIC_FULFILLMENT_ENABLED: 'true',
        })).toBe(true);
    });

    it('admits only opaque identities selected by the bounded automatic RPC', async () => {
        const rpc = vi.fn((name: string, params: Record<string, unknown>) => {
            expect(name).toBe('auto_admit_eligible_earlybird_fulfillments');
            expect(params).toEqual({ p_limit: 7 });
            return rpcResult([{
                order_id: ORDER,
                fulfillment_status: 'admission_pending',
                preflight_id: PREFLIGHT,
                user_id: USER,
                plan_id: 'basic',
                request_id: null,
            }]);
        });
        const fulfillmentStore = createEarlybirdFulfillmentStore({
            rpc,
            randomUuid: () => CLAIM,
        });

        await expect(fulfillmentStore.autoAdmitEligible(7)).resolves.toEqual([
            identity(),
        ]);
    });

    it('parses strict service-role RPC rows and never accepts extra buyer data', async () => {
        const rpc = vi.fn((name: string) => {
            if (name === 'admit_earlybird_fulfillment') {
                return rpcResult([{
                    order_id: ORDER,
                    fulfillment_status: 'admission_pending',
                    preflight_id: PREFLIGHT,
                    user_id: USER,
                    plan_id: 'basic',
                    request_id: null,
                }]);
            }
            if (name === 'list_recoverable_earlybird_fulfillments') {
                return rpcResult([]);
            }
            throw new Error(`unexpected ${name}`);
        });
        const fulfillmentStore = createEarlybirdFulfillmentStore({
            rpc,
            randomUuid: () => CLAIM,
        });
        await expect(fulfillmentStore.admit(ORDER)).resolves.toEqual(
            identity()
        );
        expect(rpc).toHaveBeenCalledWith('admit_earlybird_fulfillment', {
            p_order_id: ORDER,
        });

        const leaking = createEarlybirdFulfillmentStore({
            rpc: () => rpcResult([{
                order_id: ORDER,
                fulfillment_status: 'admission_pending',
                preflight_id: PREFLIGHT,
                user_id: USER,
                plan_id: 'basic',
                request_id: null,
                buyer_email: 'private@example.com',
            }]),
            randomUuid: () => CLAIM,
        });
        await expect(leaking.admit(ORDER)).rejects.toThrow(
            'EARLYBIRD_FULFILLMENT_PERSISTENCE_ERROR'
        );

        const rpcFailure = createEarlybirdFulfillmentStore({
            rpc: () => rpcResult(null, {
                code: 'P0001',
                message: 'EARLYBIRD_FULFILLMENT_PAYMENT_INVALID',
            }),
            randomUuid: () => CLAIM,
        });
        await expect(rpcFailure.admit(ORDER)).rejects.toMatchObject({
            code: 'EARLYBIRD_FULFILLMENT_PAYMENT_INVALID',
        });
    });

    it('derives one opaque admission identity without buyer or Instagram data', () => {
        expect(earlybirdFulfillmentAdmissionHash(ORDER)).toBe(
            '4f83b4613965a320bca79bb11a504ce5ebc79c1a80b2d97d4b3de82c4c8c4162'
        );
        expect(earlybirdFulfillmentAdmissionHash(ORDER)).not.toContain(
            'sample'
        );
    });

    it('queues fresh admission but does not claim or create analysis while it is pending', async () => {
        const fulfillmentStore = store();
        const enqueueFreshAdmission = vi.fn(async () => 'enqueued' as const);
        const markFreshAdmissionDispatched = vi.fn(async () => 'marked' as const);
        const emitOperationalEvent = vi.fn();
        const result = await advanceAdmittedEarlybirdFulfillment(identity(), {
            store: fulfillmentStore,
            rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
            reserveFreshAdmission: vi.fn(async () => ({
                state: 'pending' as const,
                shouldEnqueue: true,
                generation: 2,
                dispatchGeneration: 1,
                dispatchToken: CLAIM,
            })),
            enqueueFreshAdmission,
            markFreshAdmissionDispatched,
            releaseFreshAdmissionDispatch: vi.fn(),
            dispatchAnalysisJob: vi.fn(),
            emitOperationalEvent,
        });

        expect(result).toEqual({
            orderId: ORDER,
            status: 'admission_pending',
            requestId: null,
            nextAction: 'wait_for_fresh_admission',
        });
        expect(enqueueFreshAdmission).toHaveBeenCalledWith(
            PREFLIGHT,
            2,
            1,
            CLAIM
        );
        expect(markFreshAdmissionDispatched).toHaveBeenCalledWith(
            expect.anything(),
            {
                preflightId: PREFLIGHT,
                userId: USER,
                generation: 2,
                dispatchGeneration: 1,
                dispatchToken: CLAIM,
            }
        );
        expect(fulfillmentStore.claim).not.toHaveBeenCalled();
        expect(emitOperationalEvent).toHaveBeenCalledWith({
            event: 'analysis_v2.fresh_admission_enqueued',
            severity: 'info',
            fields: {
                user_id: USER,
                preflight_id: PREFLIGHT,
                order_id: ORDER,
                plan_id: 'basic',
                operation: 'fresh_admission',
                disposition: 'enqueued',
            },
        });
    });

    it('labels a reserve failure before any claim or request boundary', async () => {
        const secret = 'reserve-rpc-secret';
        const orderStore = store();
        const failure = await advanceAdmittedEarlybirdFulfillment(
            identity(),
            {
                store: orderStore,
                rebindExpiredPaidPreflight: vi.fn(),
                reserveFreshAdmission: vi.fn(async () => {
                    throw new Error(
                        `ANALYSIS_V2_FRESH_ADMISSION_ERROR: ${secret}`
                    );
                }),
                enqueueFreshAdmission: vi.fn(),
                markFreshAdmissionDispatched: vi.fn(),
                releaseFreshAdmissionDispatch: vi.fn(),
                dispatchAnalysisJob: vi.fn(),
            }
        ).catch(error => error);

        expect(failure).toMatchObject({
            stage: 'reserve',
            category: 'persistence',
            code: 'ANALYSIS_V2_FRESH_ADMISSION_ERROR',
        });
        expect((failure as Error).message).not.toContain(secret);
        expect(orderStore.claim).not.toHaveBeenCalled();
        expect(orderStore.createOrReplayRequest).not.toHaveBeenCalled();
    });

    it('retains an admission fence after enqueue refusal for deterministic recovery', async () => {
        const secret = 'cloud-task-secret';
        const orderStore = store();
        const releaseFreshAdmissionDispatch = vi.fn(async () => 'released' as const);
        const failure = await advanceAdmittedEarlybirdFulfillment(
            identity(),
            {
                store: orderStore,
                rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
                reserveFreshAdmission: vi.fn(async () => ({
                    state: 'pending' as const,
                    shouldEnqueue: true,
                    generation: 1,
                    dispatchGeneration: 1,
                    dispatchToken: CLAIM,
                })),
                enqueueFreshAdmission: vi.fn(async () => {
                    const error = new AnalysisV2TaskEnqueueError('terminal');
                    error.cause = new Error(secret);
                    throw error;
                }),
                markFreshAdmissionDispatched: vi.fn(),
                releaseFreshAdmissionDispatch,
                dispatchAnalysisJob: vi.fn(),
            }
        ).catch(error => error);

        expect(failure).toMatchObject({
            stage: 'enqueue',
            category: 'transport',
            code: 'ANALYSIS_V2_TASKS_ENQUEUE_ERROR',
        });
        expect((failure as Error).message).not.toContain(secret);
        expect(releaseFreshAdmissionDispatch).not.toHaveBeenCalled();
        expect(orderStore.claim).not.toHaveBeenCalled();
    });

    it('retains an ambiguous fresh-admission reservation for deterministic recovery', async () => {
        const orderStore = store();
        const releaseFreshAdmissionDispatch = vi.fn(async () => 'released' as const);
        const enqueueFreshAdmission = vi.fn(async () => {
            const error = new AnalysisV2TaskEnqueueError('replayable');
            error.cause = new Error('response lost after create');
            throw error;
        });
        const failure = await advanceAdmittedEarlybirdFulfillment(
            identity(),
            {
                store: orderStore,
                rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
                reserveFreshAdmission: vi.fn(async () => ({
                    state: 'pending' as const,
                    shouldEnqueue: true,
                    generation: 1,
                    dispatchGeneration: 1,
                    dispatchToken: CLAIM,
                })),
                enqueueFreshAdmission,
                markFreshAdmissionDispatched: vi.fn(),
                releaseFreshAdmissionDispatch,
                dispatchAnalysisJob: vi.fn(),
            },
        ).catch(error => error);

        expect(failure).toMatchObject({ stage: 'enqueue', category: 'transport' });
        expect(releaseFreshAdmissionDispatch).not.toHaveBeenCalled();
        expect(orderStore.claim).not.toHaveBeenCalled();
    });

    it('retains the fresh-admission reservation when the dispatch mark response is ambiguous', async () => {
        const orderStore = store();
        const releaseFreshAdmissionDispatch = vi.fn(async () => 'released' as const);
        const markFreshAdmissionDispatched = vi.fn(async () => {
            throw new Error('dispatch mark response lost');
        });
        const failure = await advanceAdmittedEarlybirdFulfillment(
            identity(),
            {
                store: orderStore,
                rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
                reserveFreshAdmission: vi.fn(async () => ({
                    state: 'pending' as const,
                    shouldEnqueue: true,
                    generation: 1,
                    dispatchGeneration: 1,
                    dispatchToken: CLAIM,
                })),
                enqueueFreshAdmission: vi.fn(async () => 'enqueued'),
                markFreshAdmissionDispatched,
                releaseFreshAdmissionDispatch,
                dispatchAnalysisJob: vi.fn(),
            },
        ).catch(error => error);

        expect(failure).toMatchObject({ stage: 'dispatch_mark', category: 'persistence' });
        expect(releaseFreshAdmissionDispatch).not.toHaveBeenCalled();
    });

    it('preserves the enqueue error without releasing an accepted-work fence', async () => {
        const enqueueError = new AnalysisV2TaskEnqueueError('terminal');
        const orderStore = store();
        const releaseFreshAdmissionDispatch = vi.fn(async () => 'released' as const);
        const failure = await advanceAdmittedEarlybirdFulfillment(
            identity(),
            {
                store: orderStore,
                rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
                reserveFreshAdmission: vi.fn(async () => ({
                    state: 'pending' as const,
                    shouldEnqueue: true,
                    generation: 1,
                    dispatchGeneration: 1,
                    dispatchToken: CLAIM,
                })),
                enqueueFreshAdmission: vi.fn(async () => {
                    throw enqueueError;
                }),
                markFreshAdmissionDispatched: vi.fn(),
                releaseFreshAdmissionDispatch,
                dispatchAnalysisJob: vi.fn(),
            }
        ).catch(error => error);

        expect(failure).toMatchObject({
            stage: 'enqueue',
            category: 'transport',
            code: 'ANALYSIS_V2_TASKS_ENQUEUE_ERROR',
        });
        expect(releaseFreshAdmissionDispatch).not.toHaveBeenCalled();
        expect(failure.cause).toBe(enqueueError);
    });

    it('claims only after fresh admission and creates before dispatching one request', async () => {
        const orderStore = store();
        const sequence: string[] = [];
        orderStore.claim = vi.fn(async () => {
            sequence.push('claim');
            return {
                claimed: true,
                status: 'admission_pending' as const,
                claimToken: CLAIM,
                fence: 1,
                attemptCount: 1,
            };
        });
        orderStore.createOrReplayRequest = vi.fn(async () => {
            sequence.push('create');
            return {
                orderId: ORDER,
                status: 'analysis_in_progress' as const,
                requestId: REQUEST,
                created: true,
                initialJobKey: 'coordinator:bootstrap' as const,
            };
        });
        const dispatchAnalysisJob = vi.fn(async () => {
            sequence.push('dispatch');
            return 'enqueued' as const;
        });
        const emitOperationalEvent = vi.fn();

        await expect(advanceAdmittedEarlybirdFulfillment(identity(), {
            store: orderStore,
            rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
            reserveFreshAdmission: vi.fn(async () => ({
                state: 'ready' as const,
                generation: 2,
                selectedPlanAllowed: true,
                admissionToken: CLAIM,
                snapshot: {
                    followersCount: 120,
                    followingCount: 140,
                    capacityRequiredPlanId: 'basic' as const,
                    requiredPlanId: 'basic' as const,
                    selectedPlanId: 'basic' as const,
                    plans: [],
                    pricingVersion: 'deferred',
                    refreshedAt: '2026-07-24T00:00:00.000Z',
                },
            })),
            enqueueFreshAdmission: vi.fn(),
            markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(),
            dispatchAnalysisJob,
            emitOperationalEvent,
        })).resolves.toEqual({
            orderId: ORDER,
            status: 'analysis_in_progress',
            requestId: REQUEST,
            nextAction: 'monitor_analysis',
        });
        expect(sequence).toEqual(['claim', 'create', 'dispatch']);
        expect(dispatchAnalysisJob).toHaveBeenCalledWith(
            REQUEST,
            'coordinator:bootstrap'
        );
        expect(emitOperationalEvent).toHaveBeenCalledWith({
            event: 'analysis_v2.request_queued',
            severity: 'info',
            fields: {
                user_id: USER,
                preflight_id: PREFLIGHT,
                order_id: ORDER,
                analysis_request_id: REQUEST,
                job_key: 'coordinator:bootstrap',
                plan_id: 'basic',
                operation: 'enqueue',
                disposition: 'enqueued',
            },
        });
    });

    it('waits for a fresh admission when create loses only the freshness race', async () => {
        const orderStore = store({
            createOrReplayRequest: vi.fn(async () => ({
                orderId: ORDER,
                status: 'retryable_failure' as const,
                requestId: null,
                created: false,
                initialJobKey: null,
            })),
        });
        const dispatchAnalysisJob = vi.fn();

        await expect(advanceAdmittedEarlybirdFulfillment(identity(), {
            store: orderStore,
            rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
            reserveFreshAdmission: vi.fn(async () => ({
                state: 'ready' as const,
                generation: 2,
                selectedPlanAllowed: true,
                admissionToken: CLAIM,
                snapshot: {
                    followersCount: 120,
                    followingCount: 140,
                    capacityRequiredPlanId: 'basic' as const,
                    requiredPlanId: 'basic' as const,
                    selectedPlanId: 'basic' as const,
                    plans: [],
                    pricingVersion: 'deferred',
                    refreshedAt: '2026-07-31T00:00:00.000Z',
                },
            })),
            enqueueFreshAdmission: vi.fn(),
            markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(),
            dispatchAnalysisJob,
        })).resolves.toEqual({
            orderId: ORDER,
            status: 'retryable_failure',
            requestId: null,
            nextAction: 'wait_for_fresh_admission',
        });
        expect(orderStore.markManualReview).not.toHaveBeenCalled();
        expect(dispatchAnalysisJob).not.toHaveBeenCalled();
    });

    it('sends blocked or newly ineligible paid work to manual review', async () => {
        const orderStore = store();
        await expect(advanceAdmittedEarlybirdFulfillment(identity(), {
            store: orderStore,
            rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
            reserveFreshAdmission: vi.fn(async () => ({
                state: 'blocked' as const,
                generation: 2,
                errorCode: 'ANALYSIS_V2_TARGET_PRIVATE' as const,
                snapshot: null,
            })),
            enqueueFreshAdmission: vi.fn(),
            markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(),
            dispatchAnalysisJob: vi.fn(),
        })).resolves.toMatchObject({
            status: 'manual_review',
            nextAction: 'manual_review',
        });
        expect(orderStore.markManualReview).toHaveBeenCalledWith(
            ORDER,
            'TARGET_UNAVAILABLE'
        );
        expect(orderStore.claim).not.toHaveBeenCalled();
    });

    it('names the failure when an advance throws instead of only counting it', async () => {
        // A swallowed advance used to surface as nothing but a non-zero `failed`,
        // which the recovery route turns into a bare 500. A paid order then retries
        // for hours with no signal saying why.
        const orderStore = {
            recoverSignedAdmissions: vi.fn().mockResolvedValue(undefined),
            listRecoverable: vi.fn().mockResolvedValue([identity()]),
            reconcile: vi.fn().mockResolvedValue({ completed: 0, manualReview: 0 }),
            autoAdmitEligible: vi.fn().mockResolvedValue([]),
        } as unknown as EarlybirdFulfillmentStore;
        const emitOperationalEvent = vi.fn();
        const failure = Object.assign(
            new Error('EARLYBIRD_FULFILLMENT_SNAPSHOT_CONFLICT'),
            { code: 'EARLYBIRD_FULFILLMENT_SNAPSHOT_CONFLICT' }
        );

        await expect(recoverEarlybirdFulfillments({
            store: orderStore,
            advance: vi.fn().mockRejectedValue(failure),
            automaticFulfillmentEnabled: false,
            emitOperationalEvent,
        })).resolves.toMatchObject({ scanned: 1, advanced: 0, failed: 1 });

        expect(emitOperationalEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                event: 'earlybird.advance_failed',
                severity: 'error',
                fields: expect.objectContaining({
                    order_id: ORDER,
                    error_code: 'EARLYBIRD_FULFILLMENT_SNAPSHOT_CONFLICT',
                    disposition: 'failure',
                }),
            })
        );
    });

    it('still names a failure that carries no error code', async () => {
        const orderStore = {
            recoverSignedAdmissions: vi.fn().mockResolvedValue(undefined),
            listRecoverable: vi.fn().mockResolvedValue([identity()]),
            reconcile: vi.fn().mockResolvedValue({ completed: 0, manualReview: 0 }),
            autoAdmitEligible: vi.fn().mockResolvedValue([]),
        } as unknown as EarlybirdFulfillmentStore;
        const emitOperationalEvent = vi.fn();

        await recoverEarlybirdFulfillments({
            store: orderStore,
            advance: vi.fn().mockRejectedValue(new Error('boom')),
            automaticFulfillmentEnabled: false,
            emitOperationalEvent,
        });

        expect(emitOperationalEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                fields: expect.objectContaining({ error_code: 'boom' }),
            })
        );
    });

    it('recovery reconciles and advances admitted rows without calling operator admission', async () => {
        const orderStore = store();
        const advance = vi.fn(async () => ({
            orderId: ORDER,
            status: 'admission_pending' as const,
            requestId: null,
            nextAction: 'wait_for_fresh_admission' as const,
        }));
        await expect(recoverEarlybirdFulfillments({
            store: orderStore,
            advance,
            limit: 20,
            concurrency: 2,
            automaticFulfillmentEnabled: false,
        })).resolves.toEqual({
            reconciled: {
                scanned: 0,
                completed: 0,
                manualReview: 0,
                retryable: 0,
            },
            scanned: 1,
            advanced: 1,
            failed: 0,
        });
        expect(orderStore.listRecoverable).toHaveBeenCalledWith(20);
        expect(orderStore.admit).not.toHaveBeenCalled();
        expect(orderStore.autoAdmitEligible).not.toHaveBeenCalled();
    });

    it('recovery admits bounded confirmed paid work only when automatic fulfillment is enabled', async () => {
        const orderStore = store({
            autoAdmitEligible: vi.fn(async () => [identity()]),
            listRecoverable: vi.fn(async () => [identity()]),
        });
        const advance = vi.fn(async () => ({
            orderId: ORDER,
            status: 'admission_pending' as const,
            requestId: null,
            nextAction: 'wait_for_fresh_admission' as const,
        }));

        await recoverEarlybirdFulfillments({
            store: orderStore,
            advance,
            limit: 7,
            automaticFulfillmentEnabled: true,
        });

        expect(orderStore.autoAdmitEligible).toHaveBeenCalledWith(7);
        expect(orderStore.admit).not.toHaveBeenCalled();
        expect(advance).toHaveBeenCalledWith(identity());
    });

    it('rebinds an expired paid preflight during recovery and drives the replacement', async () => {
        const orderStore = store();
        const rebindExpiredPaidPreflight = vi.fn(async () => REBOUND_PREFLIGHT);
        const dispatchAnalysisJob = vi.fn(async () => 'enqueued' as const);
        const emitOperationalEvent = vi.fn();
        const reserveFreshAdmission = vi.fn(async (
            _client: unknown,
            input: { preflightId: string }
        ) => {
            if (input.preflightId !== REBOUND_PREFLIGHT) {
                throw new AnalysisV2FreshAdmissionError(
                    'ANALYSIS_V2_PREFLIGHT_EXPIRED'
                );
            }
            return {
                state: 'ready' as const,
                generation: 1,
                selectedPlanAllowed: true,
                admissionToken: CLAIM,
                snapshot: {
                    followersCount: 120,
                    followingCount: 140,
                    capacityRequiredPlanId: 'basic' as const,
                    requiredPlanId: 'basic' as const,
                    selectedPlanId: 'basic' as const,
                    plans: [],
                    pricingVersion: 'deferred',
                    refreshedAt: '2026-07-31T00:00:00.000Z',
                },
            };
        });

        await expect(recoverEarlybirdFulfillments({
            store: orderStore,
            advance: row => advanceAdmittedEarlybirdFulfillment(row, {
                store: orderStore,
                rebindExpiredPaidPreflight,
                reserveFreshAdmission,
                enqueueFreshAdmission: vi.fn(),
                markFreshAdmissionDispatched: vi.fn(),
                releaseFreshAdmissionDispatch: vi.fn(),
                dispatchAnalysisJob,
                emitOperationalEvent,
            }),
            automaticFulfillmentEnabled: false,
        })).resolves.toMatchObject({
            scanned: 1,
            advanced: 1,
            failed: 0,
        });

        expect(rebindExpiredPaidPreflight).toHaveBeenCalledWith(ORDER);
        expect(reserveFreshAdmission).toHaveBeenCalledTimes(2);
        expect(reserveFreshAdmission.mock.calls[0][1]).toMatchObject({
            preflightId: PREFLIGHT,
        });
        expect(reserveFreshAdmission.mock.calls[1][1]).toMatchObject({
            preflightId: REBOUND_PREFLIGHT,
        });
        expect(dispatchAnalysisJob).toHaveBeenCalledWith(
            REQUEST,
            'coordinator:bootstrap'
        );
        expect(emitOperationalEvent).toHaveBeenCalledWith({
            event: 'earlybird.paid_preflight_rebound',
            severity: 'warn',
            fields: {
                user_id: USER,
                preflight_id: REBOUND_PREFLIGHT,
                order_id: ORDER,
                plan_id: 'basic',
                operation: 'fresh_admission',
                disposition: 'retry',
            },
        });
        // The replacement preflight, not the retired one, is what the queued
        // analysis is reported against.
        expect(emitOperationalEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                event: 'analysis_v2.request_queued',
                fields: expect.objectContaining({
                    preflight_id: REBOUND_PREFLIGHT,
                }),
            })
        );
    });

    it('keeps draining the sweep when one row cannot be rebound', async () => {
        const strandedIdentity = identity({ orderId: OTHER_ORDER });
        const orderStore = store({
            listRecoverable: vi.fn(async () => [strandedIdentity, identity()]),
        });
        const rebindExpiredPaidPreflight = vi.fn(async (orderId: string) => {
            if (orderId === OTHER_ORDER) {
                throw new Error('EARLYBIRD_FULFILLMENT_PERSISTENCE_ERROR');
            }
            return PREFLIGHT;
        });
        const reserveFreshAdmission = vi.fn(async () => {
            throw new AnalysisV2FreshAdmissionError(
                'ANALYSIS_V2_PREFLIGHT_EXPIRED'
            );
        });

        await expect(recoverEarlybirdFulfillments({
            store: orderStore,
            advance: row => advanceAdmittedEarlybirdFulfillment(row, {
                store: orderStore,
                rebindExpiredPaidPreflight,
                reserveFreshAdmission: row.orderId === OTHER_ORDER
                    ? reserveFreshAdmission
                    : vi.fn(async () => ({
                        state: 'pending' as const,
                        shouldEnqueue: false,
                        generation: 1,
                        dispatchGeneration: 0,
                        dispatchToken: null,
                    })),
                enqueueFreshAdmission: vi.fn(),
                markFreshAdmissionDispatched: vi.fn(),
                releaseFreshAdmissionDispatch: vi.fn(),
                dispatchAnalysisJob: vi.fn(),
            }),
            concurrency: 1,
            automaticFulfillmentEnabled: false,
        })).resolves.toMatchObject({
            scanned: 2,
            advanced: 1,
            failed: 1,
        });

        expect(rebindExpiredPaidPreflight).toHaveBeenCalledWith(OTHER_ORDER);
        expect(rebindExpiredPaidPreflight).toHaveBeenCalledTimes(1);
    });

    it('surfaces the original expiry, not the rebind refusal, when nothing is rebound', async () => {
        const orderStore = store();
        await expect(advanceAdmittedEarlybirdFulfillment(identity(), {
            store: orderStore,
            // The database returns the preflight the order already points at
            // whenever it refuses to rebind, including past the retry cap.
            rebindExpiredPaidPreflight: vi.fn(async () => PREFLIGHT),
            reserveFreshAdmission: vi.fn(async () => {
                throw new AnalysisV2FreshAdmissionError(
                    'ANALYSIS_V2_PREFLIGHT_EXPIRED'
                );
            }),
            enqueueFreshAdmission: vi.fn(),
            markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(),
            dispatchAnalysisJob: vi.fn(),
        })).rejects.toThrow('ANALYSIS_V2_PREFLIGHT_EXPIRED');
        expect(orderStore.claim).not.toHaveBeenCalled();
    });

    it('does not rebind an admission that failed for any other reason', async () => {
        const rebindExpiredPaidPreflight = vi.fn(async () => REBOUND_PREFLIGHT);
        await expect(advanceAdmittedEarlybirdFulfillment(identity(), {
            store: store(),
            rebindExpiredPaidPreflight,
            reserveFreshAdmission: vi.fn(async () => {
                throw new AnalysisV2FreshAdmissionError(
                    'ANALYSIS_V2_PREFLIGHT_NOT_FOUND'
                );
            }),
            enqueueFreshAdmission: vi.fn(),
            markFreshAdmissionDispatched: vi.fn(),
            releaseFreshAdmissionDispatch: vi.fn(),
            dispatchAnalysisJob: vi.fn(),
        })).rejects.toThrow('ANALYSIS_V2_PREFLIGHT_NOT_FOUND');
        expect(rebindExpiredPaidPreflight).not.toHaveBeenCalled();
    });
});
