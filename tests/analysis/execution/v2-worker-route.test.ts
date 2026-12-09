import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    AnalysisV2JobDispatchNotReadyError,
    AnalysisV2JobFenceError,
    AnalysisV2JobLeaseBusyError,
} from '../../../lib/services/analysis/v2-job-store';

const mocks = vi.hoisted(() => ({
    config: vi.fn(),
    getApprovedDevLiveDelivery: vi.fn(),
    verify: vi.fn(),
    available: vi.fn(),
    process: vi.fn(),
    processFresh: vi.fn(),
    settleBlockedFresh: vi.fn(),
    commerceRpc: vi.fn(),
    listRecoverable: vi.fn(),
    advance: vi.fn(),
    emit: vi.fn(),
    observeRoute: vi.fn((
        _request: Request,
        _route: string,
        operation: (context: Record<string, unknown>) => Promise<Response>,
    ) => operation({
        request_id: '423e4567-e89b-42d3-a456-426614174001',
        trace_id: null,
        route: '/api/analysis/v2/worker',
        method: 'POST',
    })),
}));

vi.mock('@/lib/services/dev-ui/live-analysis', () => ({
    getApprovedDevLiveDelivery: mocks.getApprovedDevLiveDelivery,
}));
vi.mock('@/lib/services/dev-ui/live-budget', () => ({
    withDevLiveProviderApproval: <T>(approval: unknown, operation: () => T): T => (
        approvalScope.run(approval, operation)
    ),
}));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: mocks.commerceRpc } }));
vi.mock('@/lib/services/earlybird/fulfillment-store', () => ({
    earlybirdFulfillmentStore: { listRecoverable: mocks.listRecoverable },
    advanceAdmittedEarlybirdFulfillment: mocks.advance,
    handoffReadySignedPaidFulfillment: vi.fn(),
}));
vi.mock('@/lib/observability/request', () => ({ observeRoute: mocks.observeRoute }));
vi.mock('@/lib/observability/server', () => ({
    operationalLogger: { emit: mocks.emit },
}));

vi.mock('@/lib/services/analysis/v2-tasks', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../lib/services/analysis/v2-tasks')>();
    return {
        ...actual,
        getAnalysisV2TasksConfig: mocks.config,
        verifyAnalysisV2TaskAuthorization: mocks.verify,
    };
});
vi.mock('@/lib/services/analysis/v2-execution-gate', () => ({
    isAnalysisV2WorkerAvailable: mocks.available,
}));
vi.mock('@/lib/services/analysis/v2-worker', () => ({
    processAnalysisV2TaskDelivery: mocks.process,
}));
vi.mock('@/lib/services/analysis/fresh-plan-admission', () => ({
    processAnalysisV2FreshAdmission: mocks.processFresh,
}));
vi.mock('@/lib/services/analysis/fresh-admission-worker-runtime', () => ({
    settleBlockedFreshAdmission: mocks.settleBlockedFresh,
}));

import {
    maxDuration,
    POST,
} from '@/app/api/analysis/v2/worker/route';
import { ANALYSIS_V2_WORKER_HANDLER_WINDOW_MS } from '@/lib/services/analysis/v2-worker-task-contract';

const config = {
    project: 'example-project',
    location: 'asia-northeast3',
    queue: 'analysis-v2',
    targetUrl: 'https://worker.example.com/api/analysis/v2/worker',
    oidcAudience: 'https://worker.example.com',
    serviceAccountEmail: 'analysis-task@example-project.iam.gserviceaccount.com',
};
const payload = {
    requestId: '123e4567-e89b-42d3-a456-426614174000',
    jobKey: 'coordinator:bootstrap',
    generation: 1,
    reservationToken: '223e4567-e89b-42d3-a456-426614174000', // gitleaks:allow -- UUID fixture
};
const freshAdmissionPayload = {
    preflightId: payload.requestId,
    kind: 'fresh_admission' as const,
    workloadRole: 'paid' as const,
    generation: 3,
    dispatchGeneration: 2,
    dispatchToken: '323e4567-e89b-42d3-a456-426614174000',
};
const finalizerPayload = { ...payload, jobKey: 'coordinator:finalize', workloadRole: 'paid' as const };
const approvalScope = new AsyncLocalStorage<unknown>();

function request(
    body: unknown = payload,
    authorization = 'Bearer signed',
    workerContractHeader?: string,
) {
    return new Request('https://worker.example.com/api/analysis/v2/worker', {
        method: 'POST',
        headers: {
            authorization,
            'Content-Type': 'application/json',
            ...(workerContractHeader === undefined
                ? {}
                : { 'X-Analysis-V2-Worker-Contract': workerContractHeader }),
        },
        body: JSON.stringify(body),
    });
}

