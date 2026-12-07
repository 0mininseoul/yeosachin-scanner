import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    createClient: vi.fn(),
    getUser: vi.fn(),
    findForOwner: vi.fn(),
    readAnonymous: vi.fn(),
    readStatus: vi.fn(),
    withDevLiveRead: vi.fn(),
    shouldHandleDevUiRequest: vi.fn(),
    recordViewedScreen: vi.fn(),
    readPostsCount: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/supabase/admin', () => ({
    supabaseAdmin: {
        rpc: mocks.recordViewedScreen,
        from: (table: string) => ({
            select: (columns: string) => ({
                eq: (column: string, value: string) => ({
                    maybeSingle: () => mocks.readPostsCount(table, columns, column, value),
                }),
            }),
        }),
    },
}));
vi.mock('@/lib/services/analysis/preflight', () => ({
    preflightStore: { findForOwner: mocks.findForOwner },
}));
vi.mock('@/lib/services/analysis/anonymous-preflight', () => ({
    readAnonymousAnalysisV2Preflight: mocks.readAnonymous,
}));
vi.mock('@/lib/services/precheckout/blite-store', () => ({
    precheckoutBliteTerminalStore: { readStatus: mocks.readStatus },
}));
vi.mock('@/lib/services/dev-ui/live-analysis', () => ({
    isDevLiveAnalysisRequest: (request: Request) => new URL(request.url).searchParams.getAll('devAnalysis').includes('live'),
    withDevLiveRead: mocks.withDevLiveRead,
}));
vi.mock('@/lib/services/dev-ui/routes', () => ({ shouldHandleDevUiRequest: mocks.shouldHandleDevUiRequest }));

import { BLITE_PROFILE_POSTS_COUNT_HEADER, BLITE_PROFILE_RESULT_HEADER } from '@/lib/services/precheckout/blite-status-contract';
import { POST, PUT, maxDuration } from '../../../../../../app/api/analysis/precheckout-blite/route';

const preflightId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const viewId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const submittedAt = '2026-08-13T00:00:00.000Z';
const deadlineAt = '2026-08-13T00:01:30.000Z';

function request(headers: Record<string, string> = {}) {
    return new Request('https://example.com/api/analysis/precheckout-blite', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ preflightId }),
    });
}

function devLiveRequest(origin = 'https://dev.yeosachin.com') {
    return new Request('https://dev.yeosachin.com/api/analysis/precheckout-blite?devAnalysis=live', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ preflightId }),
    });
}

function viewedScreenRequest({
    origin = 'https://example.com',
    screen = 'fallback_plans',
    claimToken,
    showProfileImage = false,
}: { origin?: string; screen?: string; claimToken?: string; showProfileImage?: boolean } = {}) {
    return new Request('https://example.com/api/analysis/precheckout-blite', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin, ...(claimToken ? { 'x-preflight-claim-token': claimToken } : {}) },
        body: JSON.stringify({ preflightId, screen, showProfileImage, viewId }),
    });
}

function ready() {
    return {
        preflightId,
        status: 'ready' as const,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        blockedCode: null,
        exclusionDecision: 'pending' as const,
        readySnapshot: null,
    };
}

function dto() {
    return {
        schemaVersion: 1,
        persona: { headline: '요약', summary: '설명' },
        signals: [
            { claim: '신호 하나', category: '성향', confidence: 0.8, band: 'high' as const },
            { claim: '신호 둘', category: '성향', confidence: 0.6, band: 'medium' as const },
            { claim: '신호 셋', category: '성향', confidence: 0.4, band: 'low' as const },
            { claim: '신호 넷', category: '성향', confidence: 0.7, band: 'high' as const },
        ],
        candidateRange: { min: 0, max: 1 },
        genderRead: { likelyFemale: false, confidence: 0, reasons: ['가', '나', '다'] },
        postCount: 0,
        evidenceFields: ['post.caption'],
    };
}

