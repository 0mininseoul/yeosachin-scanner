'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
    progressReadV1Schema,
    type ProgressEventV1,
    type ProgressSnapshotV1,
} from '@/lib/contracts/analysis-v2';
import { analysisV2ProgressScreenState, displayInputForSnapshot, progressPercentFromBasisPoints, type AnalysisProgress } from '@/lib/services/analysis/progress-screen-state';
import {
    mergeProgressEvents,
    shouldApplyProgressRevision,
} from '@/lib/services/analysis/v2-progress-client-state';
import {
    createProgressDisplayState,
    pauseProgressDisplay,
    updateProgressDisplay,
    type ProgressDisplayInput,
    type ProgressDisplayState,
} from '@/lib/services/analysis/v2-progress-display';
import { createClient } from '@/lib/supabase/client';
import { isDevUiPresentation } from '@/lib/constants/dev-ui';
import { captureExceptionSafely } from '@/lib/observability/sentry-capture';

type TeardownErrorReporter = (message?: unknown, ...optionalParams: unknown[]) => void;

type ProgressReadErrorKind = 'transient' | 'not_found' | 'unauthorized' | 'forbidden';

class ProgressReadError extends Error {
    constructor(readonly status: number) {
        super(`Analysis status request failed (${status}).`);
    }
}

function progressReadFailure(error: unknown): { kind: ProgressReadErrorKind; message: string } {
    if (error instanceof ProgressReadError) {
        if (error.status === 404) {
            return { kind: 'not_found', message: '판독 요청을 찾을 수 없습니다.' };
        }
        if (error.status === 401) {
            return { kind: 'unauthorized', message: '진행 상황을 확인하려면 다시 로그인해주세요.' };
        }
        if (error.status === 403) {
            return { kind: 'forbidden', message: '이 판독 요청에 접근할 수 없습니다.' };
        }
    }
    return { kind: 'transient', message: '진행 상황을 불러오지 못했어요. 잠시 후 다시 조회해주세요.' };
}

function isAbortError(error: unknown): boolean {
    return typeof error === 'object'
        && error !== null
        && 'name' in error
        && error.name === 'AbortError';
}

// Supabase can reject channel removal while React is tearing down the page.
// That cancellation is expected; every other cleanup failure remains observable.
export function reportAnalysisProgressChannelTeardownError(
    error: unknown,
    report: TeardownErrorReporter = console.error,
): void {
    if (isAbortError(error)) return;
    report('Failed to remove analysis progress channel:', error);
    captureExceptionSafely(error);
}

export function disposeAnalysisProgressChannel(
    removeChannel: () => unknown,
): void {
    try {
        void Promise.resolve(removeChannel())
            .catch(reportAnalysisProgressChannelTeardownError);
    } catch (error) {
        reportAnalysisProgressChannelTeardownError(error);
    }
}

