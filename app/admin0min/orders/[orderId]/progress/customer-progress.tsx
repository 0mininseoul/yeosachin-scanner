'use client';

import { useEffect, useState } from 'react';
import { AnalysisProgressFailureScreen, AnalysisProgressScreen } from '@/components/analysis-progress-screen';
import { adminOrderProgressScreenSchema } from '@/lib/contracts/admin-order-progress';
import type { ProgressEventV1, ProgressSnapshotV1 } from '@/lib/contracts/analysis-v2';
import { analysisDurationProgressCopy } from '@/lib/services/analysis/owner-view-presentation';
import { analysisV2ProgressScreenState, displayInputForSnapshot, progressPercentFromBasisPoints, type AnalysisProgress } from '@/lib/services/analysis/progress-screen-state';
import { createProgressDisplayState, pauseProgressDisplay, updateProgressDisplay } from '@/lib/services/analysis/v2-progress-display';
import { mergeProgressEvents, shouldApplyProgressRevision } from '@/lib/services/analysis/v2-progress-client-state';
import { ConsoleRequestError, errorMessage, requestJson } from '@/app/admin/console/console-data';

const POLL_MS = 5_000;
const TIMEOUT_MS = 10_000;

export function CustomerProgress({ orderId }: { orderId: string }) {
    const [analysis, setAnalysis] = useState<AnalysisProgress>();
    const [duration, setDuration] = useState<number | null>(null);
    const [notice, setNotice] = useState('진행 상황을 불러오고 있습니다.');
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let snapshot: ProgressSnapshotV1 | undefined;
        let events: ProgressEventV1[] = [];
        let mutualReview: ProgressSnapshotV1['mutualReview'];
        let reviewedThrough = -1;
        let display = createProgressDisplayState();
        let stopped = false;
        let checking = false;

        async function check() {
            if (stopped || checking || controller.signal.aborted || document.visibilityState === 'hidden') return;
            clearTimeout(timer);
            checking = true;
            const attempt = new AbortController();
            const abort = () => attempt.abort();
            const deadline = setTimeout(abort, TIMEOUT_MS);
            controller.signal.addEventListener('abort', abort, { once: true });
            try {
                const query = new URLSearchParams({ view: 'customer' });
                if (snapshot) {
                    query.set('currentRequest', snapshot.requestId);
                    query.set('afterSeq', String(events.at(-1)?.seq ?? 0));
                    query.set('reviewAfterDone', String(reviewedThrough));
                }
                const result = await requestJson(
                    `/api/admin/orders/${encodeURIComponent(orderId)}/progress?${query}`,
                    adminOrderProgressScreenSchema, { signal: attempt.signal },
                );
                if (controller.signal.aborted) return;
                setError(null);
                if (result.kind !== 'progress') {
                    snapshot = undefined;
                    stopped = result.kind !== 'waiting';
                    setAnalysis(undefined);
                    setNotice(result.message);
                    return;
                }
                const next = result.progress.snapshot;
                if (snapshot?.requestId === next.requestId && !shouldApplyProgressRevision(snapshot.revision, next.revision)) return;
                if (snapshot?.requestId !== next.requestId || next.publicationLagReset) {
                    events = [];
                    mutualReview = undefined;
                    reviewedThrough = -1;
                    display = createProgressDisplayState();
                }
                snapshot = next;
                events = mergeProgressEvents(events, result.progress.events);
                if (next.mutualReview) {
                    mutualReview = next.mutualReview;
                    reviewedThrough = next.tracks.relationshipAi.done;
                }
                display = updateProgressDisplay(display, displayInputForSnapshot(next, Date.now(), document.visibilityState === 'visible'));
                setDuration(result.expectedAnalysisMaxMinutes);
                setAnalysis(analysisV2ProgressScreenState(result.progress, display.displayProgressBp, events, mutualReview));
            } catch (caught) {
                if (controller.signal.aborted) return;
                stopped = caught instanceof ConsoleRequestError && [401, 403, 404].includes(caught.status);
                if (stopped) {
                    snapshot = undefined;
                    setAnalysis(undefined);
                    setNotice('');
                }
                setError(attempt.signal.aborted ? '서버 응답이 지연되고 있습니다. 다시 확인합니다.' : errorMessage(caught));
            } finally {
                checking = false;
                clearTimeout(deadline);
                controller.signal.removeEventListener('abort', abort);
                if (!stopped && !controller.signal.aborted) timer = setTimeout(() => void check(), POLL_MS);
            }
        }

        const visibilityChanged = () => {
            if (document.visibilityState === 'visible') void check();
            else display = pauseProgressDisplay(display, Date.now());
        };
        const animation = window.setInterval(() => {
            if (!snapshot || document.visibilityState !== 'visible' || !['processing', 'queued'].includes(snapshot.status)) return;
            const prev = progressPercentFromBasisPoints(display.displayProgressBp);
            display = updateProgressDisplay(display, displayInputForSnapshot(snapshot, Date.now(), true));
            const percent = progressPercentFromBasisPoints(display.displayProgressBp);
            if (prev !== percent) setAnalysis(current => current ? { ...current, progress: percent } : current);
        }, 250);
        document.addEventListener('visibilitychange', visibilityChanged);
        void check();
        return () => {
            controller.abort();
            clearTimeout(timer);
            window.clearInterval(animation);
            document.removeEventListener('visibilitychange', visibilityChanged);
        };
    }, [orderId]);

    if (!analysis) {
        return <main className="mx-auto max-w-[460px] px-5 pt-8">
            <p role="status">{error ?? notice}</p>
        </main>;
    }
    if (analysis.status === 'failed') {
        return <AnalysisProgressFailureScreen data={analysis} refreshError={error} />;
    }
    return <AnalysisProgressScreen
        data={analysis}
        refreshError={error}
        paidDuration={analysisDurationProgressCopy(false, duration)}
    />;
}
