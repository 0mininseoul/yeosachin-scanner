'use client';

import { useEffect, use, useRef, useCallback, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { AnalysisProgressFailureScreen, AnalysisProgressScreen } from '@/components/analysis-progress-screen';
import { useAnalysisProgress } from '@/hooks/useAnalysisProgress';
import { CaseCard, PrimaryButton } from '@/components/case-ui';
import { isDevUiPresentation } from '@/lib/constants/dev-ui';
import {
    ANALYSIS_STEP_RECOVERY_DELAY_MS,
    decideAnalysisStepFailure,
    shouldClientDriveAnalysis,
} from '@/lib/services/analysis/progress-retry';
import { analysisDurationProgressCopy } from '@/lib/services/analysis/owner-view-presentation';
import {
    availablePendingTargetStorage,
    clearPendingAnalysisTargetForTerminalState,
    signOutAndClearPendingAnalysisTarget,
} from '@/lib/services/pending-analysis-target';

interface PageProps {
    params: Promise<{ requestId: string }>;
}

interface PaidProgressContext {
    requestId: string;
    expectedMaxMinutes: number | null;
    resultEmailNotificationAvailable: boolean;
}

/**
 * Loads the paid order's verified duration and result-email guidance while the
 * analysis is queued or running. `fetchKey` changes when a queued analysis starts,
 * so the started duration is read again. `resultEmailNotificationAvailable` is
 * null until the first answer settles, so the screen never swaps one promise for another.
 */
function usePaidProgressContext(requestId: string, fetchKey: string | null) {
    const [context, setContext] = useState<PaidProgressContext | null>(null);
    useEffect(() => {
        if (!fetchKey) return;
        const controller = new AbortController();
        async function load() {
            let loaded: PaidProgressContext | null = null;
            try {
                const response = await fetch(`/api/analysis/duration/${encodeURIComponent(requestId)}?source=paid_capacity`, {
                    cache: 'no-store', signal: controller.signal,
                });
                const data: unknown = response.ok ? await response.json() : null;
                if (data && typeof data === 'object') {
                    loaded = {
                        requestId,
                        expectedMaxMinutes: 'expectedAnalysisMaxMinutes' in data && typeof data.expectedAnalysisMaxMinutes === 'number'
                            ? data.expectedAnalysisMaxMinutes : null,
                        resultEmailNotificationAvailable: 'resultEmailNotificationAvailable' in data
                            && data.resultEmailNotificationAvailable === true,
                    };
                }
            } catch {
                // The verified estimate and email guidance are optional. Progress stays available.
            }
            if (controller.signal.aborted) return;
            // A failed read keeps an earlier answer and otherwise settles on the archive guidance.
            setContext(previous => loaded ?? (previous?.requestId === requestId ? previous : {
                requestId, expectedMaxMinutes: null, resultEmailNotificationAvailable: false,
            }));
        }
        void load();
        return () => controller.abort();
    }, [fetchKey, requestId]);
    const current = context?.requestId === requestId ? context : null;
    return {
        expectedMaxMinutes: current?.expectedMaxMinutes ?? null,
        resultEmailNotificationAvailable: current ? current.resultEmailNotificationAvailable : fetchKey ? null : false,
    };
}

export default function ProgressPage({ params }: PageProps) {
    const { requestId } = use(params);
    const searchParams = useSearchParams();
    const devLive = isDevUiPresentation() && searchParams.get('devAnalysis') === 'live';
    const { data, loading, error, errorKind, refreshing, refetch } = useAnalysisProgress(requestId, devLive);
    const synthetic = isDevUiPresentation() && !devLive;
    const paidContext = usePaidProgressContext(
        requestId,
        !synthetic && data?.pipelineVersion === 'v2' && (!data.demo || devLive)
            && (data.status === 'pending' || data.status === 'processing') ? data.status : null,
    );
    const router = useRouter();
    const awaitingPaidFailureReview = data?.status === 'failed' && data.paidFailureOrder?.outcome === null;
    useEffect(() => {
        if (!awaitingPaidFailureReview) return;
        const timers = [15_000, 35_000, 65_000].map(delay => setTimeout(() => { void refetch(); }, delay));
        return () => timers.forEach(timer => clearTimeout(timer));
    }, [awaitingPaidFailureReview, refetch]);
    const isRunningStep = useRef(false);
    const abortControllerRef = useRef<AbortController | null>(null);
    const retryCountRef = useRef(0);
    const retryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const stepTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const runNextStepRef = useRef<() => void>(() => undefined);
    const scheduleNextStep = useCallback((delayMs: number, retry = false) => {
        const targetRef = retry ? retryTimeoutRef : stepTimeoutRef;
        if (targetRef.current) clearTimeout(targetRef.current);
        targetRef.current = setTimeout(() => {
            targetRef.current = null;
            runNextStepRef.current();
        }, delayMs);
    }, []);

    // 단계별 분석 실행 함수
    const runNextStep = useCallback(async () => {
        if (
            isDevUiPresentation()
            || data?.pipelineVersion === 'v2'
            || data?.backgroundProcessing === true
            || isRunningStep.current
        ) return;
        isRunningStep.current = true;

        try {
            abortControllerRef.current = new AbortController();

            const response = await fetch('/api/analysis/step', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ requestId }),
                signal: abortControllerRef.current.signal,
            });

            // 504 등 non-JSON 에러 응답 처리를 위해 ok 체크를 먼저
            if (!response.ok) {
                // JSON 파싱 시도 (500은 JSON 응답일 수 있음)
                let result: { step?: string; error?: string } = {};
                try { result = await response.json(); } catch { /* non-JSON 응답 (504 등) */ }

                const decision = decideAnalysisStepFailure(
                    response.status,
                    Boolean(result.step),
                    retryCountRef.current
                );

                if (decision.kind === 'lease_wait') {
                    retryCountRef.current = decision.nextRetryCount;
                    isRunningStep.current = false;
                    scheduleNextStep(decision.delayMs, true);
                    return;
                }

                if (decision.kind === 'terminal') {
                    isRunningStep.current = false;
                    await refetch();
                    return;
                }

                if (decision.kind === 'persisted_failure') {
                    console.error('Pipeline failed at a persisted step');
                    isRunningStep.current = false;
                    await refetch();
                    return;
                }

                if (decision.kind === 'transient_retry') {
                    retryCountRef.current = decision.nextRetryCount;
                    isRunningStep.current = false;
                    scheduleNextStep(decision.delayMs, true);
                    return;
                }

                console.error('Step failed after max retries');
                isRunningStep.current = false;
                await refetch();
                retryCountRef.current = 0;
                scheduleNextStep(ANALYSIS_STEP_RECOVERY_DELAY_MS, true);
                return;
            }

            const result = await response.json();

            // 성공 시 retryCount 리셋
            retryCountRef.current = 0;
            isRunningStep.current = false;

            // 완료되지 않았으면 다음 단계 실행
            if (!result.done) {
                scheduleNextStep(500);
            } else {
                await refetch();
            }
        } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') {
                console.log('Step aborted');
                isRunningStep.current = false;
                return;
            }

            console.error('Failed to run step:', err);
            isRunningStep.current = false;

            const decision = decideAnalysisStepFailure(0, false, retryCountRef.current);
            if (decision.kind === 'transient_retry') {
                retryCountRef.current = decision.nextRetryCount;
                scheduleNextStep(decision.delayMs, true);
            } else {
                await refetch();
                retryCountRef.current = 0;
                scheduleNextStep(ANALYSIS_STEP_RECOVERY_DELAY_MS, true);
            }
        }
    }, [data?.backgroundProcessing, data?.pipelineVersion, refetch, requestId, scheduleNextStep]);

    useEffect(() => {
        runNextStepRef.current = runNextStep;
    }, [runNextStep]);

    // pending 또는 processing 상태이면 분석 단계 실행
    useEffect(() => {
        if (
            isDevUiPresentation() ||
            data?.pipelineVersion === 'v2' ||
            data?.backgroundProcessing === true ||
            data?.status === 'completed' ||
            data?.status === 'failed'
        ) {
            if (retryTimeoutRef.current) {
                clearTimeout(retryTimeoutRef.current);
                retryTimeoutRef.current = null;
            }
            if (stepTimeoutRef.current) {
                clearTimeout(stepTimeoutRef.current);
                stepTimeoutRef.current = null;
            }
            return;
        }
        if (shouldClientDriveAnalysis(data?.status, data?.backgroundProcessing) &&
            !isRunningStep.current) {
            if (retryTimeoutRef.current) {
                clearTimeout(retryTimeoutRef.current);
                retryTimeoutRef.current = null;
            }
            if (stepTimeoutRef.current) {
                clearTimeout(stepTimeoutRef.current);
                stepTimeoutRef.current = null;
            }
            runNextStep();
        }
    }, [data?.backgroundProcessing, data?.pipelineVersion, data?.progress, data?.status, runNextStep]);

    // 탭 복귀 시 파이프라인 재개
    useEffect(() => {
        const handleVisibility = () => {
            if (document.visibilityState !== 'visible') return;

            // 이미 타이머가 예약되어 있으면 무시
            if (retryTimeoutRef.current || stepTimeoutRef.current) return;

            // 분석 진행 중이고 step이 안 돌고 있으면 재개
            if (data?.pipelineVersion !== 'v2'
                && shouldClientDriveAnalysis(data?.status, data?.backgroundProcessing) &&
                !isRunningStep.current) {
                retryCountRef.current = 0; // 탭 복귀는 fresh start
                runNextStep();
            }
        };

        document.addEventListener('visibilitychange', handleVisibility);
        return () => document.removeEventListener('visibilitychange', handleVisibility);
    }, [data?.backgroundProcessing, data?.pipelineVersion, data?.status, runNextStep]);

    // 컴포넌트 언마운트 시 정리
    useEffect(() => {
        return () => {
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
            }
            if (retryTimeoutRef.current) {
                clearTimeout(retryTimeoutRef.current);
            }
            if (stepTimeoutRef.current) {
                clearTimeout(stepTimeoutRef.current);
            }
        };
    }, []);

    // 완료되면 결과 페이지로 이동
    useEffect(() => {
        const storage = availablePendingTargetStorage();
        if (storage) {
            clearPendingAnalysisTargetForTerminalState(storage, data?.status);
        }
        if (data?.status === 'completed') {
            const pipeline = devLive ? '?devAnalysis=live' : data.pipelineVersion === 'v2' ? '?pipeline=v2' : '';
            router.push(`/result/${requestId}${pipeline}`);
        }
    }, [data?.pipelineVersion, data?.status, devLive, requestId, router]);

    const handleLogout = async () => {
        try {
            const signedOut = await signOutAndClearPendingAnalysisTarget(
                availablePendingTargetStorage(),
            );
            if (signedOut) {
                router.push('/');
            }
        } catch (err) {
            console.error('Logout failed:', err);
        }
    };

    if (loading) {
        return (
            <div className="flex min-h-dvh items-center justify-center" role="status">
                <div className="h-8 w-8 animate-spin rounded-full border-2 border-blood border-t-transparent" aria-hidden="true" />
                <span className="sr-only">진행 상황을 불러오고 있습니다.</span>
            </div>
        );
    }

    const retryButton = (
        <button
            type="button"
            onClick={() => void refetch()}
            disabled={refreshing}
            className="min-h-11 shrink-0 border border-line-2 px-5 py-2.5 text-[14px] font-bold text-fg transition-colors hover:border-fg-dim hover:bg-panel disabled:cursor-wait disabled:opacity-60"
        >
            {refreshing ? '조회 중…' : '다시 조회'}
        </button>
    );

    if (!data) {
        const transient = errorKind === 'transient';
        const unauthorized = errorKind === 'unauthorized';
        return (
            <div className="flex min-h-dvh flex-col items-center justify-center px-5">
                <CaseCard className="w-full max-w-[400px] p-7 text-center">
                    <h1 className="text-[22px] font-extrabold tracking-tight text-fg">
                        {transient ? '진행 상황을 확인하지 못했어요' : unauthorized ? '다시 로그인해주세요' : '판독 요청을 확인할 수 없어요'}
                    </h1>
                    <p data-amp-mask className="mt-3 text-[14px] leading-relaxed text-fg-dim" role="status">
                        {error || '판독 요청을 찾을 수 없습니다.'}
                    </p>
                    <div className="mt-7">
                        {transient ? retryButton : (
                            <PrimaryButton onClick={() => router.push(unauthorized
                                ? `/login?redirectTo=${encodeURIComponent(`/progress/${requestId}`)}`
                                : '/analyze')}>
                                {unauthorized ? '로그인하기' : '새 분석 시작하기'}
                            </PrimaryButton>
                        )}
                    </div>
                </CaseCard>
            </div>
        );
    }

    if (data.status === 'failed') {
        return <AnalysisProgressFailureScreen data={data} onStartAgain={() => router.push('/analyze')} />;
    }

    return <AnalysisProgressScreen
        data={data}
        synthetic={synthetic}
        devLive={devLive}
        onLogout={handleLogout}
        paidDuration={analysisDurationProgressCopy(false, paidContext.expectedMaxMinutes)}
        resultEmailNotificationAvailable={paidContext.resultEmailNotificationAvailable}
        refreshError={errorKind === 'transient' ? error : null}
        retryButton={retryButton}
    />;
}
