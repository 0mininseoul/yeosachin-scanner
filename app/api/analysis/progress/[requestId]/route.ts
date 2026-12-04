import type { User } from '@supabase/supabase-js';
import { z } from 'zod';
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { isDevLiveAnalysisRequest, withDevLiveRead } from '@/lib/services/dev-ui/live-analysis';
import { shouldHandleDevUiRequest } from '@/lib/services/dev-ui/routes';
import {
    ANALYSIS_V2_SCHEMA_VERSION,
} from '@/lib/contracts/analysis-v2';
import { loadOwnerProgressScreen, loadPaidFailureOrder } from '@/lib/services/analysis/owner-progress-read';
import { demoResponseHeaders, isDemoOperator, projectDemoProgress } from '@/lib/services/demo-analysis/demo-analysis';
import { demoAnalysisStore } from '@/lib/services/demo-analysis/store';
import { loadDemoFixtureForVersion } from '@/lib/services/demo-analysis/fixture-store';
import {
    AccountPrincipalAdmissionError,
    requireActiveAccountClassification,
} from '@/lib/services/identity/account-principal-store';

const requestIdSchema = z.string().uuid();
const sequenceSchema = z.string().regex(/^\d{1,16}$/).transform(Number)
    .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));
const limitSchema = z.string().regex(/^\d{1,3}$/).transform(Number)
    .pipe(z.number().int().min(1).max(200));
const reviewStampSchema = z.union([z.literal('-1').transform(() => -1), sequenceSchema]);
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

        const response = await loadOwnerProgressScreen({
            requestId: requestId.data, userId: user.id,
            afterSequence: afterSequence.data, eventLimit: eventLimit.data, reviewStamp: reviewStamp.data,
            allowFailedRequest: includePaidFailure,
        });
        if (!response) return json({ error: 'Analysis progress not found.' }, 404);
        const paidFailureOrder = includePaidFailure && response.snapshot.status === 'failed'
            ? await loadPaidFailureOrder(user.id, requestId.data)
            : undefined;
        return json(paidFailureOrder ? { ...response, paidFailureOrder } : response, 200);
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