describe('analysis V2 worker route', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        vi.useRealTimers();
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.config.mockReturnValue(config);
        mocks.getApprovedDevLiveDelivery.mockResolvedValue(null);
        mocks.verify.mockResolvedValue(true);
        mocks.available.mockReturnValue(true);
        mocks.process.mockResolvedValue({
            status: 'completed',
            successorCount: 2,
            pendingRecoveryCount: 0,
        });
        mocks.processFresh.mockResolvedValue('ready');
        mocks.settleBlockedFresh.mockResolvedValue(undefined);
        mocks.commerceRpc.mockResolvedValue({ data: false, error: null });
        mocks.listRecoverable.mockResolvedValue([]);
        mocks.advance.mockResolvedValue(undefined);
    });

    function useProductionPaidWorker() {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('K_SERVICE', 'analysis-paid-worker');
        vi.stubEnv('ANALYSIS_WORKLOAD_ROLE', 'paid');
    }

    it('advances a single queued order only after the production finalizer releases capacity', async () => {
        useProductionPaidWorker();
        mocks.commerceRpc.mockResolvedValueOnce({ data: true, error: null });
        const next = { orderId: '623e4567-e89b-42d3-a456-426614174000' };
        mocks.listRecoverable.mockResolvedValueOnce([next]);

        expect((await POST(request(finalizerPayload))).status).toBe(200);
        expect(mocks.commerceRpc).toHaveBeenCalledWith('complete_published_capacity_order_v1', {
            p_request_id: payload.requestId,
        });
        expect(mocks.listRecoverable).toHaveBeenCalledExactlyOnceWith(1);
        expect(mocks.advance).toHaveBeenCalledExactlyOnceWith(next);

        mocks.process.mockResolvedValueOnce({ status: 'already_terminal' });
        expect((await POST(request(finalizerPayload))).status).toBe(200);
        expect(mocks.listRecoverable).toHaveBeenCalledTimes(1);
    });

    it('acknowledges a committed result even when advancing the next order fails', async () => {
        useProductionPaidWorker();
        mocks.commerceRpc.mockResolvedValueOnce({ data: true, error: null });
        mocks.listRecoverable.mockResolvedValueOnce([{ orderId: 'next' }]);
        mocks.advance.mockRejectedValueOnce(new Error('temporary queue failure'));

        const response = await POST(request(finalizerPayload));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ status: 'completed' });
    });

    it('bounds the refill and leaves a late queue lookup to periodic recovery', async () => {
        useProductionPaidWorker();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        mocks.commerceRpc.mockResolvedValueOnce({ data: true, error: null });
        let finishLookup!: (orders: unknown[]) => void;
        mocks.listRecoverable.mockReturnValueOnce(new Promise(resolve => { finishLookup = resolve; }));

        const response = POST(request(finalizerPayload));
        await vi.advanceTimersByTimeAsync(2_000);
        expect((await response).status).toBe(200);
        finishLookup([{ orderId: 'late' }]);
        await Promise.resolve();
        expect(mocks.advance).not.toHaveBeenCalled();
    });

    it('requires a current Dev grant for fresh admission and analysis jobs', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        mocks.verify.mockResolvedValueOnce(false);

        expect((await POST(request(freshAdmissionPayload))).status).toBe(401);
        expect((await POST(request())).status).toBe(403);
        expect(mocks.getApprovedDevLiveDelivery).not.toHaveBeenCalled();
        expect((await POST(request(freshAdmissionPayload))).status).toBe(403);
        expect((await POST(request({ ...payload, workloadRole: 'paid' }))).status).toBe(403);
        expect(mocks.getApprovedDevLiveDelivery.mock.calls).toEqual([
            [{ preflightId: freshAdmissionPayload.preflightId }],
            [{ requestId: payload.requestId }],
        ]);
        expect(mocks.processFresh).not.toHaveBeenCalled();
        expect(mocks.process).not.toHaveBeenCalled();
    });

    it('isolates the matching persisted grants for concurrent Dev fresh admissions and jobs', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        const freshGrant = { fixture: 'fresh-grant' };
        const jobGrant = { fixture: 'job-grant' };
        mocks.getApprovedDevLiveDelivery.mockImplementation(async resource => (
            'preflightId' in resource ? freshGrant : jobGrant
        ));
        mocks.processFresh.mockImplementationOnce(async () => {
            await Promise.resolve();
            expect(approvalScope.getStore()).toBe(freshGrant);
            return 'ready';
        });
        mocks.process.mockImplementationOnce(async () => {
            await Promise.resolve();
            expect(approvalScope.getStore()).toBe(jobGrant);
            return { status: 'completed', successorCount: 0, pendingRecoveryCount: 0 };
        });

        const responses = await Promise.all([
            POST(request(freshAdmissionPayload)),
            POST(request({ ...payload, workloadRole: 'paid' })),
        ]);
        expect(responses.map(response => response.status)).toEqual([200, 200]);
        expect(approvalScope.getStore()).toBeUndefined();
    });

    it('acknowledges saved-collection Standard deliveries before claiming or processing jobs', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.stubEnv('DEV_LIVE_STANDARD_COLLECTION_MODE', undefined);
        mocks.getApprovedDevLiveDelivery.mockResolvedValue({ planId: 'standard' });
        for (const task of [freshAdmissionPayload, { ...payload, workloadRole: 'paid' }]) {
            const response = await POST(request(task));
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ outcome: 'noop', code: 'DEV_LIVE_STANDARD_ARCHIVE_REQUIRED' });
        }
        expect(mocks.processFresh).not.toHaveBeenCalled();
        expect(mocks.process).not.toHaveBeenCalled();
        expect(mocks.settleBlockedFresh).not.toHaveBeenCalled();
    });

    it('authenticates OIDC and processes only a strict task payload', async () => {
        vi.spyOn(performance, 'now').mockReturnValue(12_345);
        expect(maxDuration).toBe(300);
        expect(ANALYSIS_V2_WORKER_HANDLER_WINDOW_MS).toBe(540_000);
        const response = await POST(request());
        expect(response.status).toBe(200);
        expect(mocks.verify).toHaveBeenCalledWith('Bearer signed', { config });
        expect(mocks.process).toHaveBeenCalledWith(payload, {
            handlerDeadlineAtMs: 312_345,
            jobLeaseSeconds: 360,
        });

        const malformed = await POST(request({ ...payload, username: 'raw_user' }));
        expect(malformed.status).toBe(400);
        expect(mocks.process).toHaveBeenCalledOnce();
        expect(mocks.observeRoute).toHaveBeenCalledTimes(2);
        expect(mocks.emit.mock.calls.map(call => call[0].event)).toEqual([
            'analysis_v2.worker_completed',
            'analysis_v2.worker_failed',
        ]);
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toContain('raw_user');
    });

    it('executes new fresh-admission deliveries on the paid worker path', async () => {
        const response = await POST(request(freshAdmissionPayload));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ status: 'ready' });
        expect(mocks.processFresh).toHaveBeenCalledWith(expect.anything(), {
            preflightId: freshAdmissionPayload.preflightId,
            generation: freshAdmissionPayload.generation,
            dispatchGeneration: freshAdmissionPayload.dispatchGeneration,
            dispatchToken: freshAdmissionPayload.dispatchToken,
        }, expect.objectContaining({ betaCreditCoordinator: expect.anything() }));
        expect(mocks.process).not.toHaveBeenCalled();
    });

    it('rejects roleless fresh-admission deliveries while preserving roleless V2 drain', async () => {
        const response = await POST(request({
            ...freshAdmissionPayload,
            workloadRole: undefined,
        }));

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toEqual({ code: 'WORKLOAD_ROLE_MISMATCH' });
        expect(mocks.processFresh).not.toHaveBeenCalled();
    });

    it('preserves blocked fresh-admission settlement and paid-worker telemetry', async () => {
        mocks.processFresh.mockResolvedValueOnce('blocked');

        const response = await POST(request(freshAdmissionPayload));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ status: 'blocked' });
        expect(mocks.settleBlockedFresh).toHaveBeenCalledWith(
            expect.anything(),
            freshAdmissionPayload.preflightId,
            expect.objectContaining({ emit: expect.any(Function) }),
        );
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
            event: 'analysis_v2.worker_completed',
            fields: expect.objectContaining({
                analysis_request_id: freshAdmissionPayload.preflightId,
                disposition: 'blocked',
            }),
        }));
    });

    it('uses the 540-second/600-second contract only when the authenticated task declares header v2', async () => {
        vi.spyOn(performance, 'now').mockReturnValue(12_345);

        const response = await POST(request(payload, 'Bearer signed', '2'));

        expect(response.status).toBe(200);
        expect(mocks.process).toHaveBeenCalledWith(payload, {
            handlerDeadlineAtMs: 552_345,
            jobLeaseSeconds: 600,
        });
    });

    it('fails safe to the legacy contract for an unknown authenticated contract header', async () => {
        vi.spyOn(performance, 'now').mockReturnValue(12_345);

        const response = await POST(request(payload, 'Bearer signed', '3'));

        expect(response.status).toBe(200);
        expect(mocks.process).toHaveBeenCalledWith(payload, {
            handlerDeadlineAtMs: 312_345,
            jobLeaseSeconds: 360,
        });
    });

    it('anchors the execution deadline before OIDC verification latency', async () => {
        vi.spyOn(performance, 'now')
            .mockReturnValueOnce(12_345)
            .mockReturnValue(200_000);

        const response = await POST(request(payload, 'Bearer signed', '2'));

        expect(response.status).toBe(200);
        expect(mocks.process).toHaveBeenCalledWith(payload, {
            handlerDeadlineAtMs: 552_345,
            jobLeaseSeconds: 600,
        });
    });

    it('uses only the worker drain gate, independently from new admission', async () => {
        mocks.available.mockReturnValue(false);
        const response = await POST(request());
        expect(response.status).toBe(503);
        expect(mocks.process).not.toHaveBeenCalled();
    });

    it('acknowledges a stale generation but retries early delivery and a busy lease', async () => {
        mocks.process.mockRejectedValueOnce(
            new AnalysisV2JobFenceError('ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH'),
        );
        const stale = await POST(request());
        expect(stale.status).toBe(200);
        await expect(stale.json()).resolves.toEqual({ status: 'stale_delivery' });

        mocks.process.mockRejectedValueOnce(new AnalysisV2JobDispatchNotReadyError());
        const early = await POST(request());
        expect(early.status).toBe(409);
        await expect(early.json()).resolves.toEqual({ code: 'JOB_DISPATCH_NOT_READY' });

        mocks.process.mockRejectedValueOnce(new AnalysisV2JobLeaseBusyError());
        const busy = await POST(request());
        expect(busy.status).toBe(409);

        expect(mocks.emit.mock.calls.map(call => call[0])).toEqual([
            expect.objectContaining({
                event: 'analysis_v2.worker_completed',
                fields: expect.objectContaining({
                    analysis_request_id: payload.requestId,
                    job_key: payload.jobKey,
                    disposition: 'stale_delivery',
                    error_code: 'ANALYSIS_V2_JOB_FENCE_MISMATCH',
                    fence_source_code: 'ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH',
                }),
            }),
            expect.objectContaining({
                event: 'analysis_v2.worker_retry',
                fields: expect.objectContaining({
                    disposition: 'transient',
                    error_code: 'JOB_DISPATCH_NOT_READY',
                    retryable: true,
                }),
            }),
            expect.objectContaining({
                event: 'analysis_v2.worker_retry',
                fields: expect.objectContaining({
                    disposition: 'transient',
                    error_code: 'JOB_LEASE_BUSY',
                    retryable: true,
                }),
            }),
        ]);
    });

    it('returns a retryable server error for transient handler failures', async () => {
        mocks.process.mockResolvedValueOnce({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
        });
        const response = await POST(request());
        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
            code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
        });
        expect(mocks.emit).toHaveBeenCalledOnce();
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'analysis_v2.worker_retry',
            severity: 'warn',
            fields: expect.objectContaining({
                analysis_request_id: payload.requestId,
                job_key: 'coordinator:bootstrap',
                operation: 'worker',
                disposition: 'transient',
                retryable: true,
                error_code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            }),
        });
    });

    it('keeps resolver recovery pending on the internal retry delivery path', async () => {
        mocks.process.mockResolvedValueOnce({
            status: 'retry',
            errorCode: 'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
        });

        const response = await POST(request());

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
            code: 'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
        });
        expect(mocks.emit).toHaveBeenCalledOnce();
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'analysis_v2.worker_retry',
            severity: 'warn',
            fields: expect.objectContaining({
                analysis_request_id: payload.requestId,
                job_key: payload.jobKey,
                disposition: 'transient',
                retryable: true,
                error_code: 'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
            }),
        });
    });

    it('acknowledges an atomically reserved scheduler continuation with HTTP 200', async () => {
        mocks.process.mockResolvedValueOnce({
            status: 'continuation',
            errorCode: 'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
            pendingRecoveryCount: 1,
        });

        const response = await POST(request());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            status: 'continuation',
            errorCode: 'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
            pendingRecoveryCount: 1,
        });
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
            event: 'analysis_v2.worker_completed',
            fields: expect.objectContaining({ disposition: 'continuation' }),
        }));
    });

    it('sanitizes a returned retry code before logging or responding', async () => {
        mocks.process.mockResolvedValueOnce({
            status: 'retry',
            errorCode: 'APIFY_TOKEN_PROVIDER_SECRET_ERROR',
        });

        const response = await POST(request());
        const serialized = JSON.stringify(mocks.emit.mock.calls);

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
            code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
        });
        expect(serialized).not.toContain('APIFY_TOKEN_PROVIDER_SECRET_ERROR');
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
            event: 'analysis_v2.worker_retry',
            fields: expect.objectContaining({
                error_code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            }),
        }));
    });

    it.each([
        'ANALYSIS_V2_PROFILE_AI_BATCH_DRIFT',
        'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE',
        'ANALYSIS_V2_REVERSE_LIKE_RESULT_LIMIT_EXCEEDED',
    ])('preserves the canonical executor code in logs and responses: %s', async errorCode => {
        mocks.process.mockResolvedValueOnce({ status: 'failed', errorCode });

        const response = await POST(request());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ status: 'failed', errorCode });
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
            event: 'analysis_v2.worker_failed',
            severity: 'error',
            fields: expect.objectContaining({
                disposition: 'permanent',
                error_code: errorCode,
                retryable: false,
            }),
        }));
    });

    it('logs provider quota exhaustion as a permanent failed outcome', async () => {
        mocks.process.mockResolvedValueOnce({
            status: 'failed',
            errorCode: 'SCRAPING_PROVIDER_QUOTA_ERROR',
        });

        const response = await POST(request());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            status: 'failed',
            errorCode: 'SCRAPING_PROVIDER_QUOTA_ERROR',
        });
        expect(mocks.emit).toHaveBeenCalledOnce();
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'analysis_v2.worker_failed',
            severity: 'error',
            fields: expect.objectContaining({
                job_key: 'coordinator:bootstrap',
                disposition: 'permanent',
                error_code: 'SCRAPING_PROVIDER_QUOTA_ERROR',
                retryable: false,
            }),
        });
    });

    it('logs an allowlisted throw outcome without raw errors, headers, URLs, or usernames', async () => {
        mocks.process.mockRejectedValueOnce(new Error(
            'raw_user https://private.example/profile APIFY_TOKEN=provider-secret'
        ));

        const response = await POST(request(payload, 'Bearer header-secret'));
        const serialized = JSON.stringify(mocks.emit.mock.calls);

        expect(response.status).toBe(500);
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'analysis_v2.worker_retry',
            severity: 'warn',
            fields: expect.objectContaining({
                job_key: 'coordinator:bootstrap',
                disposition: 'transient',
                error_code: 'ANALYSIS_V2_WORKER_UNHANDLED_ERROR',
                retryable: true,
            }),
        });
        for (const secret of [
            'raw_user',
            'private.example',
            'provider-secret',
            'header-secret',
        ]) {
            expect(serialized).not.toContain(secret);
        }
    });

    it('maps completed and already-terminal deliveries to one completed event each', async () => {
        for (const status of ['completed', 'already_terminal'] as const) {
            mocks.emit.mockClear();
            mocks.process.mockResolvedValueOnce({
                status,
                successorCount: 0,
                pendingRecoveryCount: 0,
            });

            const response = await POST(request());

            expect(response.status).toBe(200);
            expect(mocks.emit).toHaveBeenCalledOnce();
            expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
                event: 'analysis_v2.worker_completed',
                fields: expect.objectContaining({ disposition: status }),
            }));
        }
    });

    it('records rejected and unavailable deliveries without leaking invalid bodies', async () => {
        mocks.config.mockImplementationOnce(() => {
            throw new Error('private queue configuration');
        });
        const unavailable = await POST(request());
        expect(unavailable.status).toBe(503);
        expect(mocks.emit).toHaveBeenLastCalledWith(expect.objectContaining({
            event: 'analysis_v2.worker_failed',
            fields: expect.objectContaining({ error_code: 'JOB_DISPATCH_NOT_READY' }),
        }));

        mocks.emit.mockClear();
        const malformed = await POST(request({
            ...payload,
            comment: 'private comment',
            imageUrl: 'https://private.example/image.jpg',
        }));
        expect(malformed.status).toBe(400);
        expect(mocks.emit).toHaveBeenCalledOnce();
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
            event: 'analysis_v2.worker_failed',
            fields: expect.objectContaining({
                disposition: 'rejected',
                error_code: 'INVALID_REQUEST',
            }),
        }));
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toMatch(
            /private comment|private\.example/
        );
    });
});
