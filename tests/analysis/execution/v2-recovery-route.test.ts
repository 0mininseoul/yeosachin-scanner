import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    config: vi.fn(),
    verify: vi.fn(),
    available: vi.fn(),
    recover: vi.fn(),
    scan: vi.fn(),
    devRecover: vi.fn(),
    devBoundary: vi.fn(),
    recoverCanary: vi.fn(),
    purgeResultImages: vi.fn(),
    deliverResultEmails: vi.fn(),
    deliverAlerts: vi.fn(),
    deliverBudgetAlerts: vi.fn(),
    afterTask: vi.fn(),
    operationalEmit: vi.fn(),
    flush: vi.fn(),
}));

vi.mock('@/lib/services/analysis/v2-maintenance-auth', () => ({
    getAnalysisV2MaintenanceAuthConfig: mocks.config,
    verifyAnalysisV2MaintenanceAuthorization: mocks.verify,
}));
vi.mock('@/lib/services/analysis/v2-execution-gate', () => ({
    isAnalysisV2RecoveryAvailable: mocks.available,
}));
vi.mock('@/lib/services/analysis/v2-recovery', () => ({
    ANALYSIS_V2_RECOVERY_MAX_JOBS: 100,
    recoverAnalysisV2Jobs: mocks.recover,
    recoverDevLiveStandard: mocks.devRecover,
}));
vi.mock('@/lib/services/analysis/v2-job-store', async importOriginal => {
    const actual = await importOriginal<typeof import('@/lib/services/analysis/v2-job-store')>();
    return { ...actual, analysisV2JobStore: { listDispatchable: mocks.scan } };
});
vi.mock('@/lib/services/dev-ui/live-runtime', () => ({
    devLiveWorkerRequestBoundary: mocks.devBoundary,
}));
vi.mock('@/lib/services/analysis/profile-provider-canary-recovery', () => ({
    recoverExpiredProfileProviderCanaries: mocks.recoverCanary,
}));
vi.mock('@/lib/services/media/result-image-purge', () => ({
    purgeConfiguredResultImages: mocks.purgeResultImages,
}));
vi.mock('@/lib/services/earlybird/result-email', () => ({
    deliverPaidResultEmails: mocks.deliverResultEmails,
}));
vi.mock('@/lib/services/analysis/paid-analysis-alerts', () => ({
    deliverPaidAnalysisAlerts: mocks.deliverAlerts,
    deliverAiBudgetAlerts: mocks.deliverBudgetAlerts,
}));
vi.mock('server-only', () => ({}));
vi.mock('next/server', async importOriginal => {
    const actual = await importOriginal<typeof import('next/server')>();
    return { ...actual, after: mocks.afterTask };
});
vi.mock('@/lib/observability/server', () => ({
    operationalLogger: { emit: mocks.operationalEmit },
    flushOperationalLogs: mocks.flush,
}));

import { POST } from '@/app/api/analysis/v2/recover/route';
import { AnalysisV2DispatchScanUnavailableError } from '@/lib/services/analysis/v2-job-store';

const config = {
    oidcAudience: 'https://worker.example.com',
    serviceAccountEmail: 'analysis-maintenance@example-project.iam.gserviceaccount.com',
};

function request() {
    return new Request('https://worker.example.com/api/analysis/v2/recover', {
        method: 'POST',
        headers: { authorization: 'Bearer signed' },
    });
}