describe('POST /api/analysis/precheckout-blite', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse(submittedAt));
        process.env.PRECHECKOUT_BLITE_ENABLED = 'true';
        mocks.createClient.mockResolvedValue({ auth: { getUser: mocks.getUser } });
        mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
        mocks.findForOwner.mockResolvedValue(ready());
        mocks.shouldHandleDevUiRequest.mockReturnValue(false);
        mocks.recordViewedScreen.mockResolvedValue({ error: null });
    });

    afterEach(() => vi.restoreAllMocks());

    it('records only the first viewed fallback for an authorized preflight', async () => {
        expect((await PUT(viewedScreenRequest())).status).toBe(204);
        expect(mocks.findForOwner).toHaveBeenCalledWith(preflightId, userId, { client: expect.anything() });
        expect(mocks.recordViewedScreen).toHaveBeenCalledWith(
            'record_admin_preflight_blite_view_v1',
            { p_preflight_id: preflightId, p_view_id: viewId, p_screen: 'fallback_plans', p_image_visible: false },
        );
        expect(mocks.readStatus).not.toHaveBeenCalled();
    });

    it('reports a loaded profile photo only when an authorized image was available', async () => {
        const imageViewed = { screen: 'result', showProfileImage: true };
        const expectedView = {
            p_preflight_id: preflightId,
            p_view_id: viewId,
            p_screen: 'result',
        };

        expect((await PUT(viewedScreenRequest(imageViewed))).status).toBe(204);
        expect(mocks.recordViewedScreen).toHaveBeenLastCalledWith(
            'record_admin_preflight_blite_view_v1', { ...expectedView, p_image_visible: false },
        );

        mocks.findForOwner.mockResolvedValue({ ...ready(), readySnapshot: { target: { profileImageUrl: 'https://example.com/photo.jpg' } } });
        expect((await PUT(viewedScreenRequest(imageViewed))).status).toBe(204);
        expect(mocks.recordViewedScreen).toHaveBeenLastCalledWith(
            'record_admin_preflight_blite_view_v1', { ...expectedView, p_image_visible: true },
        );
    });

    it('uses the anonymous claim and discards a cross-origin or unauthorized record', async () => {
        await PUT(viewedScreenRequest({ origin: 'https://elsewhere.example' }));
        expect(mocks.createClient).not.toHaveBeenCalled();
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        mocks.readAnonymous.mockResolvedValueOnce(null).mockResolvedValueOnce(ready());
        await PUT(viewedScreenRequest({ claimToken: 'claim' }));
        expect(mocks.recordViewedScreen).not.toHaveBeenCalled();
        await PUT(viewedScreenRequest({ claimToken: 'claim', screen: 'profile' }));
        expect(mocks.readAnonymous).toHaveBeenCalledWith(preflightId, 'claim', { client: expect.anything() });
        expect(mocks.recordViewedScreen).toHaveBeenCalledWith(
            'record_admin_preflight_blite_view_v1',
            { p_preflight_id: preflightId, p_view_id: viewId, p_screen: 'profile', p_image_visible: false },
        );
    });

    it('reads the existing Dev preview only through the owner-bound live read guard', async () => {
        mocks.withDevLiveRead.mockImplementationOnce(async (_request, _resource, read) => read({ id: userId }));
        mocks.readStatus.mockResolvedValue({ state: 'pending', submittedAt, deadlineAt });
        const live = devLiveRequest();
        const response = await POST(live);

        expect(response.status).toBe(202);
        expect(mocks.withDevLiveRead).toHaveBeenCalledWith(live, { preflightId }, expect.any(Function));
        expect(mocks.findForOwner).toHaveBeenCalledWith(preflightId, userId, { client: expect.anything() });
        expect(mocks.getUser).not.toHaveBeenCalled();
        expect(mocks.readAnonymous).not.toHaveBeenCalled();
    });

    it('does not read Dev preflight status across origins or for a rejected live owner', async () => {
        const otherOrigin = await POST(devLiveRequest('https://yeosachin.com'));
        expect(otherOrigin.status).toBe(204);
        expect(mocks.withDevLiveRead).not.toHaveBeenCalled();

        mocks.withDevLiveRead.mockResolvedValueOnce(new Response(null, { status: 403 }));
        expect((await POST(devLiveRequest())).status).toBe(403);
        expect(mocks.findForOwner).not.toHaveBeenCalled();
        expect(mocks.readStatus).not.toHaveBeenCalled();
    });

    it('allows the verified Dev owner to continue to the plans when the preview is disabled', async () => {
        process.env.PRECHECKOUT_BLITE_ENABLED = 'false';
        mocks.withDevLiveRead.mockImplementationOnce(async (_request, _resource, read) => read({ id: userId }));
        const response = await POST(devLiveRequest());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ state: 'unavailable' });
        expect(mocks.readStatus).not.toHaveBeenCalled();
    });

    it('is a 15-second status-only route and returns a bounded pending response', async () => {
        mocks.readStatus.mockResolvedValue({ state: 'pending', submittedAt, deadlineAt });

        const response = await POST(request());

        expect(maxDuration).toBe(15);
        expect(response.status).toBe(202);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({
            state: 'pending',
            submittedAt,
            deadlineAt,
            fallbackAt: '2026-08-13T00:01:18.000Z',
            retryAfterMs: 1_000,
        });
        expect(mocks.readStatus).toHaveBeenCalledWith({ preflightId });
    });

    it('allows plans after the preview deadline while the ready parent still has a pending cache', async () => {
        vi.mocked(Date.now).mockReturnValue(Date.parse(deadlineAt));
        mocks.findForOwner.mockResolvedValue(ready());
        mocks.readStatus.mockResolvedValue({ state: 'pending', submittedAt, deadlineAt });
        const response = await POST(request());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ state: 'unavailable' });
    });

    it('keeps polling when a pending read began before the deadline', async () => {
        mocks.readStatus.mockImplementationOnce(async () => {
            vi.mocked(Date.now).mockReturnValue(Date.parse(deadlineAt));
            return { state: 'pending', submittedAt, deadlineAt };
        });
        const response = await POST(request());
        expect(response.status).toBe(202);
        expect((await response.json()).state).toBe('pending');
    });

    it('returns complete and terminal failed cache states without any generation work', async () => {
        mocks.readStatus.mockResolvedValueOnce({
            state: 'complete', submittedAt, deadlineAt,
            completedAt: '2026-08-13T00:00:20.000Z',
            dto: dto(),
        }).mockResolvedValueOnce({
            state: 'failed', submittedAt, deadlineAt, failedAt: '2026-08-13T00:00:30.000Z',
        });

        const complete = await POST(request());
        const failed = await POST(request());
        expect(complete.status).toBe(200);
        expect((await complete.json()).state).toBe('complete');
        expect(failed.status).toBe(200);
        expect(await failed.json()).toEqual({
            state: 'failed', submittedAt, deadlineAt,
            fallbackAt: '2026-08-13T00:01:18.000Z',
        });
    });

    it('distinguishes a pending parent before reading B-lite', async () => {
        mocks.findForOwner.mockResolvedValue({ ...ready(), status: 'pending' });

        const response = await POST(request());

        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({
            state: 'parent_pending',
            parentState: 'pending',
            retryAfterMs: 1_000,
        });
        expect(mocks.readStatus).not.toHaveBeenCalled();
    });

    it('returns expired before parent-pending when a pending row has passed its expiry', async () => {
        mocks.findForOwner.mockResolvedValue({
            ...ready(),
            status: 'pending',
            expiresAt: new Date(Date.now() - 1).toISOString(),
        });

        const response = await POST(request());

        expect(response.status).toBe(410);
        expect(await response.json()).toEqual({ state: 'expired' });
        expect(mocks.readStatus).not.toHaveBeenCalled();
    });

    it('fails open for a malformed expiry before parent-pending classification', async () => {
        mocks.findForOwner.mockResolvedValue({
            ...ready(),
            status: 'pending',
            expiresAt: 'not-a-timestamp',
        });

        const response = await POST(request());

        expect(response.status).toBe(204);
        expect(mocks.readStatus).not.toHaveBeenCalled();
    });

    it('returns explicit unavailable when a ready parent has no B-lite row', async () => {
        mocks.readStatus.mockResolvedValue(null);

        const response = await POST(request());

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ state: 'unavailable' });
    });

    it('returns verified public profile counts when the complete B-lite is unavailable', async () => {
        mocks.findForOwner.mockResolvedValue({
            ...ready(),
            readySnapshot: {
                accessMode: 'production',
                target: { isPrivate: false, followersCount: 250, followingCount: 30, bio: 'not in response' },
            },
        });
        const failure = { state: 'failed', submittedAt, deadlineAt };
        mocks.readStatus.mockResolvedValueOnce(null)
            .mockResolvedValueOnce(failure)
            .mockResolvedValueOnce(failure)
            .mockResolvedValueOnce({ state: 'pending', submittedAt, deadlineAt });

        const supportsProfileResult = { [BLITE_PROFILE_RESULT_HEADER]: '1' };
        const outsideCohort = await POST(request(supportsProfileResult));
        expect(outsideCohort.status).toBe(200);
        expect(await outsideCohort.json()).toEqual({ state: 'unavailable' });

        const legacyClient = await POST(request());
        expect(legacyClient.status).toBe(200);
        expect((await legacyClient.json()).state).toBe('failed');

        const failed = await POST(request(supportsProfileResult));
        expect(failed.status).toBe(200);
        expect(await failed.json()).toEqual({
            state: 'profile_result',
            profile: { followersCount: 250, followingCount: 30 },
        });
        const pending = await POST(request());
        expect(pending.status).toBe(202);
        expect((await pending.json()).state).toBe('pending');
    });

    it('adds the recorded post total only for browsers that can show the empty-feed sheet', async () => {
        mocks.findForOwner.mockResolvedValue({
            ...ready(),
            readySnapshot: {
                accessMode: 'production',
                target: { isPrivate: false, followersCount: 312, followingCount: 287 },
            },
        });
        mocks.readStatus.mockResolvedValue({ state: 'failed', submittedAt, deadlineAt });
        mocks.readPostsCount.mockResolvedValueOnce({ data: { target_posts_count: 0 }, error: null })
            .mockResolvedValueOnce({ data: { target_posts_count: null }, error: null })
            .mockRejectedValueOnce(new Error('unavailable'));

        const versioned = { [BLITE_PROFILE_RESULT_HEADER]: '1', [BLITE_PROFILE_POSTS_COUNT_HEADER]: '1' };
        expect(await (await POST(request(versioned))).json()).toEqual({
            state: 'profile_result',
            profile: { followersCount: 312, followingCount: 287, postsCount: 0 },
        });
        expect(mocks.readPostsCount).toHaveBeenCalledWith('analysis_preflights', 'target_posts_count', 'id', preflightId);
        const unknown = { state: 'profile_result', profile: { followersCount: 312, followingCount: 287 } };
        expect(await (await POST(request(versioned))).json()).toEqual(unknown);
        expect(await (await POST(request(versioned))).json()).toEqual(unknown);

        expect(await (await POST(request({ [BLITE_PROFILE_RESULT_HEADER]: '1' }))).json()).toEqual(unknown);
        expect(mocks.readPostsCount).toHaveBeenCalledTimes(3);
    });

    it('returns explicit terminal and expired parent states without reading B-lite', async () => {
        mocks.findForOwner.mockResolvedValueOnce({ ...ready(), status: 'blocked' });
        const terminal = await POST(request());
        expect(terminal.status).toBe(200);
        expect(await terminal.json()).toEqual({ state: 'terminal' });

        mocks.findForOwner.mockResolvedValueOnce({
            ...ready(),
            status: 'expired',
            expiresAt: new Date(Date.now() - 1).toISOString(),
        });
        const expired = await POST(request());
        expect(expired.status).toBe(410);
        expect(await expired.json()).toEqual({ state: 'expired' });
        expect(mocks.readStatus).not.toHaveBeenCalled();
    });

    it('keeps anonymous claim access and exposes ready-parent unavailability', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        mocks.readAnonymous.mockResolvedValue(ready());
        mocks.readStatus.mockResolvedValue(null);

        const response = await POST(request({ 'x-preflight-claim-token': 'anonymous-claim' }));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ state: 'unavailable' });
        expect(mocks.readAnonymous).toHaveBeenCalledWith(
            preflightId, 'anonymous-claim', expect.objectContaining({ client: expect.anything() }),
        );
    });
});
