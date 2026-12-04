import type { ProgressEventV1, ProgressReadV1, ProgressSnapshotV1 } from '@/lib/contracts/analysis-v2';
import { analysisV2ProgressCopy } from '@/lib/services/analysis/owner-view-presentation';
import { activeProgressTrackId, nextProgressCheckpointBp, type ProgressDisplayInput } from '@/lib/services/analysis/v2-progress-display';

export interface AnalysisProgress {
    id: string;
    pipelineVersion: 'v1' | 'v2';
    status: 'pending' | 'processing' | 'completed' | 'failed';
    progress: number;
    progressStep: string | null;
    errorMessage: string | null;
    backgroundProcessing: boolean;
    demo: boolean;
    tracks: ProgressSnapshotV1['tracks'] | null;
    activeProfile: ProgressSnapshotV1['activeProfile'];
    candidateMedia: ProgressSnapshotV1['candidateMedia'];
    mutualReview: ProgressSnapshotV1['mutualReview'];
    etaRange: ProgressSnapshotV1['etaRange'];
    publicationLagReset: boolean;
    events: ProgressEventV1[];
    paidFailureOrder?: ProgressReadV1['paidFailureOrder'];
}

function mapV2Status(status: ProgressSnapshotV1['status']): AnalysisProgress['status'] {
    if (status === 'queued') return 'pending';
    if (status === 'upgrade_required') return 'failed';
    return status;
}

export function displayInputForSnapshot(
    snapshot: ProgressSnapshotV1,
    nowMs: number,
    visible: boolean,
): ProgressDisplayInput {
    const active = snapshot.activeProfile;
    const activeTrackId = activeProgressTrackId(snapshot.tracks);
    const activeTrack = activeTrackId ? snapshot.tracks[activeTrackId] : null;
    return {
        confirmedProgressBp: snapshot.progressBp,
        tracks: snapshot.tracks,
        nextCheckpointBp: nextProgressCheckpointBp(snapshot.tracks),
        status: snapshot.status,
        nowMs,
        visible,
        activeTrackId,
        activeStageCode: activeTrack?.stageCode ?? null,
        currentOrdinal: active?.currentOrdinal ?? null,
        totalCount: active?.totalCount ?? null,
        callPhase: active?.callPhase ?? null,
        publicationLagReset: snapshot.publicationLagReset === true,
        signalKey: JSON.stringify([
            snapshot.revision,
            active?.candidateKey ?? null,
            active?.maskedUsername ?? null,
            active?.currentOrdinal ?? null,
            active?.totalCount ?? null,
            active?.callPhase ?? null,
        ]),
    };
}

export function progressPercentFromBasisPoints(progressBp: number): number {
    return Math.min(100, Math.floor(progressBp / 100));
}

export function analysisV2ProgressScreenState(
    progress: ProgressReadV1,
    displayProgressBp: number,
    retainedEvents: ProgressEventV1[],
    mutualReview: ProgressSnapshotV1['mutualReview'],
    demo = false,
): AnalysisProgress {
    return {
        id: progress.snapshot.requestId,
        pipelineVersion: 'v2',
        status: mapV2Status(progress.snapshot.status),
        progress: progressPercentFromBasisPoints(displayProgressBp),
        progressStep: analysisV2ProgressCopy({
            status: progress.snapshot.status,
            tracks: progress.snapshot.tracks,
            events: retainedEvents,
            activeProfile: progress.snapshot.activeProfile,
        }),
        errorMessage: progress.snapshot.status === 'upgrade_required'
            ? '현재 계정 규모에 맞는 플랜을 다시 확인해주세요.'
            : progress.snapshot.status === 'failed'
                ? '판독 처리 중 오류가 발생했습니다.'
                : null,
        backgroundProcessing: progress.snapshot.backgroundProcessing,
        demo,
        tracks: progress.snapshot.tracks,
        activeProfile: progress.snapshot.activeProfile,
        candidateMedia: progress.snapshot.candidateMedia,
        mutualReview,
        etaRange: progress.snapshot.etaRange,
        publicationLagReset: progress.snapshot.publicationLagReset === true,
        events: retainedEvents,
        paidFailureOrder: progress.paidFailureOrder,
    };
}