export function useAnalysisProgress(requestId: string, devLive = false) {
    const devPresentation = isDevUiPresentation();
    const [data, setData] = useState<AnalysisProgress | null>(null);
    const [outcome, setOutcome] = useState<{
        requestId: string;
        settled: boolean;
        error: string | null;
        errorKind: ProgressReadErrorKind | null;
    }>({ requestId: '', settled: false, error: null, errorKind: null });
    const [fetchingRequestId, setFetchingRequestId] = useState<string | null>(null);
    const v2ProgressUrlRef = useRef<string | null>(null);
    const v2EventsRef = useRef<ProgressEventV1[]>([]);
    const v2LastEventSeqRef = useRef(0);
    const v2RevisionRef = useRef(-1);
    const v2MutualReviewRef = useRef<{
        done: number;
        counts: NonNullable<ProgressSnapshotV1['mutualReview']>;
    } | null>(null);
    const fetchQueuedRef = useRef(false);
    const v2DisplayStateRef = useRef<ProgressDisplayState>(
        createProgressDisplayState()
    );
    const v2DisplayInputRef = useRef<Omit<ProgressDisplayInput, 'nowMs' | 'visible'> | null>(null);
    const analyticsEligibleRef = useRef(true);
    const activeRequestIdRef = useRef<string | null>(null);
    const fetchInFlightRef = useRef<{
        requestId: string;
        controller: AbortController;
        promise: Promise<void>;
    } | null>(null);
    const fetchDataRef = useRef<() => Promise<void>>(() => Promise.resolve());
    const supabase = useMemo(() => devPresentation ? null : createClient(), [devPresentation]);

    const fetchData = useCallback((): Promise<void> => {
        if (activeRequestIdRef.current !== requestId) return Promise.resolve();
        const current = fetchInFlightRef.current;
        if (current?.requestId === requestId && !current.controller.signal.aborted) {
            fetchQueuedRef.current = true;
            return current.promise;
        }
        current?.controller.abort();

        const controller = new AbortController();
        const isCurrent = () => !controller.signal.aborted && activeRequestIdRef.current === requestId;
        setFetchingRequestId(requestId);
        const run = async () => {
            try {
                const progressUrl = v2ProgressUrlRef.current;
                const pagination = `afterSeq=${v2LastEventSeqRef.current}&limit=200`;
                const reviewCursor = `&reviewAfterDone=${v2MutualReviewRef.current?.done ?? -1}`
                    + (devLive ? '' : '&includePaidFailure=1');
                let response = await fetch(
                    progressUrl
                        ? `${progressUrl}${devLive ? '?devAnalysis=live&' : '?'}${pagination}${
                            progressUrl.startsWith('/api/analysis/progress/') ? reviewCursor : ''
                        }`
                        : `/api/analysis/status/${encodeURIComponent(requestId)}`,
                    { cache: 'no-store', signal: controller.signal }
                );
                if (!isCurrent()) return;
                // Classify status before parsing: gateways and auth failures may
                // return HTML or an empty body instead of a JSON envelope.
                if (!response.ok && response.status !== 409) throw new ProgressReadError(response.status);
                let payload = await response.json() as Record<string, unknown>;
                if (!isCurrent()) return;
                analyticsEligibleRef.current = response.headers.get('x-analytics-eligible') !== '0';
                if (
                    response.status === 409
                    && payload.code === 'V2_ROUTE_REQUIRED'
                    && payload.pipelineVersion === 'v2'
                    && typeof payload.progressUrl === 'string'
                    && payload.progressUrl.startsWith('/api/analysis/progress/')
                ) {
                    v2ProgressUrlRef.current = payload.progressUrl;
                    response = await fetch(
                        `${payload.progressUrl}?${pagination}${reviewCursor}`,
                        { cache: 'no-store', signal: controller.signal }
                    );
                    if (!isCurrent()) return;
                    if (!response.ok) throw new ProgressReadError(response.status);
                    payload = await response.json() as Record<string, unknown>;
                    if (!isCurrent()) return;
                    analyticsEligibleRef.current = response.headers.get('x-analytics-eligible') !== '0';
                }
                if (!response.ok) {
                    throw new ProgressReadError(response.status);
                }

                if (v2ProgressUrlRef.current) {
                    const parsed = progressReadV1Schema.safeParse(payload);
                    if (!parsed.success) {
                        throw new Error('Analysis progress response did not match the V2 contract.');
                    }
                    const progress = parsed.data;
                    if (progress.snapshot.requestId !== requestId) {
                        throw new Error('Analysis progress response did not match the requested resource.');
                    }
                    // A successful read recovers connectivity even when the
                    // server returns an older revision. Never regress the view.
                    setOutcome({ requestId, settled: true, error: null, errorKind: null });
                    if (!shouldApplyProgressRevision(
                        v2RevisionRef.current,
                        progress.snapshot.revision
                    )) {
                        return;
                    }
                    if (progress.snapshot.publicationLagReset === true) {
                        // The route deliberately hides a completed snapshot
                        // while publication catches up. Drop local history and
                        // reset the cursor with the queued snapshot so a later
                        // authoritative read starts from the reset boundary.
                        v2EventsRef.current = [];
                        v2LastEventSeqRef.current = 0;
                        v2MutualReviewRef.current = null;
                    } else {
                        if (progress.snapshot.mutualReview) {
                            v2MutualReviewRef.current = {
                                done: progress.snapshot.tracks.relationshipAi.done,
                                counts: progress.snapshot.mutualReview,
                            };
                        }
                        if (progress.events.length > 0) {
                            v2LastEventSeqRef.current = Math.max(
                                v2LastEventSeqRef.current,
                                progress.events.at(-1)!.seq
                            );
                            v2EventsRef.current = mergeProgressEvents(
                                v2EventsRef.current,
                                progress.events
                            );
                        }
                    }
                    const retainedEvents = v2EventsRef.current;
                    v2RevisionRef.current = progress.snapshot.revision;
                    const displayInput = displayInputForSnapshot(
                        progress.snapshot,
                        Date.now(),
                        document.visibilityState === 'visible',
                    );
                    v2DisplayInputRef.current = displayInput;
                    v2DisplayStateRef.current = updateProgressDisplay(
                        v2DisplayStateRef.current,
                        displayInput,
                    );
                    setData(analysisV2ProgressScreenState(
                        progress,
                        v2DisplayStateRef.current.displayProgressBp,
                        retainedEvents,
                        v2MutualReviewRef.current?.counts,
                        response.headers.get('x-analytics-eligible') === '0',
                    ));
                    return;
                }

                const analysisRequest = payload as unknown as {
                    requestId: string;
                    pipelineVersion: 'v1';
                    status: AnalysisProgress['status'];
                    progress: number;
                    progressStep: string | null;
                    errorMessage: string | null;
                    backgroundProcessing: boolean;
                };

                if (analysisRequest.requestId !== requestId) {
                    throw new Error('Analysis status response did not match the requested resource.');
                }

                setData({
                    id: analysisRequest.requestId,
                    pipelineVersion: analysisRequest.pipelineVersion,
                    status: analysisRequest.status,
                    progress: analysisRequest.progress,
                    progressStep: analysisRequest.progressStep,
                    errorMessage: analysisRequest.errorMessage,
                    backgroundProcessing: analysisRequest.backgroundProcessing === true,
                    demo: false,
                    tracks: null,
                    activeProfile: null,
                    candidateMedia: [],
                    mutualReview: undefined,
                    etaRange: null,
                    publicationLagReset: false,
                    events: [],
                });
                setOutcome({ requestId, settled: true, error: null, errorKind: null });
            } catch (err) {
                if (!isCurrent()) return;
                const failure = progressReadFailure(err);
                if (failure.kind !== 'transient') {
                    // Do not keep showing owner data after access is revoked or
                    // the resource is definitively absent.
                    setData(null);
                    v2EventsRef.current = [];
                    v2LastEventSeqRef.current = 0;
                    v2RevisionRef.current = -1;
                    v2MutualReviewRef.current = null;
                    v2DisplayInputRef.current = null;
                    v2DisplayStateRef.current = createProgressDisplayState();
                    fetchQueuedRef.current = false;
                }
                setOutcome({ requestId, settled: true, error: failure.message, errorKind: failure.kind });
            }
        };

        const promise = run().finally(() => {
            if (fetchInFlightRef.current?.promise !== promise) return;
            fetchInFlightRef.current = null;
            if (isCurrent()) setFetchingRequestId(null);
            const shouldRefetch = fetchQueuedRef.current;
            fetchQueuedRef.current = false;
            if (shouldRefetch && activeRequestIdRef.current === requestId) {
                void fetchDataRef.current();
            }
        });
        fetchInFlightRef.current = { requestId, controller, promise };
        return promise;
    }, [devLive, requestId]);

    useEffect(() => {
        fetchDataRef.current = fetchData;
    }, [fetchData]);

    useEffect(() => {
        activeRequestIdRef.current = requestId;
        fetchInFlightRef.current?.controller.abort();
        setData(null);
        setOutcome({ requestId, settled: false, error: null, errorKind: null });
        v2ProgressUrlRef.current = devPresentation
            ? `/api/analysis/${devLive ? 'progress' : 'v2/progress'}/${encodeURIComponent(requestId)}`
            : null;
        v2EventsRef.current = [];
        v2LastEventSeqRef.current = 0;
        v2RevisionRef.current = -1;
        v2MutualReviewRef.current = null;
        fetchQueuedRef.current = false;
        v2DisplayStateRef.current = createProgressDisplayState();
        v2DisplayInputRef.current = null;
        void fetchData();
        return () => {
            if (activeRequestIdRef.current === requestId) {
                activeRequestIdRef.current = null;
            }
            const inFlight = fetchInFlightRef.current;
            if (inFlight?.requestId === requestId) inFlight.controller.abort();
        };
    }, [devLive, devPresentation, fetchData, requestId]);

    const currentData = data?.id === requestId ? data : null;
    const currentOutcome = outcome.requestId === requestId ? outcome : null;
    const readBlocked = currentOutcome?.errorKind != null && currentOutcome.errorKind !== 'transient';

    // Manual retries share the in-flight GET without queuing another read.
    // Realtime/poll updates retain their existing coalesced follow-up read.
    const refetch = useCallback(() => {
        const current = fetchInFlightRef.current;
        if (current?.requestId === requestId && !current.controller.signal.aborted) return current.promise;
        return fetchData();
    }, [fetchData, requestId]);

    useEffect(() => {
        if (
            !supabase
            || currentData?.pipelineVersion !== 'v2'
            || currentData.status === 'completed'
            || currentData.status === 'failed'
        ) return;

        const refreshIfVisible = () => {
            if (document.visibilityState === 'visible') void fetchData();
        };
        const channel = supabase
            .channel(`analysis-v2-progress:${requestId}`)
            .on('postgres_changes', {
                event: '*',
                schema: 'public',
                table: 'analysis_progress_state',
                filter: `request_id=eq.${requestId}`,
            }, refreshIfVisible)
            .on('postgres_changes', {
                event: 'INSERT',
                schema: 'public',
                table: 'analysis_progress_events',
                filter: `request_id=eq.${requestId}`,
            }, refreshIfVisible)
            .subscribe(status => {
                if (status === 'SUBSCRIBED') refreshIfVisible();
            });

        return () => {
            disposeAnalysisProgressChannel(() => supabase.removeChannel(channel));
        };
    }, [currentData?.pipelineVersion, currentData?.status, fetchData, requestId, supabase]);

    // Ease the presentation between durable checkpoints. This timer is local
    // display work only: it never changes the server snapshot or its revision.
    useEffect(() => {
        if (
            currentData?.pipelineVersion !== 'v2'
            || currentData.status === 'completed'
            || currentData.status === 'failed'
        ) return;
        const tick = () => {
            const base = v2DisplayInputRef.current;
            if (!base) return;
            const previous = v2DisplayStateRef.current;
            const next = updateProgressDisplay(
                previous,
                {
                    ...base,
                    nowMs: Date.now(),
                    visible: document.visibilityState === 'visible',
                },
            );
            v2DisplayStateRef.current = next;
            if (
                progressPercentFromBasisPoints(next.displayProgressBp)
                === progressPercentFromBasisPoints(previous.displayProgressBp)
            ) return;
            setData(previous => previous?.id === requestId
                ? {
                    ...previous,
                    progress: progressPercentFromBasisPoints(next.displayProgressBp),
                }
                : previous);
        };
        const interval = window.setInterval(tick, 250);
        return () => window.clearInterval(interval);
    }, [currentData?.pipelineVersion, currentData?.status, requestId]);

    // Realtime accelerates visible updates; this bounded poll closes any reconnect/event gaps.
    useEffect(() => {
        if (readBlocked || currentData?.status === 'completed' || currentData?.status === 'failed') return;
        const handleVisibility = () => {
            if (document.visibilityState === 'visible') {
                void fetchData();
                return;
            }
            v2DisplayStateRef.current = pauseProgressDisplay(
                v2DisplayStateRef.current,
                Date.now(),
            );
        };
        const refreshIfVisible = () => {
            if (document.visibilityState === 'visible') void fetchData();
        };
        const interval = window.setInterval(refreshIfVisible, 5_000);
        document.addEventListener('visibilitychange', handleVisibility);
        return () => {
            window.clearInterval(interval);
            document.removeEventListener('visibilitychange', handleVisibility);
        };
    }, [currentData?.status, fetchData, readBlocked]);

    return {
        data: currentData,
        loading: currentOutcome?.settled !== true,
        error: currentOutcome?.error ?? null,
        errorKind: currentOutcome?.errorKind ?? null,
        refreshing: fetchingRequestId === requestId,
        refetch,
    };
}
