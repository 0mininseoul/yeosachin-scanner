import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    after: vi.fn(),
    admissionAvailable: vi.fn(),
    createClient: vi.fn(),
    enqueue: vi.fn(),
    getUser: vi.fn(),
    emit: vi.fn(),
    flush: vi.fn(),
    observeRoute: vi.fn((
        _request: Request,
        _route: string,
        operation: (context: Record<string, unknown>) => Promise<Response>,
    ) => operation({
        request_id: '423e4567-e89b-42d3-a456-426614174000',
        trace_id: null,
        route: '/api/analysis/preflight',
        method: _request.method,
    })),
    process: vi.fn(),
    suppressOperationalObservation: vi.fn((response: Response) => response),
    resolveDispatch: vi.fn(),
    trustedAccessMode: vi.fn(),
    betaEnabled: vi.fn(),
    betaAccess: vi.fn(),
    anonymousCreate: vi.fn(),
    anonymousRead: vi.fn(),
    anonymousExclusion: vi.fn(),
    anonymousReserve: vi.fn(),
    anonymousMark: vi.fn(),
    landingCaptureBind: vi.fn(),
    admin: {
        from: vi.fn(),
    },
    adminQuery: {
        select: vi.fn(),
        eq: vi.fn(),
        in: vi.fn(),
        abortSignal: vi.fn(),
        maybeSingle: vi.fn(),
    },
    store: {
        createOrReplay: vi.fn(),
        findForOwner: vi.fn(),
        hasBetaEntryProvenance: vi.fn(),
        reserveDispatch: vi.fn(),
        markDispatched: vi.fn(),
        claim: vi.fn(),
        releaseClaim: vi.fn(),
        finalizeReady: vi.fn(),
        finalizeBlocked: vi.fn(),
        blockQueueUnavailable: vi.fn(),
        setExclusion: vi.fn(),
    },
    demoStore: {
        createOrReplay: vi.fn(),
        startForOwner: vi.fn(),
        findForOwner: vi.fn(),
    },
    loadFixture: vi.fn(),
    requireActiveAccountClassification: vi.fn(),
    requireActiveE2eTestAccount: vi.fn(),
    requireActiveE2eTestRunner: vi.fn(),
    isDevLivePreflightBoundToApproval: vi.fn(),
    withDevLiveApproval: vi.fn(),
}));

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: mocks.admin }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/observability/request', async importOriginal => ({
    ...(await importOriginal<typeof import('@/lib/observability/request')>()),
    observeRoute: mocks.observeRoute,
    suppressOperationalObservation: mocks.suppressOperationalObservation,
}));
vi.mock('@/lib/services/dev-ui/live-analysis', async importOriginal => ({
    ...(await importOriginal<typeof import('@/lib/services/dev-ui/live-analysis')>()),
    isDevLivePreflightBoundToApproval: mocks.isDevLivePreflightBoundToApproval,
    withDevLiveApproval: mocks.withDevLiveApproval,
}));
vi.mock('@/lib/observability/server', () => ({
    operationalLogger: { emit: mocks.emit },
    flushOperationalLogs: mocks.flush,
}));
vi.mock('next/server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('next/server')>();
    return { ...actual, after: mocks.after };
});
vi.mock('@/lib/services/analysis/preflight', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../lib/services/analysis/preflight')>();
    return {
        ...actual,
        preflightStore: mocks.store,
        processPreflight: mocks.process,
        trustedPreflightAccessMode: mocks.trustedAccessMode,
    };
});
vi.mock('@/lib/services/analysis/preflight-tasks', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../lib/services/analysis/preflight-tasks')>();
    return {
        ...actual,
        enqueuePreflightTask: mocks.enqueue,
        resolvePreflightDispatchPolicy: mocks.resolveDispatch,
    };
});
vi.mock('@/lib/services/analysis/anonymous-preflight', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../lib/services/analysis/anonymous-preflight')>();
    return {
        ...actual,
        createAnonymousAnalysisV2Preflight: mocks.anonymousCreate,
        readAnonymousAnalysisV2Preflight: mocks.anonymousRead,
        setAnonymousAnalysisV2PreflightExclusion: mocks.anonymousExclusion,
        reserveAnonymousAnalysisV2PreflightDispatch: mocks.anonymousReserve,
        markAnonymousAnalysisV2PreflightDispatched: mocks.anonymousMark,
    };
});
vi.mock('@/lib/services/analysis/v2-execution-gate', () => ({
    isAnalysisV2AdmissionAvailable: mocks.admissionAvailable,
}));
vi.mock('@/lib/services/analysis/betatest-access', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/services/analysis/betatest-access')>()),
    betaTestFreePoolEnabled: mocks.betaEnabled,
    hasBetaTestAccess: mocks.betaAccess,
}));
vi.mock('@/lib/services/landing/landing-lead-journey', async importOriginal => ({
    ...(await importOriginal<typeof import('@/lib/services/landing/landing-lead-journey')>()),
    captureAndBindLandingLeadJourney: mocks.landingCaptureBind,
}));
vi.mock('@/lib/services/demo-analysis/store', () => ({ demoAnalysisStore: mocks.demoStore }));
vi.mock('@/lib/services/demo-analysis/fixture-store', () => ({ loadDemoFixtureForVersion: mocks.loadFixture }));
vi.mock('@/lib/services/identity/account-principal-store', async importOriginal => ({
    ...(await importOriginal<typeof import('@/lib/services/identity/account-principal-store')>()),
    requireActiveAccountClassification: mocks.requireActiveAccountClassification,
    requireActiveE2eTestAccount: mocks.requireActiveE2eTestAccount,
    requireActiveE2eTestRunner: mocks.requireActiveE2eTestRunner,
}));

import { POST as createPreflight } from '@/app/api/analysis/preflight/route';
import {
    GET as getPreflight,
    PATCH as patchPreflight,
} from '@/app/api/analysis/preflight/[preflightId]/route';
import { AnonymousPreflightClaimInvalidError, AnonymousPreflightRateLimitedError } from '../../../lib/services/analysis/anonymous-preflight';
import {
    InvalidPreflightExclusionError,
    PreflightImmutableError,
    PreflightRateLimitedError,
    buildReadyPreflightSnapshot,
    type ReadyPreflightSnapshot,
} from '../../../lib/services/analysis/preflight';
import { PreflightTaskEnqueueError } from '../../../lib/services/analysis/preflight-tasks';
import { createAnalysisTestAdmission } from '../../../lib/services/analysis/test-entitlement';
import type { InstagramProfile } from '@/lib/types/instagram';
import { FreePreflightDailyLimitError } from '@/lib/domain/analysis/free-preflight-limit';
import { hashAnonymousRateLimitValue } from '@/lib/services/analysis/anonymous-preflight-claim';
import { createDemoFixture, demoReadyPreflight, LEGACY_DEMO_FIXTURE_VERSION } from '@/lib/services/demo-analysis/demo-analysis';
import { AccountPrincipalAdmissionError } from '@/lib/services/identity/account-principal-store';

const preflightId = '123e4567-e89b-42d3-a456-426614174000';
const userId = '223e4567-e89b-42d3-a456-426614174000';
const consumedRequestId = '323e4567-e89b-42d3-a456-426614174000';
const expiresAt = '2030-07-13T13:00:00.000Z';
const taskConfig = {
    project: 'example-project',
    location: 'asia-northeast3',
    queue: 'analysis-preflight',
    targetUrl: 'https://worker.example.com/api/analysis/preflight/worker',
    oidcAudience: 'https://worker.example.com',
    serviceAccountEmail: 'preflight-task@example-project.iam.gserviceaccount.com',
};
const imageProxySigningSecret = Buffer.alloc(32, 15).toString('base64url');

function targetProfile(overrides: Partial<InstagramProfile> = {}): InstagramProfile {
    return {
        username: 'target.name',
        fullName: 'Target',
        bio: 'bio',
        profilePicUrl: 'https://scontent.cdninstagram.com/avatar.jpg',
        followersCount: 350,
        followingCount: 300,
        postsCount: 10,
        isPrivate: false,
        isVerified: false,
        ...overrides,
    };
}

function postRequest(
    body: unknown = { targetInstagramId: 'Target.Name' },
    idempotencyKey = 'preflight-key-000000000000',
    testAdmission?: string,
    options: { deviceId?: string | null; captureToken?: string } = {},
) {
    const headers = new Headers({
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
    });
    const deviceId = options.deviceId === undefined
        ? '123e4567-e89b-42d3-a456-426614174000'
        : options.deviceId;
    if (deviceId) headers.set('X-Anonymous-Device-Id', deviceId);
    if (options.captureToken) headers.set('X-Landing-Lead-Capture-Token', options.captureToken);
    if (testAdmission) headers.set('x-analysis-test-admission', testAdmission);
    return new Request('https://example.com/api/analysis/preflight', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
    });
}

