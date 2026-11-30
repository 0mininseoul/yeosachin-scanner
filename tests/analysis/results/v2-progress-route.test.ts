import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoFixture } from '@/lib/services/demo-analysis/demo-analysis';

const mocks = vi.hoisted(() => ({
    createClient: vi.fn(),
    getUser: vi.fn(),
    loadForOwner: vi.fn(),
    loadQueuedRequest: vi.fn(),
    loadEarlybirdOrder: vi.fn(),
    queuedRequestEquals: vi.fn(),
    queuedRequestStatus: vi.fn(),
    queuedRequestFilter: vi.fn(),
    loadDagState: vi.fn(),
    demoFindForOwner: vi.fn(),
    loadFixture: vi.fn(),
    isResultAuthoritativelyPublished: vi.fn(),
    requireActiveAccountClassification: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/supabase/admin', () => ({
    supabaseAdmin: {
        from: () => ({ select: () => ({ eq: mocks.queuedRequestEquals }) }),
    },
}));
vi.mock('@/lib/services/earlybird/order-status', () => ({
    loadLatestEarlybirdOrder: mocks.loadEarlybirdOrder,
}));
vi.mock('@/lib/services/analysis/v2-progress-store', () => ({
    analysisV2ProgressStore: { loadForOwner: mocks.loadForOwner },
}));
vi.mock('@/lib/services/analysis/v2-dag-state-store', () => ({
    createSupabaseAnalysisV2DagStateStore: () => ({ load: mocks.loadDagState }),
}));
vi.mock('@/lib/services/demo-analysis/store', () => ({
    demoAnalysisStore: { findForOwner: mocks.demoFindForOwner },
}));
vi.mock('@/lib/services/demo-analysis/fixture-store', () => ({
    loadDemoFixtureForVersion: mocks.loadFixture,
}));
vi.mock('@/lib/services/analysis/result-publication-authority', () => ({
    isAnalysisResultAuthoritativelyPublished: mocks.isResultAuthoritativelyPublished,
}));
vi.mock('@/lib/services/identity/account-principal-store', async importOriginal => ({
    ...(await importOriginal<typeof import('@/lib/services/identity/account-principal-store')>()),
    requireActiveAccountClassification: mocks.requireActiveAccountClassification,
}));

import { GET } from '@/app/api/analysis/progress/[requestId]/route';
import { AccountPrincipalAdmissionError } from '@/lib/services/identity/account-principal-store';

const requestId = '123e4567-e89b-42d3-a456-426614174000';
const userId = '223e4567-e89b-42d3-a456-426614174000';
const occurredAt = '2026-07-13T09:00:00.000Z';

function context(id = requestId) {
    return { params: Promise.resolve({ requestId: id }) };
}

function loadedFixture(version: string) {
    return {
        version,
        target: {
            username: 'junho_dem',
            fullName: version === 'synthetic-fixture-v1' ? '준호의 공개 프로필' : '모의 분석용 공개 계정',
            bio: version === 'synthetic-fixture-v1' ? '사진과 일상을 기록하는 공개 프로필입니다.' : '산책과 사진을 기록하는 데모 프로필입니다.',
            profileImage: version === 'synthetic-fixture-v1' ? '/demo-avatars/synthetic-blurred-avatar-1-v1.png' : '/demo-avatars/demo-v3-target-000.webp',
            followersCount: 600, followingCount: 580, isPrivate: false as const,
        },
        fixture: { ...createDemoFixture('route-fixture', version as never), version },
    };
}

function snapshot() {
    return {
        schemaVersion: 1 as const,
        requestId,
        revision: 2,
        status: 'processing' as const,
        progressBp: 2_500,
        backgroundProcessing: true,
        tracks: {
            relationshipAi: {
                state: 'running' as const,
                stageCode: 'PROFILE_SCREENING',
                done: 1,
                total: 4,
                progressBp: 2_500,
            },
            interactions: {
                state: 'pending' as const,
                stageCode: 'INTERACTIONS_QUEUED',
                done: 0,
                total: 2,
                progressBp: 0,
            },
            finalization: {
                state: 'pending' as const,
                stageCode: 'FINALIZATION_QUEUED',
                done: 0,
                total: 1,
                progressBp: 0,
            },
        },
        activeProfile: {
            maskedUsername: 'a***e',
            imageUrl: null,
            feedImageUrls: ['/api/image-proxy?token=progress-feed'],
        },
        etaRange: { lowSeconds: 90, highSeconds: 180 },
        lastEventSeq: 1,
    };
}