describe('analysis V2 recovery route', () => {
    afterEach(() => vi.unstubAllEnvs());

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.config.mockReturnValue(config);
        mocks.verify.mockResolvedValue(true);
        mocks.available.mockReturnValue(true);
        mocks.scan.mockResolvedValue([]);
        mocks.deliverResultEmails.mockResolvedValue({ accepted: 0, failed: 0, enabled: true });
        mocks.deliverAlerts.mockResolvedValue({ enabled: false, claimed: 0, failed: 0 });
        mocks.deliverBudgetAlerts.mockResolvedValue({ enabled: false, claimed: 0, failed: 0 });
        mocks.recover.mockResolvedValue({
            scanned: 2,
            dispatched: 1,
            taskPresent: 1,
            lostRace: 0,
            failed: 0,
        });
        mocks.recoverCanary.mockResolvedValue({
            scanned: 1,
            finalized: 1,
            failed: 0,
        });
        mocks.devBoundary.mockReturnValue('invalid');
        mocks.devRecover.mockResolvedValue({
            scanned: 1, dispatched: 1, taskPresent: 0, lostRace: 0, failed: 0,
            providerAdmissions: {
                scanned: 2, recovered: 1, resolved: 1, skipped: 1, failed: 0, hasMore: false, geminiSlotsReaped: 1,
            },
        });
        mocks.purgeResultImages.mockResolvedValue({
            claimed: 2,
            deleted: 2,
            failed: 0,
            hasMore: false,
        });
        mocks.afterTask.mockImplementation(() => undefined);
        mocks.flush.mockResolvedValue(undefined);
    });

    it('runs the bounded recovery scan only for the configured OIDC identity', async () => {
        const response = await POST(request());
        expect(response.status).toBe(200);
        expect(mocks.verify).toHaveBeenCalledWith('Bearer signed', { config });
        expect(mocks.scan).toHaveBeenCalledExactlyOnceWith({ limit: 100 });
        expect(mocks.recover).toHaveBeenCalledExactlyOnceWith({ dispatchableJobs: [] });
        expect(mocks.recoverCanary).toHaveBeenCalledOnce();
        expect(mocks.purgeResultImages).toHaveBeenCalledOnce();
        await expect(response.json()).resolves.toMatchObject({
            profileProviderCanary: { scanned: 1, finalized: 1, failed: 0 },
            resultImagePurge: { claimed: 2, deleted: 2, failed: 0 },
        });
        expect(mocks.afterTask).toHaveBeenCalledOnce();
        const flushTask = mocks.afterTask.mock.calls[0]?.[0] as () => Promise<void>;
        await expect(flushTask()).resolves.toBeUndefined();
        expect(mocks.flush).toHaveBeenCalledOnce();
    });

    it('uses only the recovery gate and retries partial failures', async () => {
        mocks.available.mockReturnValue(false);
        const closed = await POST(request());
        expect(closed.status).toBe(503);
        expect(mocks.recover).not.toHaveBeenCalled();
        expect(mocks.recoverCanary).not.toHaveBeenCalled();
        expect(mocks.purgeResultImages).not.toHaveBeenCalled();

        mocks.available.mockReturnValue(true);
        mocks.recover.mockResolvedValue({
            scanned: 1,
            dispatched: 0,
            taskPresent: 0,
            lostRace: 0,
            failed: 1,
        });
        const retry = await POST(request());
        expect(retry.status).toBe(500);

        mocks.recover.mockResolvedValue({
            scanned: 0,
            dispatched: 0,
            taskPresent: 0,
            lostRace: 0,
            failed: 0,
        });
        mocks.recoverCanary.mockResolvedValue({ scanned: 1, finalized: 0, failed: 1 });
        const canaryRetry = await POST(request());
        expect(canaryRetry.status).toBe(500);

        mocks.recoverCanary.mockResolvedValue({ scanned: 0, finalized: 0, failed: 0 });
        mocks.purgeResultImages.mockResolvedValue({
            claimed: 1,
            deleted: 0,
            failed: 1,
            hasMore: false,
        });
        const purgeRetry = await POST(request());
        expect(purgeRetry.status).toBe(500);
    });

    it('keeps Dev Standard lease and delivery recovery within the verified Dev worker', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        mocks.available.mockReturnValue(false);
        expect((await POST(request())).status).toBe(503);
        expect(mocks.devRecover).not.toHaveBeenCalled();

        mocks.devBoundary.mockReturnValue('dev-worker');
        mocks.verify.mockResolvedValueOnce(false);
        expect((await POST(request())).status).toBe(401);
        expect(mocks.devRecover).not.toHaveBeenCalled();

        const response = await POST(request());
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            scanned: 1, dispatched: 1,
            providerAdmissions: { resolved: 1, geminiSlotsReaped: 1 },
        });
        expect(mocks.devRecover).toHaveBeenCalledOnce();
        expect(mocks.scan).not.toHaveBeenCalled();
        expect(mocks.recover).not.toHaveBeenCalled();
        expect(mocks.recoverCanary).not.toHaveBeenCalled();
        expect(mocks.purgeResultImages).not.toHaveBeenCalled();
    });

    it('still runs canary cleanup when general recovery throws', async () => {
        mocks.recover.mockRejectedValue(new Error('general recovery unavailable'));

        const response = await POST(request());

        expect(response.status).toBe(500);
        expect(mocks.recover).toHaveBeenCalledOnce();
        expect(mocks.recoverCanary).toHaveBeenCalledOnce();
        expect(mocks.purgeResultImages).toHaveBeenCalledOnce();
    });

    it('defers all sweeps when the first scan reports a database outage', async () => {
        mocks.scan.mockRejectedValueOnce(new AnalysisV2DispatchScanUnavailableError());

        const response = await POST(request());
        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toEqual({ code: 'ANALYSIS_V2_DISPATCH_SCAN_UNAVAILABLE' });
        expect(mocks.scan).toHaveBeenCalledOnce();
        expect(mocks.recover).not.toHaveBeenCalled();
        expect(mocks.recoverCanary).not.toHaveBeenCalled();
        expect(mocks.purgeResultImages).not.toHaveBeenCalled();
        expect(mocks.deliverResultEmails).not.toHaveBeenCalled();
    });

    it('still runs the independent sweeps for an unexpected scan failure', async () => {
        mocks.scan.mockRejectedValueOnce(new Error('invalid recovery response'));

        expect((await POST(request())).status).toBe(500);
        expect(mocks.recover).not.toHaveBeenCalled();
        expect(mocks.recoverCanary).toHaveBeenCalledOnce();
        expect(mocks.purgeResultImages).toHaveBeenCalledOnce();
        expect(mocks.deliverResultEmails).toHaveBeenCalledOnce();
    });

    it('fails closed before recovery when maintenance auth is unavailable or invalid', async () => {
        mocks.config.mockImplementationOnce(() => {
            throw new Error('missing maintenance config');
        });
        const unavailable = await POST(request());
        expect(unavailable.status).toBe(503);
        await expect(unavailable.json()).resolves.toEqual({
            code: 'MAINTENANCE_UNAVAILABLE',
        });

        mocks.verify.mockResolvedValueOnce(false);
        const unauthorized = await POST(request());
        expect(unauthorized.status).toBe(401);
        expect(mocks.recover).not.toHaveBeenCalled();
        expect(mocks.recoverCanary).not.toHaveBeenCalled();
        expect(mocks.purgeResultImages).not.toHaveBeenCalled();
    });
});
