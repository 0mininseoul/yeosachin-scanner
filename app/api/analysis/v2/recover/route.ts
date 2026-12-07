import { NextResponse } from 'next/server';
import { isAnalysisV2RecoveryAvailable } from '@/lib/services/analysis/v2-execution-gate';
import {
    ANALYSIS_V2_RECOVERY_MAX_JOBS,
    recoverAnalysisV2Jobs,
    recoverDevLiveStandard,
} from '@/lib/services/analysis/v2-recovery';
import { AnalysisV2DispatchScanUnavailableError, analysisV2JobStore } from '@/lib/services/analysis/v2-job-store';
import {
    recoverExpiredProfileProviderCanaries,
} from '@/lib/services/analysis/profile-provider-canary-recovery';
import {
    getAnalysisV2MaintenanceAuthConfig,
    verifyAnalysisV2MaintenanceAuthorization,
} from '@/lib/services/analysis/v2-maintenance-auth';
import {
    purgeConfiguredResultImages,
} from '@/lib/services/media/result-image-purge';
import { deliverPaidResultEmails } from '@/lib/services/earlybird/result-email';
import { deliverAiBudgetAlerts, deliverPaidAnalysisAlerts } from '@/lib/services/analysis/paid-analysis-alerts';
import { observeRoute } from '@/lib/observability/request';
import { assertAnalysisWorkerWorkloadRole } from '@/lib/services/analysis/workload-role';
import { devLiveWorkerRequestBoundary } from '@/lib/services/dev-ui/live-runtime';

export const maxDuration = 300;

async function handlePOST(request: Request) {
    const devRecovery = process.env.DEV_LIVE_WORKLOAD !== undefined
        || process.env.K_SERVICE?.startsWith('dev-live-');
    let config;
    try {
        config = getAnalysisV2MaintenanceAuthConfig();
        assertAnalysisWorkerWorkloadRole('paid');
        if (devRecovery && devLiveWorkerRequestBoundary(request) !== 'dev-worker') {
            throw new Error('DEV_LIVE_MAINTENANCE_UNAVAILABLE');
        }
    } catch {
        return NextResponse.json({ code: 'MAINTENANCE_UNAVAILABLE' }, { status: 503 });
    }
    if (!await verifyAnalysisV2MaintenanceAuthorization(
        request.headers.get('authorization'),
        { config }
    )) {
        return NextResponse.json({ code: 'UNAUTHORIZED' }, { status: 401 });
    }
    if (devRecovery) {
        try {
            const summary = await recoverDevLiveStandard();
            return NextResponse.json(summary, { status: summary.failed === 0 ? 200 : 500 });
        } catch {
            return NextResponse.json({ code: 'RECOVERY_FAILED' }, { status: 500 });
        }
    }
    if (!isAnalysisV2RecoveryAvailable()) {
        return NextResponse.json({ code: 'V2_PIPELINE_UNAVAILABLE' }, { status: 503 });
    }

    let generalRecovery: ReturnType<typeof recoverAnalysisV2Jobs>;
    try {
        // Use the existing scan before starting the other DB-backed sweeps.
        const jobs = await analysisV2JobStore.listDispatchable({ limit: ANALYSIS_V2_RECOVERY_MAX_JOBS });
        generalRecovery = recoverAnalysisV2Jobs({ dispatchableJobs: jobs });
    } catch (error) {
        if (error instanceof AnalysisV2DispatchScanUnavailableError) {
            return NextResponse.json({ code: error.message }, { status: 503 });
        }
        generalRecovery = Promise.reject(error);
    }

    const [
        generalResult, canaryResult, resultImagePurgeResult, emailResult, alertResult, aiBudgetAlertResult,
    ] = await Promise.allSettled([
            generalRecovery,
            recoverExpiredProfileProviderCanaries(),
            purgeConfiguredResultImages(),
            deliverPaidResultEmails(),
            // Operator alerts never throw and never change this sweep's status.
            deliverPaidAnalysisAlerts(),
            deliverAiBudgetAlerts(),
        ]);
    if (
        generalResult.status === 'rejected'
        || canaryResult.status === 'rejected'
        || resultImagePurgeResult.status === 'rejected'
        || emailResult.status === 'rejected'
    ) {
        console.error('Analysis V2 dispatch recovery failed.');
        return NextResponse.json({ code: 'RECOVERY_FAILED' }, { status: 500 });
    }
    const summary = generalResult.value;
    const profileProviderCanary = canaryResult.value;
    const resultImagePurge = resultImagePurgeResult.value;
    return NextResponse.json(
        {
            ...summary,
            profileProviderCanary,
            resultImagePurge,
            resultEmails: emailResult.value,
            paidAnalysisAlerts: alertResult.status === 'fulfilled' ? alertResult.value : null,
            aiBudgetAlerts: aiBudgetAlertResult.status === 'fulfilled' ? aiBudgetAlertResult.value : null,
        },
        {
            status: summary.failed === 0
                && profileProviderCanary.failed === 0
                && resultImagePurge.failed === 0
                && emailResult.value.failed === 0
                ? 200
                : 500,
        }
    );
}

export async function POST(request: Request) {
    return observeRoute(
        request,
        '/api/analysis/v2/recover',
        () => handlePOST(request),
    );
}