function completedSnapshot() {
    return {
        ...snapshot(),
        revision: 3,
        status: 'completed' as const,
        progressBp: 10_000,
        backgroundProcessing: false,
        tracks: {
            relationshipAi: {
                state: 'completed' as const,
                stageCode: 'RELATIONSHIP_AI_COMPLETE',
                done: 4,
                total: 4,
                progressBp: 10_000,
            },
            interactions: {
                state: 'completed' as const,
                stageCode: 'INTERACTIONS_COMPLETE',
                done: 2,
                total: 2,
                progressBp: 10_000,
            },
            finalization: {
                state: 'completed' as const,
                stageCode: 'FINALIZATION_COMPLETE',
                done: 1,
                total: 1,
                progressBp: 10_000,
            },
        },
        activeProfile: null,
        candidateMedia: [{
            candidateKey: 'a'.repeat(64),
            maskedUsername: 'a***e',
            imageUrl: '/api/image-proxy?token=completed',
            feedImageUrls: [],
        }],
        etaRange: null,
    };
}

describe('analysis V2 owner progress route', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.createClient.mockResolvedValue({ auth: { getUser: mocks.getUser } });
        mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
        mocks.loadQueuedRequest.mockResolvedValue({ data: null, error: null });
        mocks.queuedRequestEquals.mockReturnValue({
            eq: mocks.queuedRequestEquals, in: mocks.queuedRequestStatus, or: mocks.queuedRequestFilter,
        });
        mocks.queuedRequestFilter.mockReturnValue({ maybeSingle: mocks.loadQueuedRequest });
        mocks.queuedRequestStatus.mockReturnValue({ maybeSingle: mocks.loadQueuedRequest });
        mocks.loadForOwner.mockResolvedValue({
            snapshot: snapshot(),
            events: [{
                schemaVersion: 1,
                requestId,
                seq: 1,
                revision: 2,
                occurredAt,
                state: 'confirmed',
                eventCode: 'PROFILE_SCREENED',
                copyCode: 'PROFILE_SCREENED',
                aggregateCount: 1,
            }],
        });
        mocks.demoFindForOwner.mockResolvedValue(null);
        mocks.loadDagState.mockResolvedValue(null);
        mocks.loadFixture.mockImplementation(async (version: string) => loadedFixture(version));
        mocks.isResultAuthoritativelyPublished.mockResolvedValue(true);
        mocks.requireActiveAccountClassification.mockResolvedValue({
            userId,
            accountClass: 'production',
            trafficClass: 'external',
            lifecycle: 'active',
            classificationVersion: 'account-ledger-v1',
        });
    });

    it('requires authentication before reading malformed pagination for a valid route id', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        const response = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}?afterSeq=-1`),
            context()
        );
        expect(response.status).toBe(401);
        expect(response.headers.get('x-analytics-eligible')).toBeNull();
        expect(mocks.demoFindForOwner).not.toHaveBeenCalled();
        expect(mocks.loadForOwner).not.toHaveBeenCalled();
        expect(mocks.loadDagState).not.toHaveBeenCalled();
    });

    it('validates route identifiers safely and keeps malformed production pagination generic', async () => {
        const malformedId = await GET(
            new Request('https://example.com/api/analysis/progress/nope'),
            context('nope')
        );
        const malformedCursor = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}?afterSeq=-1`),
            context()
        );
        const excessiveLimit = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}?limit=201`),
            context()
        );
        const malformedReviewStamp = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}?reviewAfterDone=-2`),
            context()
        );
        expect([malformedId.status, malformedCursor.status, excessiveLimit.status, malformedReviewStamp.status])
            .toEqual([400, 400, 400, 400]);
        expect(malformedId.headers.get('x-analytics-eligible')).toBeNull();
        expect(malformedCursor.headers.get('x-analytics-eligible')).toBeNull();
        expect(excessiveLimit.headers.get('x-analytics-eligible')).toBeNull();
        expect(mocks.getUser).toHaveBeenCalledTimes(3);
        expect(mocks.demoFindForOwner).toHaveBeenCalledTimes(3);
        expect(mocks.loadForOwner).not.toHaveBeenCalled();
        expect(mocks.loadDagState).not.toHaveBeenCalled();
    });

    it('owner-scopes recovery reads and returns a validated no-store envelope', async () => {
        const response = await GET(
            new Request(
                `https://example.com/api/analysis/progress/${requestId}?afterSeq=0&limit=25`
            ),
            context()
        );
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('private, no-store, max-age=0');
        expect(mocks.loadForOwner).toHaveBeenCalledWith({
            requestId,
            userId,
            afterSequence: 0,
            eventLimit: 25,
            includeCandidateMedia: true,
        });
        expect(mocks.loadDagState).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toMatchObject({
            schemaVersion: 1,
            snapshot: {
                requestId,
                lastEventSeq: 1,
                activeProfile: {
                    feedImageUrls: ['/api/image-proxy?token=progress-feed'],
                },
            },
            events: [{ seq: 1, eventCode: 'PROFILE_SCREENED' }],
        });
    });

    it('reads the completed mutual and profile manifests for an opted-in owner even without count events', async () => {
        const current = snapshot();
        mocks.loadForOwner.mockResolvedValue({
            snapshot: { ...current, tracks: { ...current.tracks, relationshipAi: {
                ...current.tracks.relationshipAi, done: 9, total: 44,
            } } },
            events: [{
                schemaVersion: 1, requestId, seq: 1, revision: 1, occurredAt,
                state: 'confirmed', eventCode: 'TARGET_PROFILE_READY', copyCode: 'TARGET_PROFILE_READY',
                aggregateCount: null,
            }],
        });
        mocks.loadDagState.mockResolvedValue({
            relationships: { detectedMutualCount: 390, detailedSelectedPublicCount: 210 },
            profileFetchBatches: [{ itemCount: 30 }, { itemCount: 30 }, { itemCount: 30 }],
            profileAiBatches: [{ itemCount: 30 }, { itemCount: 12 }],
        });
        const request = (query: string) => new Request(`https://example.com/api/analysis/progress/${requestId}?${query}`);

        const first = await GET(request('reviewAfterDone=-1'), context());
        expect(first.status).toBe(200);
        expect((await first.json()).snapshot.mutualReview).toEqual({ mutualCount: 390, reviewedCount: 42 });
        expect(mocks.loadDagState).toHaveBeenCalledExactlyOnceWith(requestId);
        expect(mocks.loadForOwner.mock.invocationCallOrder[0]).toBeLessThan(mocks.loadDagState.mock.invocationCallOrder[0]!);

        const unchanged = await GET(request('reviewAfterDone=9'), context());
        expect(unchanged.status).toBe(200);
        expect((await unchanged.json()).snapshot).not.toHaveProperty('mutualReview');
        expect(mocks.loadDagState).toHaveBeenCalledTimes(1);
    });

    it('keeps regular owner progress available if the supplemental count read fails', async () => {
        mocks.loadDagState.mockRejectedValue(new Error('database read unavailable'));
        const response = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}?reviewAfterDone=-1`),
            context(),
        );
        expect(response.status).toBe(200);
        expect((await response.json()).snapshot).not.toHaveProperty('mutualReview');
        expect(mocks.loadDagState).toHaveBeenCalledExactlyOnceWith(requestId);
    });

    it('fails closed before owner progress reads for a retired account', async () => {
        mocks.requireActiveAccountClassification.mockRejectedValue(
            new AccountPrincipalAdmissionError(),
        );

        const response = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}`),
            context(),
        );

        expect(response.status).toBe(403);
        expect(mocks.requireActiveAccountClassification).toHaveBeenCalledWith(userId);
        expect(mocks.demoFindForOwner).not.toHaveBeenCalled();
        expect(mocks.loadForOwner).not.toHaveBeenCalled();
    });

    it('serves an allowlisted started demo without loading production progress', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoFindForOwner.mockResolvedValue({
            id: requestId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'demo-progress-key-000000000', duration_seconds: 75,
            created_at: '2026-01-01T00:00:00.000Z', started_at: new Date(Date.now() - 20_000).toISOString(),
        });
        const response = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}`), context());
        expect(response.status).toBe(200);
        expect(response.headers.get('x-analytics-eligible')).toBe('0');
        await expect(response.json()).resolves.toMatchObject({ snapshot: { requestId, status: 'processing' } });
        expect(mocks.loadForOwner).not.toHaveBeenCalled();
        vi.unstubAllEnvs();
    });

    it('projects a non-static DB fixture by its persisted version without production progress reads', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-01T00:00:20.000Z'));
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        const fixtureVersion = 'operator-editable-fixture-route-v1';
        const fixture = createDemoFixture('database-progress-fixture');
        fixture.publicAccounts[5]!.instagramId = 'db.fixture.profile';
        mocks.loadFixture.mockResolvedValue({
            version: fixtureVersion,
            target: { username: 'junho_dem', fullName: 'DB Fixture Target', bio: 'fixture bio', profileImage: '/demo-avatars/demo-v3-target-000.webp', followersCount: 600, followingCount: 580, isPrivate: false },
            fixture: { ...fixture, version: fixtureVersion },
        });
        mocks.demoFindForOwner.mockResolvedValue({
            id: requestId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: fixtureVersion,
            idempotency_key: 'demo-progress-key-db-fixture', duration_seconds: 38,
            created_at: '2026-07-01T00:00:00.000Z', started_at: '2026-07-01T00:00:00.000Z',
        });
        try {
            const response = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}`), context());
            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toMatchObject({ snapshot: { activeProfile: { maskedUsername: 'db.fixture.profile*' } } });
            expect(mocks.loadFixture).toHaveBeenCalledWith(fixtureVersion);
            expect(mocks.loadForOwner).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
            vi.unstubAllEnvs();
        }
    });

    it('returns demo-unavailable without production progress reads when a DB fixture cannot load', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.loadFixture.mockResolvedValue(null);
        mocks.demoFindForOwner.mockResolvedValue({
            id: requestId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'operator-editable-fixture-route-v1',
            idempotency_key: 'demo-progress-key-no-fixture', duration_seconds: 38,
            created_at: '2026-07-01T00:00:00.000Z', started_at: new Date().toISOString(),
        });
        const response = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}`), context());
        expect(response.status).toBe(503);
        expect(mocks.loadForOwner).not.toHaveBeenCalled();
        vi.unstubAllEnvs();
    });

    it('dispatches a legacy run to the legacy progress profile instead of v2 source text', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoFindForOwner.mockResolvedValue({
            id: requestId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'demo-progress-key-000000000', duration_seconds: 75,
            created_at: '2026-01-01T00:00:00.000Z', started_at: new Date(Date.now() - 20_000).toISOString(),
        });

        const response = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}`), context());
        await expect(response.json()).resolves.toMatchObject({
            snapshot: { activeProfile: { maskedUsername: 'profile.***' } },
        });
        expect(mocks.loadForOwner).not.toHaveBeenCalled();
        vi.unstubAllEnvs();
    });

    it.each([
        'afterSeq=-1',
        'limit=201',
    ])('keeps malformed demo progress pagination private: %s', async query => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoFindForOwner.mockResolvedValue({
            id: requestId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'demo-progress-key-000000000', duration_seconds: 75,
            created_at: '2026-01-01T00:00:00.000Z', started_at: new Date().toISOString(),
        });

        const response = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}?${query}`),
            context()
        );

        expect(response.status).toBe(400);
        expect(response.headers.get('x-analytics-eligible')).toBe('0');
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(mocks.demoFindForOwner).toHaveBeenCalledWith(requestId, userId);
        expect(mocks.loadForOwner).not.toHaveBeenCalled();
        vi.unstubAllEnvs();
    });

    it('returns only the requested contiguous demo event window across refreshes', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-01T00:00:20.000Z'));
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoFindForOwner.mockResolvedValue({
            id: requestId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'demo-progress-key-000000000', duration_seconds: 75,
            created_at: '2026-07-01T00:00:00.000Z', started_at: '2026-07-01T00:00:00.000Z',
        });
        try {
            const first = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}?afterSeq=1&limit=2`), context());
            const firstPayload = await first.json() as { snapshot: { lastEventSeq: number }; events: Array<{ seq: number; revision: number; occurredAt: string }> };
            expect(firstPayload.snapshot.lastEventSeq).toBeGreaterThanOrEqual(4);
            expect(firstPayload.events.map(event => event.seq)).toEqual([2, 3]);
            expect(firstPayload.events[1]!.revision).toBeGreaterThan(firstPayload.events[0]!.revision);
            expect(Date.parse(firstPayload.events[1]!.occurredAt)).toBeGreaterThan(Date.parse(firstPayload.events[0]!.occurredAt));

            const refreshed = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}?afterSeq=3&limit=2`), context());
            const refreshedPayload = await refreshed.json() as { events: Array<{ seq: number; revision: number; occurredAt: string }> };
            expect(refreshedPayload.events.map(event => event.seq)).toEqual([4]);
            expect(refreshedPayload.events[0]!.revision).toBeGreaterThan(firstPayload.events[1]!.revision);
            expect(Date.parse(refreshedPayload.events[0]!.occurredAt)).toBeGreaterThan(Date.parse(firstPayload.events[1]!.occurredAt));
        } finally {
            vi.useRealTimers();
            vi.unstubAllEnvs();
        }
    });

    it.each([
        ['unstarted', { started_at: null }, true],
        ['flag-off', { started_at: new Date(Date.now() - 20_000).toISOString() }, false],
        ['other-owner', { user_id: '323e4567-e89b-42d3-a456-426614174000', started_at: new Date(Date.now() - 20_000).toISOString() }, true],
    ])('returns a safe 404 for a %s demo state without loading production progress', async (_case, overrides, enabled) => {
        if (enabled) {
            vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
            vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        }
        mocks.demoFindForOwner.mockResolvedValue({
            id: requestId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'demo-progress-key-000000000', duration_seconds: 75,
            created_at: '2026-01-01T00:00:00.000Z', ...overrides,
        });
        const response = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}`), context());
        expect(response.status).toBe(404);
        expect(response.headers.get('x-analytics-eligible')).toBe('0');
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(mocks.loadForOwner).not.toHaveBeenCalled();
        vi.unstubAllEnvs();
    });

    it('maps an owner-hidden row to 404 without leaking existence', async () => {
        mocks.loadForOwner.mockResolvedValue(null);
        const response = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}?reviewAfterDone=-1`),
            context()
        );
        expect(response.status).toBe(404);
        expect(mocks.loadDagState).not.toHaveBeenCalled();
    });

    it('offers the exact paid order to opted-in owners on early terminal failure', async () => {
        const orderId = '323e4567-e89b-42d3-a456-426614174000';
        mocks.loadForOwner.mockResolvedValue(null);
        mocks.loadQueuedRequest.mockResolvedValue({ data: { id: requestId, status: 'failed' }, error: null });
        mocks.loadEarlybirdOrder.mockResolvedValue({
            orderId, planId: 'plus', acceptedAt: occurredAt, analysisFailure: 'refund_required',
        });
        const response = await GET(new Request(
            `https://example.test/api/analysis/progress/${requestId}?includePaidFailure=1`
        ), context());

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            snapshot: { requestId, status: 'failed', backgroundProcessing: false },
            paidFailureOrder: { orderId, planId: 'plus', outcome: 'refund_required' },
        });
        expect(mocks.queuedRequestFilter).toHaveBeenCalledWith(
            'and(background_processing.eq.true,status.in.(pending,processing)),status.eq.failed'
        );
        expect(mocks.loadEarlybirdOrder)
            .toHaveBeenCalledWith(userId, undefined, undefined, requestId);
    });

    it('keeps the legacy paid failure response unchanged without the opt-in', async () => {
        mocks.loadForOwner.mockResolvedValue({
            snapshot: { ...snapshot(), status: 'failed' }, events: [],
        });
        const response = await GET(new Request(
            `https://example.test/api/analysis/progress/${requestId}`
        ), context());

        expect(response.status).toBe(200);
        expect(await response.json()).not.toHaveProperty('paidFailureOrder');
        expect(mocks.loadEarlybirdOrder).not.toHaveBeenCalled();
    });

    it('shows queued progress to the owner before the first worker snapshot', async () => {
        mocks.loadForOwner.mockResolvedValue(null);
        mocks.loadQueuedRequest.mockResolvedValue({ data: { id: requestId }, error: null });
        const response = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}`), context());
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(await response.json()).toMatchObject({
            snapshot: { requestId, revision: 0, status: 'queued', progressBp: 0 },
            events: [],
        });
        expect(mocks.queuedRequestEquals).toHaveBeenCalledWith('id', requestId);
        expect(mocks.queuedRequestEquals).toHaveBeenCalledWith('user_id', userId);
        expect(mocks.queuedRequestEquals).toHaveBeenCalledWith('pipeline_version', 'v2');
        expect(mocks.queuedRequestStatus).toHaveBeenCalledWith('status', ['pending', 'processing']);
    });

    it('serves a failed owner snapshot with retained track and aggregate progress', async () => {
        const current = snapshot();
        const relationshipAi = {
            state: 'failed', stageCode: 'PROFILE_SCREENING', done: 9, total: 44, progressBp: 4_500,
        };
        mocks.loadForOwner.mockResolvedValue({
            snapshot: {
                ...current,
                status: 'failed',
                backgroundProcessing: false,
                activeProfile: null,
                etaRange: null,
                tracks: { ...current.tracks, relationshipAi },
            },
            events: [],
        });

        const response = await GET(new Request(`https://example.com/api/analysis/progress/${requestId}?reviewAfterDone=-1`), context());

        expect(response.status).toBe(200);
        expect(mocks.loadDagState).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toMatchObject({
            snapshot: { status: 'failed', progressBp: current.progressBp, tracks: { relationshipAi } },
        });
    });

    it('marks an unpublished completed snapshot as a publication-lag reset', async () => {
        mocks.loadForOwner.mockResolvedValue({
            snapshot: completedSnapshot(),
            events: [],
        });
        mocks.isResultAuthoritativelyPublished.mockResolvedValue(false);

        const response = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}?reviewAfterDone=-1`),
            context(),
        );

        expect(response.status).toBe(200);
        expect(mocks.loadDagState).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toMatchObject({
            snapshot: {
                status: 'queued',
                progressBp: 0,
                backgroundProcessing: true,
                publicationLagReset: true,
                activeProfile: null,
                candidateMedia: [],
                lastEventSeq: 0,
            },
        });
    });

    it('fails closed when the store response violates the public contract', async () => {
        mocks.loadForOwner.mockResolvedValue({
            snapshot: snapshot(),
            events: [{
                schemaVersion: 1,
                requestId: '323e4567-e89b-42d3-a456-426614174000',
                seq: 1,
                revision: 2,
                occurredAt,
                state: 'confirmed',
                eventCode: 'PROFILE_SCREENED',
                copyCode: 'PROFILE_SCREENED',
                aggregateCount: 1,
            }],
        });
        const response = await GET(
            new Request(`https://example.com/api/analysis/progress/${requestId}`),
            context()
        );
        expect(response.status).toBe(500);
    });
});
