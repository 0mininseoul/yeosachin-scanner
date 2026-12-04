import 'server-only';

import { supabaseAdmin } from '@/lib/supabase/admin';
import { ANALYSIS_V2_SCHEMA_VERSION, progressMutualReviewV1Schema, progressReadV1Schema } from '@/lib/contracts/analysis-v2';
import { createSupabaseAnalysisV2DagStateStore } from '@/lib/services/analysis/v2-dag-state-store';
import { analysisV2ProgressStore } from '@/lib/services/analysis/v2-progress-store';
import { isAnalysisResultAuthoritativelyPublished } from '@/lib/services/analysis/result-publication-authority';

import { loadLatestEarlybirdOrder } from '@/lib/services/earlybird/order-status';

const pendingTrack = { state: 'pending', stageCode: 'PENDING', done: 0, total: 0, progressBp: 0 } as const;
const pendingTracks = { relationshipAi: pendingTrack, interactions: pendingTrack, finalization: pendingTrack };

async function loadMutualReview(requestId: string) {
    try {
        const state = await createSupabaseAnalysisV2DagStateStore().load(requestId);
        if (!state?.relationships) return undefined;
        const review = progressMutualReviewV1Schema.safeParse({
            mutualCount: state.relationships.detectedMutualCount,
            reviewedCount: (state.profileAiBatches ?? []).reduce((total, batch) => total + batch.itemCount, 0),
        });
        return review.success ? review.data : undefined;
    } catch {
        // Supplemental display counts must not interrupt the owner progress read.
        return undefined;
    }
}

// Callers must authorize access to the owner before invoking this read.
export async function loadOwnerProgressScreen({
    requestId, userId, afterSequence, eventLimit, reviewStamp, allowFailedRequest,
}: {
    requestId: string;
    userId: string;
    afterSequence: number;
    eventLimit: number;
    reviewStamp: number | null;
    allowFailedRequest: boolean;
}) {
    const progress = await analysisV2ProgressStore.loadForOwner({
        requestId,
        userId,
        afterSequence,
        eventLimit,
        includeCandidateMedia: true,
    });
    if (!progress) {
        // A paid order can navigate here as soon as its request exists.
        // The worker creates the first progress snapshot after dispatch.
        const ownerRequest = supabaseAdmin.from('analysis_requests')
            .select('id, status')
            .eq('id', requestId)
            .eq('user_id', userId)
            .eq('pipeline_version', 'v2');
        const { data: queued, error: lookupError } = await (allowFailedRequest
            ? ownerRequest.or('and(background_processing.eq.true,status.in.(pending,processing)),status.eq.failed')
            : ownerRequest.eq('background_processing', true).in('status', ['pending', 'processing'])
        ).maybeSingle();
        if (lookupError) throw lookupError;
        if (!queued) return null;
        const status = queued.status === 'failed' ? 'failed' : 'queued';
        return progressReadV1Schema.parse({
            schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
            snapshot: {
                schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
                requestId,
                revision: 0,
                status,
                progressBp: 0,
                backgroundProcessing: status === 'queued',
                tracks: pendingTracks,
                activeProfile: null,
                candidateMedia: [],
                etaRange: null,
                lastEventSeq: 0,
            },
            events: [],
        });
    }

    const publicationAuthorized = progress.snapshot.status !== 'completed'
        || await isAnalysisResultAuthoritativelyPublished(requestId);
    const pendingProgress = !publicationAuthorized && progress.snapshot.status === 'completed'
        ? {
            ...progress,
            snapshot: {
                ...progress.snapshot,
                status: 'queued' as const,
                progressBp: 0,
                backgroundProcessing: true,
                tracks: pendingTracks,
                activeProfile: null,
                candidateMedia: [],
                etaRange: null,
                lastEventSeq: 0,
                publicationLagReset: true,
            },
            events: [],
        }
        : progress;
    const response = progressReadV1Schema.parse({
        schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
        ...pendingProgress,
    });
    const done = response.snapshot.tracks.relationshipAi.done;
    if (reviewStamp !== null && response.snapshot.status === 'processing'
        && done > 0 && done !== reviewStamp) {
        const mutualReview = await loadMutualReview(requestId);
        if (mutualReview) {
            return { ...response, snapshot: { ...response.snapshot, mutualReview } };
        }
    }
    return response;
}

export async function loadPaidFailureOrder(userId: string, requestId: string, orderId?: string) {
    const order = await loadLatestEarlybirdOrder(userId, undefined, orderId, requestId).catch(() => null);
    return order?.acceptedAt ? {
        orderId: order.orderId,
        planId: order.planId,
        outcome: order.analysisFailure ?? null,
    } : undefined;
}