function context(id = preflightId) {
    return { params: Promise.resolve({ preflightId: id }) };
}

function loadedFixture(version: string) {
    return {
        version,
        target: {
            username: 'junho_dem',
            fullName: version === LEGACY_DEMO_FIXTURE_VERSION ? '준호의 공개 프로필' : '모의 분석용 공개 계정',
            bio: version === LEGACY_DEMO_FIXTURE_VERSION ? '사진과 일상을 기록하는 공개 프로필입니다.' : '산책과 사진을 기록하는 데모 프로필입니다.',
            profileImage: version === LEGACY_DEMO_FIXTURE_VERSION ? '/demo-avatars/synthetic-blurred-avatar-1-v1.png' : '/demo-avatars/demo-v3-target-000.webp',
            followersCount: 600, followingCount: 580, isPrivate: false as const,
        },
        fixture: { ...createDemoFixture('route-fixture', version as never), version },
    };
}

describe('preflight owner routes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv('ANONYMOUS_PREFLIGHT_CLAIM_SECRET', 'anonymous-preflight-test-secret-with-at-least-32-bytes');
        vi.stubEnv(
            'ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET',
            Buffer.alloc(32, 7).toString('base64url'),
        );
        mocks.createClient.mockResolvedValue({
            auth: { getUser: mocks.getUser },
            from: mocks.admin.from,
            rpc: vi.fn(),
        });
        mocks.admissionAvailable.mockReturnValue(true);
        mocks.getUser.mockResolvedValue({
            data: {
                user: {
                    id: userId,
                    email: 'owner@example.com',
                    app_metadata: { provider: 'google' },
                },
            },
            error: null,
        });
        mocks.landingCaptureBind.mockResolvedValue({
            bound: true,
            repaired: false,
            journeyId: '523e4567-e89b-42d3-a456-426614174000',
        });
        mocks.resolveDispatch.mockReturnValue({ mode: 'queue', config: taskConfig });
        mocks.trustedAccessMode.mockReturnValue('test_entitlement');
        mocks.betaEnabled.mockReturnValue(true);
        mocks.betaAccess.mockResolvedValue(true);
        mocks.store.createOrReplay.mockResolvedValue({
            preflightId,
            expiresAt,
            created: true,
            status: 'pending',
        });
        mocks.demoStore.startForOwner.mockResolvedValue({
            id: preflightId,
            user_id: userId,
            target_instagram_id: 'junho_dem',
            fixture_version: LEGACY_DEMO_FIXTURE_VERSION,
            idempotency_key: 'preflight-key-000000000000',
            duration_seconds: 75,
            created_at: '2030-07-13T12:30:00.000Z',
            started_at: '2030-07-13T12:30:01.000Z',
        });
        mocks.store.findForOwner.mockResolvedValue({
            preflightId,
            status: 'pending',
            expiresAt,
            blockedCode: null,
            readySnapshot: null,
            exclusionDecision: 'pending',
        });
        mocks.store.hasBetaEntryProvenance.mockResolvedValue(false);
        mocks.store.reserveDispatch.mockResolvedValue({
            shouldEnqueue: true,
            generation: 1,
            reservationToken: '323e4567-e89b-42d3-a456-426614174000', // gitleaks:allow -- UUID fixture
            status: 'pending',
        });
        mocks.store.markDispatched.mockResolvedValue(undefined);
        mocks.store.setExclusion.mockResolvedValue(undefined);
        mocks.store.blockQueueUnavailable.mockResolvedValue(undefined);
        mocks.enqueue.mockResolvedValue('enqueued');
        mocks.process.mockResolvedValue('ready');
        mocks.anonymousCreate.mockImplementation(async (input: { claimToken: string }) => ({
            preflightId,
            expiresAt,
            created: true,
            status: 'pending',
            claimToken: input.claimToken,
            claimExpiresAt: '2030-07-13T13:10:00.000Z',
        }));
        mocks.anonymousRead.mockResolvedValue(null);
        mocks.anonymousExclusion.mockResolvedValue(true);
        mocks.anonymousReserve.mockResolvedValue({
            shouldEnqueue: true,
            generation: 1,
            reservationToken: '323e4567-e89b-42d3-a456-426614174000', // gitleaks:allow -- UUID fixture
            status: 'pending',
        });
        mocks.anonymousMark.mockResolvedValue(true);
        mocks.admin.from.mockReturnValue(mocks.adminQuery);
        mocks.adminQuery.select.mockReturnValue(mocks.adminQuery);
        mocks.adminQuery.eq.mockReturnValue(mocks.adminQuery);
        mocks.adminQuery.in.mockReturnValue(mocks.adminQuery);
        mocks.adminQuery.abortSignal.mockResolvedValue({ data: [], error: null });
        mocks.adminQuery.maybeSingle.mockResolvedValue({
            data: {
                id: consumedRequestId,
                user_id: userId,
                preflight_id: preflightId,
                pipeline_version: 'v2',
            },
            error: null,
        });
        mocks.loadFixture.mockImplementation(async (version: string) => loadedFixture(version));
        mocks.requireActiveAccountClassification.mockResolvedValue({
            userId,
            accountClass: 'production',
            trafficClass: 'external',
            lifecycle: 'active',
            classificationVersion: 'account-ledger-v1',
        });
        mocks.requireActiveE2eTestAccount.mockResolvedValue({
            userId,
            accountClass: 'e2e_test',
            trafficClass: 'e2e_test',
            lifecycle: 'active',
            classificationVersion: 'account-ledger-v1',
        });
        mocks.requireActiveE2eTestRunner.mockResolvedValue({
            userId,
            accountClass: 'e2e_test',
            trafficClass: 'e2e_test',
            lifecycle: 'active',
            classificationVersion: 'account-ledger-v1',
            runnerPlan: 'basic',
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it.each([
        { targetInstagramId: 'Target.Name', status: 202 },
        { targetInstagramId: 'other.target', status: 403 },
    ])('scopes a Dev live preflight to the approved target ($status)', async ({ targetInstagramId, status }) => {
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', Buffer.alloc(32, 11).toString('base64url'));
        const approvalId = '423e4567-e89b-42d3-a456-426614174000';
        const trustedKey = `dev-live:${approvalId}`;
        mocks.admissionAvailable.mockReturnValue(false);
        mocks.withDevLiveApproval.mockImplementation(async (_request, operation) => operation(
            { id: userId, email: 'owner@example.com', app_metadata: { provider: 'kakao' } },
            { id: approvalId, planId: 'basic', targetInstagramId: 'target.name', idempotencyKey: trustedKey, nonce: 'dev-live-approved-nonce' },
        ));
        const response = await createPreflight(new Request('https://dev.yeosachin.com/api/analysis/preflight?devAnalysis=live', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'idempotency-key': 'caller-supplied-key',
                'x-landing-lead-capture-token': 'browser-capture-token',
            },
            body: JSON.stringify({ targetInstagramId }),
        }));

        expect(response.status).toBe(status);
        if (status === 202) {
            expect(mocks.store.createOrReplay).toHaveBeenCalledWith(expect.objectContaining({
                userId,
                targetInstagramId: 'target.name',
                idempotencyKey: trustedKey,
                accessMode: 'test_entitlement',
            }));
            expect(mocks.landingCaptureBind).toHaveBeenCalledWith(mocks.admin, expect.objectContaining({
                preflightId,
                authUserId: userId,
                anonymousDeviceId: approvalId,
                landingCaptureToken: undefined,
            }));
            expect(mocks.enqueue).toHaveBeenCalledOnce();
        } else {
            expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
            expect(mocks.landingCaptureBind).not.toHaveBeenCalled();
            expect(mocks.enqueue).not.toHaveBeenCalled();
        }
        expect(mocks.observeRoute).not.toHaveBeenCalled();
        expect(mocks.emit).not.toHaveBeenCalled();
    });

    it('blocks dispatch if a Standard start was replayed under a different approval key', async () => {
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', Buffer.alloc(32, 11).toString('base64url'));
        const approvalId = '423e4567-e89b-42d3-a456-426614174000';
        const approval = { id: approvalId, planId: 'standard', targetInstagramId: 'target.name',
            idempotencyKey: `dev-live:owner:standard:${approvalId}`, nonce: 'dev-live-approved-nonce' };
        mocks.admissionAvailable.mockReturnValue(false);
        mocks.withDevLiveApproval.mockImplementation(async (_request, operation) => operation(
            { id: userId, email: 'owner@example.com', app_metadata: { provider: 'kakao' } }, approval,
        ));
        mocks.isDevLivePreflightBoundToApproval.mockResolvedValue(false);

        const response = await createPreflight(new Request('https://dev.yeosachin.com/api/analysis/preflight?devAnalysis=live', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ targetInstagramId: 'target.name' }),
        }));

        expect(response.status).toBe(409);
        expect(mocks.isDevLivePreflightBoundToApproval).toHaveBeenCalledWith(userId, preflightId, approval);
        expect(mocks.store.reserveDispatch).not.toHaveBeenCalled();
    });

    it('saves a Dev live exclusion through the authenticated owner and approved preflight', async () => {
        mocks.withDevLiveApproval.mockImplementation(async (_request, operation) => operation(
            { id: userId, email: 'owner@example.com', app_metadata: { provider: 'kakao' } },
        ));
        const request = new Request(`https://dev.yeosachin.com/api/analysis/preflight/${preflightId}?devAnalysis=live`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'fixture.exclude' }),
        });

        const response = await patchPreflight(request, context());

        expect(response.status).toBe(204);
        expect(mocks.withDevLiveApproval).toHaveBeenCalledWith(request, expect.any(Function), preflightId);
        expect(mocks.store.setExclusion).toHaveBeenCalledWith({
            preflightId,
            userId,
            decision: 'exclude',
            excludedInstagramId: 'fixture.exclude',
        }, { client: expect.any(Object) });
        expect(mocks.emit).not.toHaveBeenCalled();
    });

    it('falls back to the bounded anonymous path for creation while keeping owner reads protected', async () => {
        vi.stubEnv('ANONYMOUS_PREFLIGHT_CLAIM_SECRET', '');
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        expect((await createPreflight(postRequest())).status).toBe(503);
        expect((await getPreflight(new Request('https://example.com'), context())).status)
            .toBe(401);
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.store.findForOwner).not.toHaveBeenCalled();
    });

    it('lets a claim holder read anonymous eligibility and exact stored prices', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        vi.stubEnv('IMAGE_PROXY_SIGNING_SECRET', imageProxySigningSecret);
        const snapshot = buildReadyPreflightSnapshot(
            targetProfile(),
            'production',
        ) as ReadyPreflightSnapshot;
        mocks.anonymousRead.mockResolvedValue({
            preflightId,
            status: 'ready',
            expiresAt,
            blockedCode: null,
            readySnapshot: snapshot,
            exclusionDecision: 'pending',
        });

        const response = await getPreflight(new Request('https://example.com', {
            headers: { 'x-preflight-claim-token': 'v1.claim.signature' },
        }), context());

        expect(response.status).toBe(200);
        expect(mocks.anonymousRead).toHaveBeenCalledWith(
            preflightId,
            'v1.claim.signature',
            expect.objectContaining({ client: expect.any(Object) }),
        );
        const body = await response.json() as {
            plans: Array<{ planId: string; price: { amountKrw: number | null } }>;
        };
        const byPlan = Object.fromEntries(body.plans.map(plan => [plan.planId, plan]));
        expect(byPlan.basic.price.amountKrw).toBe(9_900);
        expect(byPlan.standard.price.amountKrw).toBe(19_900);
    });

    it('updates anonymous exclusion only through the claim-bound client path', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });

        const response = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'x-preflight-claim-token': 'v1.claim.signature',
            },
            body: JSON.stringify({ decision: 'skip' }),
        }), context());

        expect(response.status).toBe(204);
        expect(mocks.anonymousExclusion).toHaveBeenCalledWith({
            preflightId,
            claimToken: 'v1.claim.signature',
            decision: 'skip',
            excludedInstagramId: null,
        }, expect.objectContaining({ client: expect.any(Object) }));
        expect(mocks.store.setExclusion).not.toHaveBeenCalled();
    });

    it('classifies anonymous exclusion persistence failures as retryable persistence errors', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        mocks.anonymousExclusion.mockRejectedValueOnce(
            new Error('ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:exclusion'),
        );
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        try {
            const response = await patchPreflight(new Request('https://example.com', {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json',
                    'x-preflight-claim-token': 'v1.claim.signature',
                },
                body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'excluded.user' }),
            }), context());

            expect(response.status).toBe(500);
            expect(mocks.emit).toHaveBeenCalledWith({
                event: 'preflight.failed',
                severity: 'error',
                fields: expect.objectContaining({
                    operation: 'exclusion',
                    disposition: 'failed',
                    error_code: 'PREFLIGHT_PERSISTENCE_ERROR',
                }),
                error: expect.any(Error),
            });
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('maps stale or foreign anonymous claim failures to unauthorized', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        mocks.anonymousExclusion.mockRejectedValueOnce(new AnonymousPreflightClaimInvalidError());

        const response = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'x-preflight-claim-token': 'v1.claim.signature',
            },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'excluded.user' }),
        }), context());

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('maps anonymous lifecycle and immutable failures to conflict', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        mocks.anonymousExclusion.mockRejectedValueOnce(
            new PreflightImmutableError('ANALYSIS_V2_PREFLIGHT_EXPIRED'),
        );

        const response = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'x-preflight-claim-token': 'v1.claim.signature',
            },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'excluded.user' }),
        }), context());

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({
            code: 'ANALYSIS_V2_PREFLIGHT_EXPIRED',
        });
    });

    it('creates an anonymous preflight with a claim token and the isolated Apify dispatch', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        vi.stubEnv(
            'ANONYMOUS_PREFLIGHT_CLAIM_SECRET',
            'anonymous-preflight-test-secret-with-at-least-32-bytes',
        );
        vi.stubEnv(
            'ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET',
            Buffer.alloc(32, 7).toString('base64url'),
        );

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(202);
        await expect(response.json()).resolves.toMatchObject({
            preflightId,
            status: 'pending',
            claimToken: expect.stringMatching(/^v1\./),
        });
        expect(mocks.anonymousCreate).toHaveBeenCalledWith(expect.objectContaining({
            targetInstagramId: 'target.name',
            idempotencyKey: 'preflight-key-000000000000',
            ipHash: expect.stringMatching(/^[a-f0-9]{64}$/),
            deviceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
            dailyLimit: 300,
        }), expect.objectContaining({ client: mocks.admin }));
        expect(mocks.enqueue).toHaveBeenCalledWith(preflightId, 1, {
            config: taskConfig,
            reservationToken: '323e4567-e89b-42d3-a456-426614174000', // gitleaks:allow -- UUID fixture
        });
        expect(mocks.anonymousMark).toHaveBeenCalledWith(expect.objectContaining({
            preflightId,
            generation: 1,
        }), expect.any(Object));
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toContain('target.name');
    });

    it('keeps anonymous polling attached when project billing blocks dispatch', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        vi.stubEnv('ANONYMOUS_PREFLIGHT_CLAIM_SECRET', 'anonymous-preflight-test-secret-with-at-least-32-bytes');
        vi.stubEnv('ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET', Buffer.alloc(32, 7).toString('base64url'));
        mocks.enqueue.mockRejectedValue(new PreflightTaskEnqueueError('terminal', 'CLOUD_TASKS_BILLING_DISABLED'));

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(202);
        await expect(response.json()).resolves.toMatchObject({
            preflightId,
            status: 'pending',
            claimToken: expect.stringMatching(/^v1\./),
        });
        expect(mocks.anonymousMark).not.toHaveBeenCalled();
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ event: 'preflight.requested' }));
    });

    it('fails closed for the reserved demo target before anonymous admission or dispatch', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });

        const response = await createPreflight(postRequest({ targetInstagramId: 'junho_dem' }));

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toMatchObject({
            code: 'DEMO_LOGIN_REQUIRED',
        });
        expect(response.headers.get('x-analytics-eligible')).toBe('0');
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(response);
        expect(mocks.anonymousCreate).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.emit).not.toHaveBeenCalled();
    });

    it('fails closed for an authenticated non-operator before production admission', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', '323e4567-e89b-42d3-a456-426614174000');

        const response = await createPreflight(postRequest({ targetInstagramId: 'junho_dem' }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
            code: 'DEMO_OPERATOR_REQUIRED',
        });
        expect(response.headers.get('x-analytics-eligible')).toBe('0');
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(response);
        expect(mocks.requireActiveAccountClassification).toHaveBeenCalledWith(userId);
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.store.reserveDispatch).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.emit).not.toHaveBeenCalled();
    });

    it('strictly validates the body and idempotency key', async () => {
        expect((await createPreflight(postRequest({
            targetInstagramId: 'target',
            extra: true,
        }))).status).toBe(400);
        expect((await createPreflight(postRequest(undefined, 'short'))).status).toBe(400);
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
    });

    it('captures and binds the exact authenticated target before acknowledging preflight', async () => {
        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            undefined,
            {
                captureToken: 'v1.opaque.signed-token',
            },
        ));

        expect(response.status).toBe(202);
        expect(mocks.landingCaptureBind).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                preflightId,
                targetInstagramId: 'target.name',
                landingCaptureToken: 'v1.opaque.signed-token',
                anonymousDeviceId: '123e4567-e89b-42d3-a456-426614174000',
                authUserId: userId,
            }),
        );
        expect(mocks.store.reserveDispatch).toHaveBeenCalledOnce();
    });

    it('rejects authenticated preflight without a stable browser identifier', async () => {
        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            undefined,
            { deviceId: null },
        ));

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ code: 'DEVICE_ID_REQUIRED' });
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.landingCaptureBind).not.toHaveBeenCalled();
    });

    it('fails closed before authenticated preflight persistence for a retired account', async () => {
        mocks.requireActiveAccountClassification.mockRejectedValue(
            new AccountPrincipalAdmissionError(),
        );

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
            code: 'ACCOUNT_ADMISSION_DENIED',
        });
        expect(mocks.requireActiveAccountClassification).toHaveBeenCalledWith(userId);
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('keeps ordinary preflight isolated from beta body, header, query, and referrer hints', async () => {
        mocks.trustedAccessMode.mockReturnValue('production');
        const response = await createPreflight(new Request(
            'https://example.com/api/analysis/preflight?channel=betatest',
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'idempotency-key': 'preflight-key-000000000000',
                    'x-anonymous-device-id': '123e4567-e89b-42d3-a456-426614174000',
                    'x-analysis-beta': 'true',
                    referer: 'https://example.com/analyze?betatest=true',
                },
                body: JSON.stringify({ targetInstagramId: 'target.name' }),
            }
        ));
        expect(response.status).toBe(202);
        expect(mocks.store.createOrReplay).toHaveBeenCalledWith(
            expect.objectContaining({
                accessMode: 'production',
                targetInputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
            })
        );
        expect(mocks.enqueue).toHaveBeenCalledWith(
            preflightId, 1, expect.any(Object)
        );
    });

    it('blocks new intake without stopping already authenticated workers', async () => {
        mocks.admissionAvailable.mockReturnValue(false);
        const response = await createPreflight(postRequest());
        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toMatchObject({
            code: 'V2_PIPELINE_UNAVAILABLE',
        });
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
    });

    it('admits only a user, target, and idempotency-bound signed canary', async () => {
        const secret = Buffer.alloc(32, 13).toString('base64url');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', secret);
        mocks.admissionAvailable.mockReturnValue(false);
        const token = createAnalysisTestAdmission({
            userId,
            targetInstagramId: 'target.name',
            idempotencyKey: 'preflight-key-000000000000',
            nonce: 'preflight_admission_nonce_01',
        }, { secret });

        const accepted = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            token
        ));
        expect(accepted.status).toBe(202);
        expect(mocks.store.createOrReplay).toHaveBeenCalledOnce();

        vi.clearAllMocks();
        mocks.createClient.mockResolvedValue({
            auth: { getUser: mocks.getUser },
            from: mocks.admin.from,
            rpc: vi.fn(),
        });
        mocks.getUser.mockResolvedValue({
            data: {
                user: {
                    id: userId,
                    email: 'owner@example.com',
                    app_metadata: { provider: 'google' },
                },
            },
            error: null,
        });
        const rejected = await createPreflight(postRequest(
            { targetInstagramId: 'other.target' },
            'preflight-key-000000000000',
            token
        ));
        expect(rejected.status).toBe(503);
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
    });

    it('accepts email auth only for a valid signed E2E runner admission', async () => {
        const secret = Buffer.alloc(32, 13).toString('base64url');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', secret);
        mocks.getUser.mockResolvedValue({
            data: {
                user: {
                    id: userId,
                    email: 'runner@example.com',
                    app_metadata: { provider: 'email', analysis_test_runner_v1: 'basic' },
                },
            },
            error: null,
        });
        const token = createAnalysisTestAdmission({
            userId,
            targetInstagramId: 'target.name',
            idempotencyKey: 'preflight-key-000000000000',
            nonce: 'preflight_admission_nonce_06',
        }, { secret });

        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            token,
        ));

        await expect(response.clone().json()).resolves.not.toMatchObject({
            code: 'UNSUPPORTED_AUTH',
        });
        expect(response.status).toBe(202);
        expect(mocks.requireActiveE2eTestRunner).toHaveBeenCalledOnce();
        expect(mocks.store.createOrReplay).toHaveBeenCalledWith(
            expect.objectContaining({ authProvider: 'email', accessMode: 'test_entitlement' }),
        );
    });

    it('rejects an ordinary email-auth preflight before persistence', async () => {
        mocks.getUser.mockResolvedValue({
            data: {
                user: {
                    id: userId,
                    email: 'runner@example.com',
                    app_metadata: { provider: 'email' },
                },
            },
            error: null,
        });

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ code: 'UNSUPPORTED_AUTH' });
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
    });

    it('fails closed for an email-auth runner with a mismatched signed admission', async () => {
        const secret = Buffer.alloc(32, 13).toString('base64url');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', secret);
        mocks.admissionAvailable.mockReturnValue(true);
        mocks.getUser.mockResolvedValue({
            data: {
                user: {
                    id: userId,
                    email: 'runner@example.com',
                    app_metadata: { provider: 'email', analysis_test_runner_v1: 'basic' },
                },
            },
            error: null,
        });
        const token = createAnalysisTestAdmission({
            userId,
            targetInstagramId: 'different.target',
            idempotencyKey: 'preflight-key-000000000000',
            nonce: 'preflight_admission_nonce_07',
        }, { secret });

        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            token,
        ));

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toMatchObject({
            code: 'V2_PIPELINE_UNAVAILABLE',
        });
        expect(mocks.requireActiveE2eTestRunner).not.toHaveBeenCalled();
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('rejects an email-auth runner when signed admission classification fails', async () => {
        const secret = Buffer.alloc(32, 13).toString('base64url');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', secret);
        mocks.getUser.mockResolvedValue({
            data: {
                user: {
                    id: userId,
                    email: 'runner@example.com',
                    app_metadata: { provider: 'email', analysis_test_runner_v1: 'basic' },
                },
            },
            error: null,
        });
        mocks.requireActiveE2eTestRunner.mockRejectedValue(
            new AccountPrincipalAdmissionError(),
        );
        const token = createAnalysisTestAdmission({
            userId,
            targetInstagramId: 'target.name',
            idempotencyKey: 'preflight-key-000000000000',
            nonce: 'preflight_admission_nonce_08',
        }, { secret });

        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            token,
        ));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
            code: 'ACCOUNT_ADMISSION_DENIED',
        });
        expect(mocks.requireActiveE2eTestRunner).toHaveBeenCalledWith(
            expect.objectContaining({
                id: userId,
                app_metadata: { provider: 'email', analysis_test_runner_v1: 'basic' },
            }),
        );
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('rejects a valid signed canary from a non-E2E principal before persistence', async () => {
        const secret = Buffer.alloc(32, 13).toString('base64url');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', secret);
        mocks.admissionAvailable.mockReturnValue(false);
        mocks.requireActiveE2eTestRunner.mockRejectedValue(
            new AccountPrincipalAdmissionError(),
        );
        const token = createAnalysisTestAdmission({
            userId,
            targetInstagramId: 'target.name',
            idempotencyKey: 'preflight-key-000000000000',
            nonce: 'preflight_admission_nonce_04',
        }, { secret });

        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            token,
        ));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
            code: 'ACCOUNT_ADMISSION_DENIED',
        });
        expect(mocks.requireActiveE2eTestRunner).toHaveBeenCalledWith(
            expect.objectContaining({ id: userId }),
        );
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
    });

    it('rejects a signed canary whose Auth metadata does not establish an approved E2E runner', async () => {
        const secret = Buffer.alloc(32, 13).toString('base64url');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', secret);
        mocks.admissionAvailable.mockReturnValue(false);
        mocks.requireActiveE2eTestRunner.mockRejectedValue(
            new AccountPrincipalAdmissionError(),
        );
        const token = createAnalysisTestAdmission({
            userId,
            targetInstagramId: 'target.name',
            idempotencyKey: 'preflight-key-000000000000',
            nonce: 'preflight_admission_nonce_05',
        }, { secret });

        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            token,
        ));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
            code: 'ACCOUNT_ADMISSION_DENIED',
        });
        expect(mocks.requireActiveE2eTestRunner).toHaveBeenCalledWith(
            expect.objectContaining({
                id: userId,
                app_metadata: { provider: 'google' },
            }),
        );
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
    });

    it('gives a valid signed canary request-scoped precedence over public production admission', async () => {
        const secret = Buffer.alloc(32, 13).toString('base64url');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', secret);
        mocks.admissionAvailable.mockReturnValue(true);
        mocks.trustedAccessMode.mockReturnValue('production');
        const token = createAnalysisTestAdmission({
            userId,
            targetInstagramId: 'target.name',
            idempotencyKey: 'preflight-key-000000000000',
            nonce: 'preflight_admission_nonce_02',
        }, { secret });

        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            token
        ));

        expect(response.status).toBe(202);
        expect(mocks.store.createOrReplay).toHaveBeenCalledWith(
            expect.objectContaining({ accessMode: 'test_entitlement' })
        );
    });

    it('rejects an invalid supplied canary instead of falling through to public production', async () => {
        const secret = Buffer.alloc(32, 13).toString('base64url');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('ANALYSIS_TEST_ENTITLEMENT_SECRET', secret);
        mocks.admissionAvailable.mockReturnValue(true);
        mocks.trustedAccessMode.mockReturnValue('production');
        const token = createAnalysisTestAdmission({
            userId,
            targetInstagramId: 'different.target',
            idempotencyKey: 'preflight-key-000000000000',
            nonce: 'preflight_admission_nonce_03',
        }, { secret });

        const response = await createPreflight(postRequest(
            { targetInstagramId: 'Target.Name' },
            'preflight-key-000000000000',
            token
        ));

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toMatchObject({
            code: 'V2_PIPELINE_UNAVAILABLE',
        });
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('keeps no-header public admission on the trusted production access mode', async () => {
        mocks.admissionAvailable.mockReturnValue(true);
        mocks.trustedAccessMode.mockReturnValue('production');

        const request = postRequest();
        const response = await createPreflight(request);

        expect(response.status).toBe(202);
        expect(mocks.store.createOrReplay).toHaveBeenCalledWith(
            expect.objectContaining({
                accessMode: 'production',
                quotaDeviceHash: hashAnonymousRateLimitValue(request.headers.get('x-anonymous-device-id')!, 'device'),
            })
        );
    });

    it('uses the account quota if anonymous claims are unavailable', async () => {
        vi.stubEnv('ANONYMOUS_PREFLIGHT_CLAIM_SECRET', '');
        mocks.trustedAccessMode.mockReturnValue('production');
        expect((await createPreflight(postRequest())).status).toBe(202);
        expect(mocks.store.createOrReplay).toHaveBeenCalledWith(expect.objectContaining({ quotaDeviceHash: null }));
    });

    it.each(['anonymous', 'signed-in'])('reports the midnight reset for a %s daily denial', async mode => {
        if (mode === 'anonymous') {
            mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
            mocks.anonymousCreate.mockRejectedValueOnce(new FreePreflightDailyLimitError());
        } else {
            mocks.trustedAccessMode.mockReturnValue('production');
            mocks.store.createOrReplay.mockRejectedValueOnce(new FreePreflightDailyLimitError());
        }

        const response = await createPreflight(postRequest());
        expect(response.status).toBe(429);
        await expect(response.json()).resolves.toMatchObject({
            code: 'PREFLIGHT_FREE_DAILY_CAP', error: expect.stringContaining('00:00(한국시간)'),
        });
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
            event: 'preflight.blocked',
            fields: expect.objectContaining({ error_code: 'RATE_LIMITED', failure_reason: 'free_daily_cap' }),
        }));
    });

    it.each(['anonymous_daily_cap', 'anonymous_actor_targets', 'anonymous_repeat_cap'] as const)(
        'records anonymous 429 source %s and never enqueues work', async source => {
            mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
            vi.stubEnv('ANONYMOUS_PREFLIGHT_CLAIM_SECRET', 'anonymous-preflight-test-secret-with-at-least-32-bytes');
            vi.stubEnv('ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET', Buffer.alloc(32, 7).toString('base64url'));
            mocks.anonymousCreate.mockRejectedValueOnce(new AnonymousPreflightRateLimitedError(source));
            const response = await createPreflight(postRequest());
            expect(response.status).toBe(429);
            expect(mocks.enqueue).not.toHaveBeenCalled();
            expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
                event: 'preflight.blocked', fields: expect.objectContaining({ failure_reason: source, error_code: 'RATE_LIMITED' }),
            }));
        },
    );

    it('maps the atomic per-user creation budget to a bounded 429', async () => {
        mocks.store.createOrReplay.mockRejectedValue(new PreflightRateLimitedError());

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(429);
        await expect(response.json()).resolves.toMatchObject({
            code: 'PREFLIGHT_RATE_LIMITED',
        });
        expect(mocks.store.reserveDispatch).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'preflight.blocked',
            severity: 'info',
            fields: expect.objectContaining({
                user_id: userId,
                target_instagram_id: 'target.name',
                operation: 'preflight',
                disposition: 'rate_limited',
                failure_reason: 'signed_in_owner',
                error_code: 'RATE_LIMITED',
            }),
        });
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toContain('owner@example.com');
    });

    it('records invalid request input as a blocked request rather than a worker failure', async () => {
        const response = await createPreflight(postRequest({ targetInstagramId: 'not valid!' }));

        expect(response.status).toBe(400);
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'preflight.blocked',
            severity: 'info',
            fields: expect.objectContaining({
                operation: 'preflight',
                disposition: 'rejected',
                error_code: 'VALIDATION_ERROR',
            }),
        });
    });

    it('fails closed before persistence when no queue or explicit local runner is available', async () => {
        mocks.resolveDispatch.mockReturnValue({ mode: 'unavailable' });
        const response = await createPreflight(postRequest());
        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toMatchObject({ code: 'QUEUE_UNAVAILABLE' });
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
    });

    it('creates through the identity-bound adapter and enqueues before returning pending', async () => {
        const response = await createPreflight(postRequest());
        expect(response.status).toBe(202);
        await expect(response.json()).resolves.toEqual({
            schemaVersion: 1,
            preflightId,
            expiresAt,
            status: 'pending',
            exclusionDecision: 'pending',
        });
        expect(mocks.store.createOrReplay).toHaveBeenCalledWith({
            userId,
            email: 'owner@example.com',
            authProvider: 'google',
            targetInstagramId: 'target.name',
            targetInputHash: expect.any(String),
            idempotencyKey: 'preflight-key-000000000000',
            accessMode: 'test_entitlement',
        });
        expect(mocks.enqueue).toHaveBeenCalledWith(preflightId, 1, {
            config: taskConfig,
            reservationToken: '323e4567-e89b-42d3-a456-426614174000', // gitleaks:allow -- UUID fixture
        });
        expect(mocks.store.markDispatched).toHaveBeenCalledWith({
            preflightId,
            userId,
            generation: 1,
            reservationToken: '323e4567-e89b-42d3-a456-426614174000', // gitleaks:allow -- UUID fixture
        });
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'preflight.requested',
            severity: 'info',
            fields: expect.objectContaining({
                user_id: userId,
                preflight_id: preflightId,
                target_instagram_id: 'target.name',
                provider: 'google',
                operation: 'preflight',
                disposition: 'requested',
            }),
        });
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toMatch(
            /owner@example|preflight-key-000000000000/
        );
    });

    it('terminalizes only a definitive deterministic task rejection', async () => {
        mocks.enqueue.mockRejectedValue(new PreflightTaskEnqueueError('terminal'));
        const response = await createPreflight(postRequest());
        expect(response.status).toBe(503);
        expect(mocks.store.createOrReplay).toHaveBeenCalled();
        expect(mocks.store.blockQueueUnavailable).toHaveBeenCalledWith(preflightId, userId);
    });

    it('keeps an ambiguous deterministic task reservation replayable', async () => {
        mocks.enqueue.mockRejectedValue(new PreflightTaskEnqueueError('replayable'));
        const response = await createPreflight(postRequest());
        expect(response.status).toBe(503);
        expect(mocks.store.createOrReplay).toHaveBeenCalled();
        expect(mocks.store.blockQueueUnavailable).not.toHaveBeenCalled();
        expect(mocks.store.markDispatched).not.toHaveBeenCalled();
    });

    it('keeps authenticated polling attached when project billing blocks dispatch', async () => {
        mocks.trustedAccessMode.mockReturnValue('production');
        mocks.enqueue.mockRejectedValue(new PreflightTaskEnqueueError('terminal', 'CLOUD_TASKS_BILLING_DISABLED'));

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(202);
        await expect(response.json()).resolves.toMatchObject({ preflightId, status: 'pending' });
        expect(mocks.store.blockQueueUnavailable).not.toHaveBeenCalled();
        expect(mocks.store.markDispatched).not.toHaveBeenCalled();
        expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ event: 'preflight.requested' }));
    });

    it('ends the reservation when billing prevents dispatch outside public production intake', async () => {
        mocks.trustedAccessMode.mockReturnValue('test_entitlement');
        mocks.enqueue.mockRejectedValue(new PreflightTaskEnqueueError('terminal', 'CLOUD_TASKS_BILLING_DISABLED'));

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(503);
        expect(mocks.store.blockQueueUnavailable).toHaveBeenCalledWith(preflightId, userId);
        expect(mocks.store.markDispatched).not.toHaveBeenCalled();
    });

    it('does not enqueue another task when an idempotent replay returns an existing row', async () => {
        mocks.store.createOrReplay.mockResolvedValue({
            preflightId,
            expiresAt,
            created: false,
            status: 'pending',
        });
        mocks.store.reserveDispatch.mockResolvedValue({
            shouldEnqueue: false,
            generation: 1,
            reservationToken: null,
            status: 'pending',
        });

        expect((await createPreflight(postRequest())).status).toBe(200);
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.after).not.toHaveBeenCalled();
    });

    it('uses after only for the explicit local runner', async () => {
        mocks.resolveDispatch.mockReturnValue({ mode: 'local_after' });
        mocks.process.mockImplementation(async (_id, dependencies) => {
            dependencies?.observer?.({
                type: 'profile_collected',
                preflightId,
                userId,
                targetInstagramId: 'target.name',
                followersCount: 350,
                followingCount: 300,
            });
            dependencies?.observer?.({
                type: 'completed',
                outcome: 'ready',
                preflightId,
                userId,
                targetInstagramId: 'target.name',
                followersCount: 350,
                followingCount: 300,
                requiredPlan: 'basic',
            });
            return 'ready';
        });
        const response = await createPreflight(postRequest());
        expect(response.status).toBe(202);
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.after).toHaveBeenCalledOnce();
        await mocks.after.mock.calls[0][0]();
        expect(mocks.process).toHaveBeenCalledWith(preflightId, {
            settleBetaCredit: expect.any(Function),
            observer: expect.any(Function),
        });
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'preflight.profile_collected',
            severity: 'info',
            fields: expect.objectContaining({
                user_id: userId,
                preflight_id: preflightId,
                target_instagram_id: 'target.name',
                input_count: 350,
                output_count: 300,
                operation: 'profile',
                disposition: 'success',
            }),
        });
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'preflight.completed',
            severity: 'info',
            fields: expect.objectContaining({
                user_id: userId,
                preflight_id: preflightId,
                target_instagram_id: 'target.name',
                input_count: 350,
                output_count: 300,
                plan_id: 'basic',
                operation: 'profile',
                disposition: 'ready',
            }),
        });
        expect(mocks.flush).toHaveBeenCalledOnce();
    });

    it('logs and flushes a blocked local profile outcome at the background boundary', async () => {
        mocks.resolveDispatch.mockReturnValue({ mode: 'local_after' });
        mocks.process.mockImplementation(async (_id, dependencies) => {
            dependencies?.observer?.({
                type: 'profile_collected',
                preflightId,
                userId,
                targetInstagramId: 'target.name',
                followersCount: 401,
                followingCount: 302,
            });
            dependencies?.observer?.({
                type: 'completed',
                outcome: 'blocked',
                preflightId,
                userId,
                targetInstagramId: 'target.name',
                followersCount: 401,
                followingCount: 302,
                errorCode: 'TARGET_PRIVATE',
            });
            return 'blocked';
        });

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(202);
        await mocks.after.mock.calls[0][0]();
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'preflight.completed',
            severity: 'warn',
            fields: expect.objectContaining({
                user_id: userId,
                preflight_id: preflightId,
                target_instagram_id: 'target.name',
                input_count: 401,
                output_count: 302,
                disposition: 'blocked',
                error_code: 'TARGET_PRIVATE',
            }),
        });
        expect(mocks.flush).toHaveBeenCalledOnce();
    });

    it('logs and flushes a retrying local failure without leaking its cause', async () => {
        const error = new Error('private provider response bearer-secret');
        mocks.resolveDispatch.mockReturnValue({ mode: 'local_after' });
        mocks.process.mockImplementation(async (_id, dependencies) => {
            dependencies?.observer?.({
                type: 'failed',
                preflightId,
                userId,
                targetInstagramId: 'target.name',
                category: 'rate_limit',
                retryable: true,
                httpStatus: 429,
                workerAttemptCount: 2,
            });
            throw error;
        });

        const response = await createPreflight(postRequest());

        expect(response.status).toBe(202);
        await mocks.after.mock.calls[0][0]();
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'preflight.failed',
            severity: 'error',
            fields: expect.objectContaining({
                user_id: userId,
                preflight_id: preflightId,
                target_instagram_id: 'target.name',
                retryable: true,
                status: 429,
                attempt: 2,
                error_code: 'RATE_LIMITED',
            }),
        });
        expect(JSON.stringify(mocks.emit.mock.calls)).not.toMatch(
            /private provider response|bearer-secret/
        );
        expect(mocks.flush).toHaveBeenCalledOnce();
    });

    it('does not expose legacy server inventory in a ready GET response', async () => {
        vi.stubEnv('IMAGE_PROXY_SIGNING_SECRET', imageProxySigningSecret);
        const snapshot = buildReadyPreflightSnapshot(
            targetProfile(),
            'test_entitlement'
        ) as ReadyPreflightSnapshot;
        mocks.store.findForOwner.mockResolvedValue({
            preflightId,
            status: 'ready',
            expiresAt,
            blockedCode: null,
            readySnapshot: snapshot,
            exclusionDecision: 'skip',
        });

        const response = await getPreflight(new Request('https://example.com'), context());

        expect(response.status).toBe(200);
        expect(mocks.admin.from).not.toHaveBeenCalledWith('earlybird_plan_inventory');
        const body = await response.json() as {
            plans: Array<{ planId: string; remainingSlots?: number }>;
        };
        expect(body.plans).toHaveLength(3);
        expect(body.plans.every(plan => !('remainingSlots' in plan))).toBe(true);
    });

    it('never queries earlybird plan inventory for a pending GET', async () => {
        const response = await getPreflight(new Request('https://example.com'), context());

        expect(response.status).toBe(200);
        expect(mocks.admin.from).not.toHaveBeenCalledWith('earlybird_plan_inventory');
    });

    it('ends polling immediately for a retry-exhausted queue-unavailable block', async () => {
        mocks.store.findForOwner.mockResolvedValue({
            preflightId,
            status: 'blocked',
            expiresAt,
            blockedCode: 'QUEUE_UNAVAILABLE',
            readySnapshot: null,
            exclusionDecision: 'pending',
        });

        const response = await getPreflight(new Request('https://example.com'), context());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            schemaVersion: 1,
            preflightId,
            expiresAt,
            status: 'blocked',
            exclusionDecision: 'pending',
            code: 'QUEUE_UNAVAILABLE',
        });
        expect(mocks.admin.from).not.toHaveBeenCalledWith('earlybird_plan_inventory');
    });

    it('owner-filters GET and maps expired rows to a bounded 410', async () => {
        expect((await getPreflight(new Request('https://example.com'), context())).status)
            .toBe(200);
        expect(mocks.store.findForOwner).toHaveBeenCalledWith(
            preflightId,
            userId,
            expect.objectContaining({ client: expect.any(Object) }),
        );

        const pendingResponse = await getPreflight(
            new Request('https://example.com'),
            context()
        );
        await expect(pendingResponse.json()).resolves.toEqual({
            schemaVersion: 1,
            preflightId,
            expiresAt,
            status: 'pending',
            exclusionDecision: 'pending',
        });

        mocks.store.findForOwner.mockResolvedValue({
            preflightId,
            status: 'expired',
            expiresAt,
            blockedCode: null,
            readySnapshot: null,
            exclusionDecision: 'pending',
        });
        const expired = await getPreflight(new Request('https://example.com'), context());
        expect(expired.status).toBe(410);
        await expect(expired.json()).resolves.toMatchObject({ code: 'PREFLIGHT_EXPIRED' });
    });

    it('fails closed before authenticated preflight status or exclusion access for a retired account', async () => {
        mocks.requireActiveAccountClassification.mockRejectedValue(
            new AccountPrincipalAdmissionError(),
        );

        const read = await getPreflight(new Request('https://example.com'), context());
        const update = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'skip' }),
        }), context());

        expect(read.status).toBe(403);
        expect(update.status).toBe(403);
        expect(mocks.requireActiveAccountClassification).toHaveBeenCalledTimes(2);
        expect(mocks.store.findForOwner).not.toHaveBeenCalled();
        expect(mocks.store.setExclusion).not.toHaveBeenCalled();
    });

    it('owner-recovers a consumed request even after the preflight TTL', async () => {
        mocks.store.findForOwner.mockResolvedValue({
            preflightId,
            status: 'consumed',
            expiresAt: '2026-07-13T12:00:00.000Z',
            blockedCode: null,
            readySnapshot: null,
            exclusionDecision: 'exclude',
        });

        const response = await getPreflight(new Request('https://example.com'), context());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            schemaVersion: 1,
            preflightId,
            status: 'consumed',
            exclusionDecision: 'exclude',
            requestId: consumedRequestId,
        });
        expect(mocks.admin.from).toHaveBeenCalledWith('analysis_requests');
        expect(mocks.adminQuery.eq).toHaveBeenNthCalledWith(1, 'preflight_id', preflightId);
        expect(mocks.adminQuery.eq).toHaveBeenNthCalledWith(2, 'user_id', userId);
        expect(mocks.adminQuery.eq).toHaveBeenNthCalledWith(3, 'pipeline_version', 'v2');
    });

    it('fails closed when a consumed owner row has no bound request', async () => {
        mocks.store.findForOwner.mockResolvedValue({
            preflightId,
            status: 'consumed',
            expiresAt,
            blockedCode: null,
            readySnapshot: null,
            exclusionDecision: 'skip',
        });
        mocks.adminQuery.maybeSingle.mockResolvedValue({
            data: {
                id: null,
                user_id: userId,
                preflight_id: preflightId,
                pipeline_version: 'v2',
            },
            error: null,
        });

        const response = await getPreflight(new Request('https://example.com'), context());

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
            schemaVersion: 1,
            code: 'ANALYSIS_FAILED',
            error: '사전 점검 상태 조회에 실패했습니다.',
        });
    });

    it('strictly stores exclude/skip decisions and rejects target exclusion', async () => {
        const response = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'Girlfriend.Name' }),
        }), context());
        expect(response.status).toBe(204);
        expect(mocks.store.setExclusion).toHaveBeenCalledWith(
            {
                preflightId,
                userId,
                decision: 'exclude',
                excludedInstagramId: 'girlfriend.name',
            },
            expect.objectContaining({ client: expect.any(Object) }),
        );
        expect(mocks.emit).toHaveBeenCalledWith({
            event: 'preflight.exclusion_decided',
            severity: 'info',
            fields: expect.objectContaining({
                user_id: userId,
                preflight_id: preflightId,
                excluded_instagram_id: 'girlfriend.name',
                operation: 'exclusion',
                disposition: 'accepted',
            }),
        });

        mocks.store.setExclusion.mockRejectedValueOnce(new InvalidPreflightExclusionError());
        const rejected = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'target.name' }),
        }), context());
        expect(rejected.status).toBe(400);
        await expect(rejected.json()).resolves.toMatchObject({ code: 'INVALID_EXCLUSION' });

        mocks.store.setExclusion.mockRejectedValueOnce(new PreflightImmutableError());
        const conflict = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'skip' }),
        }), context());
        expect(conflict.status).toBe(409);
        await expect(conflict.json()).resolves.toMatchObject({ code: 'PREFLIGHT_IMMUTABLE' });
    });

    it('rechecks both env and authenticated DB grant before a beta exclusion mutation', async () => {
        mocks.store.hasBetaEntryProvenance.mockResolvedValue(true);
        mocks.betaEnabled.mockReturnValue(false);
        const disabled = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'skip' }),
        }), context());
        expect(disabled.status).toBe(403);
        expect(mocks.store.setExclusion).not.toHaveBeenCalled();

        mocks.betaEnabled.mockReturnValue(true);
        mocks.betaAccess.mockResolvedValue(false);
        const revoked = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'skip' }),
        }), context());
        expect(revoked.status).toBe(403);
        expect(mocks.store.setExclusion).not.toHaveBeenCalled();
    });

    it('observes an unexpected exclusion persistence failure without changing its response', async () => {
        const failure = new Error('PREFLIGHT_PERSISTENCE_ERROR: exclusion failed (PGRST202).');
        mocks.store.setExclusion.mockRejectedValueOnce(failure);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        try {
            const response = await patchPreflight(new Request('https://example.com', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ decision: 'skip' }),
            }), context());

            expect(response.status).toBe(500);
            await expect(response.json()).resolves.toMatchObject({ code: 'ANALYSIS_FAILED' });
            expect(mocks.emit).toHaveBeenCalledWith({
                event: 'preflight.failed',
                severity: 'error',
                fields: expect.objectContaining({
                    user_id: userId,
                    preflight_id: preflightId,
                    operation: 'exclusion',
                    disposition: 'failed',
                    error_code: 'PREFLIGHT_PERSISTENCE_ERROR',
                }),
                error: failure,
            });
            expect(errorSpy).toHaveBeenCalledWith(
                'Preflight exclusion update failed (PREFLIGHT_PERSISTENCE_ERROR).'
            );
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('acknowledges an excluded decision only after the atomic database boundary succeeds', async () => {
        const response = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'Girlfriend.Name' }),
        }), context());

        expect(response.status).toBe(204);
        expect(mocks.store.setExclusion).toHaveBeenCalledWith({
            preflightId,
            userId,
            decision: 'exclude',
            excludedInstagramId: 'girlfriend.name',
        }, expect.objectContaining({ client: expect.any(Object) }));
    });

    it('returns a retryable failure when the atomic exclusion boundary fails', async () => {
        mocks.store.setExclusion.mockRejectedValueOnce(new Error('landing lead database unavailable'));

        const excluded = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'girlfriend.name' }),
        }), context());
        expect(excluded.status).toBe(500);
        expect(mocks.store.setExclusion).toHaveBeenCalledTimes(1);
    });

    it('does not acknowledge an exclusion when the atomic lead insert rolls back', async () => {
        mocks.store.setExclusion.mockRejectedValueOnce(new Error('LANDING_LEAD_TARGET_MISSING'));

        const response = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'girlfriend.name' }),
        }), context());

        expect(response.status).toBe(500);
        expect(mocks.store.setExclusion).toHaveBeenCalledTimes(1);
    });

    it('does not acknowledge an invalid exclusion decision', async () => {
        mocks.store.setExclusion.mockRejectedValueOnce(new InvalidPreflightExclusionError());

        const response = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'exclude', excludedInstagramId: 'target.name' }),
        }), context());

        expect(response.status).toBe(400);
        expect(mocks.store.setExclusion).toHaveBeenCalledTimes(1);
    });

    it('does not capture skip decisions', async () => {
        const skipped = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'skip' }),
        }), context());
        expect(skipped.status).toBe(204);
        expect(mocks.after).not.toHaveBeenCalled();
    });

    it('isolates the exact allowlisted synthetic target before reservation, task, and provider work', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoStore.createOrReplay.mockResolvedValue({
            run: {
                id: preflightId, user_id: userId, target_instagram_id: 'junho_dem',
                fixture_version: 'synthetic-fixture-v1', idempotency_key: 'preflight-key-000000000000',
                duration_seconds: 75, created_at: expiresAt, started_at: null,
            },
            created: true,
        });

        const response = await createPreflight(postRequest({ targetInstagramId: 'junho_dem' }));
        expect(response.status).toBe(202);
        await expect(response.json()).resolves.toMatchObject({ demo: true, preflightId });
        expect(response.headers.get('x-analytics-eligible')).toBe('0');
        expect(mocks.demoStore.createOrReplay).toHaveBeenCalledOnce();
        expect(mocks.demoStore.startForOwner).toHaveBeenCalledWith(preflightId, userId);
        expect(response.headers.get('set-cookie')).toContain(
            `demo-analysis-result-${preflightId}=preflight-key-000000000000`,
        );
        expect(response.headers.get('set-cookie')).toContain(
            `Path=/api/analysis/v2/result/${preflightId}`,
        );
        expect(response.headers.get('set-cookie')).toContain('HttpOnly');
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.store.reserveDispatch).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.process).not.toHaveBeenCalled();
        expect(mocks.resolveDispatch).not.toHaveBeenCalled();
        expect(mocks.emit).not.toHaveBeenCalled();
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(response);
        vi.unstubAllEnvs();
    });

    it('replays an exact demo preflight with an idempotent start, marker, and scoped cookie', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoStore.createOrReplay.mockResolvedValue({
            run: {
                id: preflightId, user_id: userId, target_instagram_id: 'junho_dem',
                fixture_version: 'synthetic-fixture-v1', idempotency_key: 'preflight-key-replay-000000',
                duration_seconds: 75, created_at: expiresAt,
                started_at: '2030-07-13T12:30:01.000Z',
            },
            created: false,
        });
        mocks.demoStore.startForOwner.mockResolvedValue({
            id: preflightId, user_id: userId, target_instagram_id: 'junho_dem',
            fixture_version: 'synthetic-fixture-v1', idempotency_key: 'preflight-key-replay-000000',
            duration_seconds: 75, created_at: expiresAt,
            started_at: '2030-07-13T12:30:01.000Z',
        });

        const response = await createPreflight(postRequest(
            { targetInstagramId: 'junho_dem' },
            'preflight-key-replay-000000',
        ));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ demo: true, preflightId });
        expect(mocks.demoStore.startForOwner).toHaveBeenCalledWith(preflightId, userId);
        expect(response.headers.get('set-cookie')).toContain(
            `demo-analysis-result-${preflightId}=preflight-key-replay-000000`,
        );
        expect(response.headers.get('set-cookie')).toContain(
            `Path=/api/analysis/v2/result/${preflightId}`,
        );
        expect(response.headers.get('set-cookie')).toContain('HttpOnly');
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.emit).not.toHaveBeenCalled();
    });

    it('routes the normalized demo target to the fixture while a nearby username stays on production admission', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoStore.createOrReplay.mockResolvedValue({
            run: {
                id: preflightId, user_id: userId, target_instagram_id: 'junho_dem',
                fixture_version: 'synthetic-fixture-v1', idempotency_key: 'preflight-key-000000000000',
                duration_seconds: 75, created_at: expiresAt, started_at: null,
            },
            created: true,
        });

        const demoResponse = await createPreflight(postRequest({ targetInstagramId: 'junho_dem' }));
        expect(demoResponse.status).toBe(202);
        expect(demoResponse.headers.get('x-analytics-eligible')).toBe('0');
        expect(mocks.demoStore.createOrReplay).toHaveBeenCalledOnce();
        expect(mocks.store.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.store.reserveDispatch).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.process).not.toHaveBeenCalled();
        expect(mocks.resolveDispatch).not.toHaveBeenCalled();
        expect(mocks.emit).not.toHaveBeenCalled();

        const nearbyResponse = await createPreflight(
            postRequest({ targetInstagramId: 'junho_dem2' }, 'preflight-key-nearby-000000000000'),
        );
        expect(nearbyResponse.status).toBe(202);
        expect(mocks.demoStore.createOrReplay).toHaveBeenCalledOnce();
        expect(mocks.store.createOrReplay).toHaveBeenCalledOnce();
        expect(mocks.store.reserveDispatch).toHaveBeenCalledOnce();
        expect(mocks.enqueue).toHaveBeenCalledOnce();
        expect(mocks.demoStore.startForOwner).toHaveBeenCalledOnce();
    });

    it('does not emit an operational failure event for a demo request with an invalid idempotency key', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);

        const response = await createPreflight(postRequest({ targetInstagramId: 'junho_dem' }, 'too-short'));

        expect(response.status).toBe(400);
        expect(response.headers.get('x-analytics-eligible')).toBe('0');
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(mocks.demoStore.createOrReplay).not.toHaveBeenCalled();
        expect(mocks.emit).not.toHaveBeenCalled();
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(response);
    });

    it('marks every other bounded exact-demo preflight error without marking production', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        const invalid = await createPreflight(postRequest({ targetInstagramId: 'junho_dem', extra: true }));
        expect(invalid.status).toBe(400);
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(invalid);

        mocks.suppressOperationalObservation.mockClear();
        const production = await createPreflight(postRequest({ targetInstagramId: 'target.name', extra: true }));
        expect(production.status).toBe(400);
        expect(mocks.suppressOperationalObservation).not.toHaveBeenCalled();
    });

    it('marks a demo persistence rejection and leaves a production preflight observable', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoStore.createOrReplay.mockResolvedValue(null);
        const rejected = await createPreflight(postRequest({ targetInstagramId: 'junho_dem' }));
        expect(rejected.status).toBe(503);
        expect(rejected.headers.get('x-analytics-eligible')).toBe('0');
        expect(rejected.headers.get('cache-control')).toContain('no-store');
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(rejected);

        mocks.suppressOperationalObservation.mockClear();
        const production = await createPreflight(postRequest({ targetInstagramId: 'target.name' }));
        expect(production.status).toBe(202);
        expect(mocks.suppressOperationalObservation).not.toHaveBeenCalled();
    });

    it('marks a thrown demo persistence failure without emitting the target', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoStore.createOrReplay.mockRejectedValue(new Error('demo persistence unavailable'));

        const response = await createPreflight(postRequest({ targetInstagramId: 'junho_dem' }));

        expect(response.status).toBe(503);
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(response);
        expect(mocks.emit).not.toHaveBeenCalled();
    });

    it('marks demo preflight GET and PATCH responses, including a revoked operator response', async () => {
        const demo = {
            id: preflightId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'preflight-key-000000000000', duration_seconds: 75, created_at: expiresAt, started_at: null,
        };
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoStore.findForOwner.mockResolvedValue(demo);

        const ready = await getPreflight(new Request('https://example.com'), context());
        expect(ready.status).toBe(200);
        await expect(ready.json()).resolves.toMatchObject({
            target: demoReadyPreflight(demo, LEGACY_DEMO_FIXTURE_VERSION).target,
        });
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(ready);

        mocks.suppressOperationalObservation.mockClear();
        const acknowledged = await patchPreflight(new Request('https://example.com', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'skip' }),
        }), context());
        expect(acknowledged.status).toBe(204);
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(acknowledged);

        mocks.suppressOperationalObservation.mockClear();
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'false');
        const hidden = await getPreflight(new Request('https://example.com'), context());
        expect(hidden.status).toBe(404);
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(hidden);
    });

    it('reads the exact non-static DB fixture target and fails closed when it is unavailable', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        const fixtureVersion = 'operator-editable-fixture-route-v1';
        const demo = {
            id: preflightId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: fixtureVersion,
            idempotency_key: 'preflight-db-fixture-key', duration_seconds: 38, created_at: expiresAt, started_at: null,
        };
        mocks.demoStore.findForOwner.mockResolvedValue(demo);
        mocks.loadFixture.mockResolvedValue({
            version: fixtureVersion,
            target: { username: 'junho_dem', fullName: 'DB Fixture Target', bio: 'DB fixture bio', profileImage: '/demo-avatars/demo-v3-target-000.webp', followersCount: 600, followingCount: 580, isPrivate: false },
            fixture: { ...createDemoFixture('database-preflight-fixture'), version: fixtureVersion },
        });
        const ready = await getPreflight(new Request('https://example.com'), context());
        expect(ready.status).toBe(200);
        await expect(ready.json()).resolves.toMatchObject({ target: { fullName: 'DB Fixture Target', bio: 'DB fixture bio' } });
        expect(mocks.loadFixture).toHaveBeenCalledWith(fixtureVersion);
        expect(mocks.store.findForOwner).not.toHaveBeenCalled();

        mocks.loadFixture.mockResolvedValue(null);
        const unavailable = await getPreflight(new Request('https://example.com'), context());
        expect(unavailable.status).toBe(503);
        expect(mocks.store.findForOwner).not.toHaveBeenCalled();
        expect(mocks.process).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('presents expired and started demo preflights as terminal lifecycle states', async () => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoStore.findForOwner.mockResolvedValueOnce({
            id: preflightId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'preflight-key-000000000000', duration_seconds: 75,
            created_at: new Date(Date.now() - 30 * 60_000 - 1_000).toISOString(), started_at: null,
        });
        const expired = await getPreflight(new Request('https://example.com'), context());
        expect(expired.status).toBe(410);
        expect(expired.headers.get('x-analytics-eligible')).toBe('0');
        expect(expired.headers.get('cache-control')).toContain('no-store');
        await expect(expired.json()).resolves.toMatchObject({ code: 'PREFLIGHT_EXPIRED' });

        mocks.demoStore.findForOwner.mockResolvedValueOnce({
            id: preflightId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'preflight-key-000000000000', duration_seconds: 75,
            created_at: expiresAt, started_at: new Date().toISOString(),
        });
        const consumed = await getPreflight(new Request('https://example.com'), context());
        expect(consumed.status).toBe(200);
        await expect(consumed.json()).resolves.toMatchObject({ status: 'consumed', requestId: preflightId });
    });

    it.each([
        new Request('https://example.com', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{',
        }),
        new Request('https://example.com', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'invalid' }),
        }),
    ])('marks malformed demo PATCH bodies before production exclusion work', async request => {
        vi.stubEnv('DEMO_ANALYSIS_ENABLED', 'true');
        vi.stubEnv('DEMO_ANALYSIS_OPERATOR_USER_IDS', userId);
        mocks.demoStore.findForOwner.mockResolvedValue({
            id: preflightId, user_id: userId, target_instagram_id: 'junho_dem', fixture_version: 'synthetic-fixture-v1',
            idempotency_key: 'preflight-key-000000000000', duration_seconds: 75, created_at: expiresAt, started_at: null,
        });

        const response = await patchPreflight(request, context());

        expect(response.status).toBe(400);
        expect(mocks.suppressOperationalObservation).toHaveBeenCalledWith(response);
        expect(mocks.emit).not.toHaveBeenCalled();
        expect(mocks.store.setExclusion).not.toHaveBeenCalled();
    });
});
