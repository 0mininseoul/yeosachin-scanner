import 'server-only';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { DEV_UI_APP_ORIGIN } from '@/lib/constants/dev-ui';
import { createClient } from '@/lib/supabase/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { isSameOriginMutation } from '@/lib/services/earlybird/contracts';
import { isDevLiveAnalysisRequest, withDevLiveRead } from '@/lib/services/dev-ui/live-analysis';
import { shouldHandleDevUiRequest } from '@/lib/services/dev-ui/routes';
import {
    preflightStore,
    type PreflightSupabaseClient,
    type StoredPreflight,
} from '@/lib/services/analysis/preflight';
import { readAnonymousAnalysisV2Preflight } from '@/lib/services/analysis/anonymous-preflight';
import { precheckoutBliteTerminalStore } from '@/lib/services/precheckout/blite-store';
import {
    BLITE_PROFILE_RESULT_HEADER,
    BLITE_PROFILE_RESULT_VERSION,
    BLITE_PROFILE_RESULT_VERSIONS,
    bliteViewedScreenSchema,
    parseBliteBrowserStatusV1,
    toBliteStatusV1,
} from '@/lib/services/precheckout/blite-status-contract';

export const maxDuration = 15;

const requestBodySchema = z.object({ preflightId: z.string().uuid() }).strict();
const viewedScreenBodySchema = requestBodySchema.extend({
    screen: bliteViewedScreenSchema,
    viewId: z.string().uuid(),
    showProfileImage: z.boolean().default(false),
});
const noStoreHeaders = { 'Cache-Control': 'no-store' };

function empty(): NextResponse {
    return new NextResponse(null, { status: 204, headers: noStoreHeaders });
}

function statusResponse(value: unknown, status: number): NextResponse {
    const body = parseBliteBrowserStatusV1(value);
    return body === null
        ? empty()
        : NextResponse.json(body, { status, headers: noStoreHeaders });
}

async function anonymousStoredPreflight(
    request: Request,
    preflightId: string,
    client: PreflightSupabaseClient,
): Promise<StoredPreflight | null> {
    const claimToken = request.headers.get('x-preflight-claim-token')?.trim();
    if (!claimToken) return null;
    return readAnonymousAnalysisV2Preflight(preflightId, claimToken, { client });
}

export async function POST(request: Request): Promise<NextResponse> {
    const live = isDevLiveAnalysisRequest(request);
    if (!live && process.env.PRECHECKOUT_BLITE_ENABLED !== 'true') return empty();
    let parsed: z.infer<typeof requestBodySchema>;
    try {
        parsed = requestBodySchema.parse(await request.json());
    } catch {
        return empty();
    }
    try {
        if (live) {
            if (request.headers.get('origin') !== DEV_UI_APP_ORIGIN) return empty();
            return await withDevLiveRead(request, { preflightId: parsed.preflightId },
                user => readStatus(request, parsed.preflightId, user.id));
        }
        if (shouldHandleDevUiRequest(request)) return empty();
        return await readStatus(request, parsed.preflightId);
    } catch {
        return empty();
    }
}

async function readAuthorizedPreflight(request: Request, preflightId: string, verifiedDevUserId?: string) {
    const supabase = await createClient();
    const client = supabase as unknown as PreflightSupabaseClient;
    let userId = verifiedDevUserId;
    if (!userId) {
        const { data: { user }, error } = await supabase.auth.getUser();
        userId = error ? undefined : user?.id;
    }
    return userId
        ? await preflightStore.findForOwner(preflightId, userId, { client })
        : await anonymousStoredPreflight(request, preflightId, client);
}

