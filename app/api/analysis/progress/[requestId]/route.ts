import type { User } from '@supabase/supabase-js';
import { z } from 'zod';
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { isDevLiveAnalysisRequest, withDevLiveRead } from '@/lib/services/dev-ui/live-analysis';
import { shouldHandleDevUiRequest } from '@/lib/services/dev-ui/routes';
import {
    ANALYSIS_V2_SCHEMA_VERSION,
    progressMutualReviewV1Schema,
    progressReadV1Schema,
} from '@/lib/contracts/analysis-v2';
import { createSupabaseAnalysisV2DagStateStore } from '@/lib/services/analysis/v2-dag-state-store';
import { analysisV2ProgressStore } from '@/lib/services/analysis/v2-progress-store';
import { demoResponseHeaders, isDemoOperator, projectDemoProgress } from '@/lib/services/demo-analysis/demo-analysis';
import { demoAnalysisStore } from '@/lib/services/demo-analysis/store';
import { loadDemoFixtureForVersion } from '@/lib/services/demo-analysis/fixture-store';
import {
    AccountPrincipalAdmissionError,
    requireActiveAccountClassification,
} from '@/lib/services/identity/account-principal-store';
import { isAnalysisResultAuthoritativelyPublished } from '@/lib/services/analysis/result-publication-authority';
import { loadLatestEarlybirdOrder } from '@/lib/services/earlybird/order-status';

const requestIdSchema = z.string().uuid();
const sequenceSchema = z.string().regex(/^\d{1,16}$/).transform(Number)
    .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));
const limitSchema = z.string().regex(/^\d{1,3}$/).transform(Number)
    .pipe(z.number().int().min(1).max(200));
const reviewStampSchema = z.union([z.literal('-1').transform(() => -1), sequenceSchema]);
const pendingTrack = { state: 'pending', stageCode: 'PENDING', done: 0, total: 0, progressBp: 0 } as const;
const pendingTracks = { relationshipAi: pendingTrack, interactions: pendingTrack, finalization: pendingTrack };

const PRIVATE_NO_STORE_HEADERS = {
    'Cache-Control': 'private, no-store, max-age=0',
    Vary: 'Cookie',
} as const;

function json(body: unknown, status: number) {
    return NextResponse.json(body, {
        status,
        headers: PRIVATE_NO_STORE_HEADERS,
    });
}

function demoJson(body: unknown, status: number) {
    return NextResponse.json(body, { status, headers: demoResponseHeaders() });
}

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

async function loadPaidFailureOrder(userId: string, requestId: string) {
    const order = await loadLatestEarlybirdOrder(userId, undefined, undefined, requestId).catch(() => null);
    return order?.acceptedAt ? {
        orderId: order.orderId,
        planId: order.planId,
        outcome: order.analysisFailure ?? null,
    } : undefined;
}

async function handleGET(
    request: Request,
    { params }: { params: Promise<{ requestId: string }> },
    verifiedDevUser?: User,
) {
    let demoRecognized = false;
    try {
        const requestId = requestIdSchema.safeParse((await params).requestId);
        if (!requestId.success) {
            return json({ error: 'Invalid progress request.' }, 400);
        }
        const url = new URL(request.url);
        const includePaidFailure = !verifiedDevUser && url.searchParams.get('includePaidFailure') === '1';

        const { data: { user }, error } = verifiedDevUser
            ? { data: { user: verifiedDevUser }, error: null }
            : await (await createClient()).auth.getUser();
        if (error || !user) {
            return json({ error: 'Authentication required.' }, 401);
        }

        try {
            await requireActiveAccountClassification(user.id);
        } catch (accountError) {
            if (accountError instanceof AccountPrincipalAdmissionError) {
                return json({ error: 'Account unavailable.' }, 403);
            }
            throw accountError;
        }

        const demo = verifiedDevUser ? null : await demoAnalysisStore.findForOwner(requestId.data, user.id);
        demoRecognized = demo !== null;

        const afterSequence = url.searchParams.has('afterSeq')
            ? sequenceSchema.safeParse(url.searchParams.get('afterSeq'))
            : { success: true as const, data: 0 };
        const eventLimit = url.searchParams.has('limit')
            ? limitSchema.safeParse(url.searchParams.get('limit'))
            : { success: true as const, data: 100 };
        const reviewStamp = url.searchParams.has('reviewAfterDone')
            ? reviewStampSchema.safeParse(url.searchParams.get('reviewAfterDone'))
            : { success: true as const, data: null };
        if (!afterSequence.success || !eventLimit.success || !reviewStamp.success) {
            return demoRecognized
                ? demoJson({ error: 'Invalid progress request.' }, 400)
                : json({ error: 'Invalid progress request.' }, 400);
        }

        if (demo) {
            if (demo.user_id !== user.id || !isDemoOperator(user.id) || !demo.started_at) return demoJson({ error: 'Analysis progress not found.' }, 404);
            const fixture = await loadDemoFixtureForVersion(demo.fixture_version);
            if (!fixture) return demoJson({ error: 'Demo fixture is unavailable.' }, 503);
            const progress = projectDemoProgress({
                requestId: demo.id,
                fixtureVersion: demo.fixture_version,
                startedAt: new Date(demo.started_at),
                durationSeconds: demo.duration_seconds,
                now: new Date(),
                afterSequence: afterSequence.data,
                eventLimit: eventLimit.data,
                fixture: fixture.fixture,
            });
            return demoJson({ schemaVersion: ANALYSIS_V2_SCHEMA_VERSION, ...progress }, 200);
        }

        const progress = await analysisV2ProgressStore.loadForOwner({
            requestId: requestId.data,
            userId: user.id,
            afterSequence: afterSequence.data,
            eventLimit: eventLimit.data,
            includeCandidateMedia: true,
        });
        if (!progress) {
            // A paid order can navigate here as soon as its request exists.
            // The worker creates the first progress snapshot after dispatch.
            const ownerRequest = supabaseAdmin.from('analysis_requests')
                .select('id, status')
                .eq('id', requestId.data)
                .eq('user_id', user.id)
                .eq('pipeline_version', 'v2');
            const { data: queued, error: lookupError } = await (includePaidFailure
                ? ownerRequest.or('and(background_processing.eq.true,status.in.(pending,processing)),status.eq.failed')
                : ownerRequest.eq('background_processing', true).in('status', ['pending', 'processing'])
            ).maybeSingle();
            if (lookupError) throw lookupError;
            if (!queued) return json({ error: 'Analysis progress not found.' }, 404);
            const status = queued.status === 'failed' ? 'failed' : 'queued';
            const paidFailureOrder = status === 'failed' && includePaidFailure
                ? await loadPaidFailureOrder(user.id, requestId.data)
                : undefined;
            return json(progressReadV1Schema.parse({
                schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
                snapshot: {
                    schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
                    requestId: requestId.data,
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
                ...(paidFailureOrder ? { paidFailureOrder } : {}),
            }), 200);
        }

        const publicationAuthorized = progress.snapshot.status !== 'completed'
            || await isAnalysisResultAuthoritativelyPublished(requestId.data);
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
        const paidFailureOrder = pendingProgress.snapshot.status === 'failed' && includePaidFailure
            ? await loadPaidFailureOrder(user.id, requestId.data)
            : undefined;
        const response = progressReadV1Schema.parse({
            schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
            ...pendingProgress,
            ...(paidFailureOrder ? { paidFailureOrder } : {}),
        });
        const done = response.snapshot.tracks.relationshipAi.done;
        if (reviewStamp.data !== null && response.snapshot.status === 'processing'
            && done > 0 && done !== reviewStamp.data) {
            const mutualReview = await loadMutualReview(requestId.data);
            if (mutualReview) {
                return json({ ...response, snapshot: { ...response.snapshot, mutualReview } }, 200);
            }
        }
        return json(response, 200);
    } catch {
        console.error('[analysis-v2-progress] owner progress read failed');
        return demoRecognized
            ? demoJson({ error: 'Progress could not be loaded.' }, 500)
            : json({ error: 'Progress could not be loaded.' }, 500);
    }
}

export async function GET(
    request: Request,
    routeContext: { params: Promise<{ requestId: string }> },
) {
    if (isDevLiveAnalysisRequest(request)) {
        return withDevLiveRead(request, { requestId: (await routeContext.params).requestId },
            user => handleGET(request, routeContext, user));
    }
    if (shouldHandleDevUiRequest(request)) {
        return json({ code: 'DEV_UI_ROUTE_DISABLED' }, 403);
    }
    return handleGET(request, routeContext);
}