/** Record which final preview actually appeared, without changing the preflight or cache. */
export async function PUT(request: Request): Promise<NextResponse> {
    if (!isSameOriginMutation(request) || isDevLiveAnalysisRequest(request) || shouldHandleDevUiRequest(request)) {
        return empty();
    }
    try {
        const { preflightId, screen, showProfileImage, viewId } = viewedScreenBodySchema.parse(await request.json());
        const stored = await readAuthorizedPreflight(request, preflightId);
        if (!stored) return empty();
        await supabaseAdmin.rpc('record_admin_preflight_blite_view_v1', {
            p_preflight_id: preflightId,
            p_view_id: viewId,
            p_screen: screen,
            p_image_visible: screen === 'result' && showProfileImage && Boolean(stored.readySnapshot?.target.profileImageUrl),
        });
    } catch {
        // Recording must never delay or change the preview shown to the browser.
    }
    return empty();
}

/** The post total the worker recorded; null when unknown or unreadable, which keeps the generic screen. */
async function recordedTargetPostsCount(preflightId: string): Promise<number | null> {
    try {
        const { data, error } = await supabaseAdmin.from('analysis_preflights')
            .select('target_posts_count')
            .eq('id', preflightId)
            .maybeSingle();
        const value = (data as { target_posts_count?: unknown } | null)?.target_posts_count;
        return !error && Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
    } catch {
        return null;
    }
}

async function readStatus(request: Request, preflightId: string, verifiedDevUserId?: string) {
    const stored = await readAuthorizedPreflight(request, preflightId, verifiedDevUserId);
    if (!stored) return empty();

    const expiresAtMs = Date.parse(stored.expiresAt);
    if (!Number.isFinite(expiresAtMs)) return empty();
    if (stored.status === 'expired' || expiresAtMs <= Date.now()) {
        return statusResponse({ state: 'expired' }, 410);
    }

    if (stored.status === 'pending' || stored.status === 'processing') {
        return statusResponse({
            state: 'parent_pending',
            parentState: stored.status,
            retryAfterMs: 1_000,
        }, 202);
    }

    if (stored.status === 'blocked' || stored.status === 'consumed') {
        return statusResponse({ state: 'terminal' }, 200);
    }
    if (stored.status !== 'ready') {
        return empty();
    }
    if (verifiedDevUserId && process.env.PRECHECKOUT_BLITE_ENABLED !== 'true') {
        return statusResponse({ state: 'unavailable' }, 200);
    }
    const statusReadStartedAtMs = Date.now();
    const durable = await precheckoutBliteTerminalStore.readStatus({
        preflightId,
    });
    // A missing status also covers parents outside the persisted B-lite cohort.
    // Offer a profile result only when the durable read confirms cohort membership.
    if (!durable) return statusResponse({ state: 'unavailable' }, 200);
    const body = parseBliteBrowserStatusV1(toBliteStatusV1(durable));
    if (!body) return empty();
    if (body.state === 'complete') return NextResponse.json(body, { status: 200, headers: noStoreHeaders });

    const snapshot = stored.readySnapshot;
    const profileResultVersion = request.headers.get(BLITE_PROFILE_RESULT_HEADER);
    const offersProfileResult = (BLITE_PROFILE_RESULT_VERSIONS as readonly (string | null)[])
        .includes(profileResultVersion)
        && !verifiedDevUserId && snapshot?.accessMode === 'production'
        && snapshot.target.isPrivate === false;
    const profileResult = async () => {
        if (!offersProfileResult || !snapshot) return null;
        const postsCount = profileResultVersion === BLITE_PROFILE_RESULT_VERSION
            ? await recordedTargetPostsCount(preflightId)
            : null;
        return {
            state: 'profile_result',
            profile: {
                followersCount: snapshot.target.followersCount,
                followingCount: snapshot.target.followingCount,
                ...(postsCount === null ? {} : { postsCount }),
            },
        };
    };
    if (body.state === 'pending' && statusReadStartedAtMs >= Date.parse(body.deadlineAt)) {
        // Only a read started after the deadline can rule out a just-committed result.
        return statusResponse(await profileResult() ?? { state: 'unavailable' }, 200);
    }
    if (body.state === 'failed' && offersProfileResult) return statusResponse(await profileResult(), 200);
    return NextResponse.json(body, {
        status: body.state === 'pending' ? 202 : 200,
        headers: noStoreHeaders,
    });
}
