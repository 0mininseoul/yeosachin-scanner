import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    createClient: vi.fn(),
    getUser: vi.fn(),
    decision: vi.fn(),
    rpc: vi.fn(),
    from: vi.fn(),
    select: vi.fn(),
    eq: vi.fn(),
    deleteRow: vi.fn(),
    maybeSingle: vi.fn(),
    order: vi.fn(),
    limit: vi.fn(),
    or: vi.fn(),
    filterIds: vi.fn(),
    filterScreens: vi.fn(),
    loadProgress: vi.fn(),
    loadLatestEarlybirdOrder: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: mocks.rpc, from: mocks.from } }));
vi.mock('@/lib/services/analysis/score-audit', async () => {
    const actual = await vi.importActual<typeof import('@/lib/services/analysis/score-audit')>(
        '@/lib/services/analysis/score-audit',
    );
    return { ...actual, getAnalysisAuditOperatorDecision: mocks.decision };
});

vi.mock('@/lib/services/analysis/v2-progress-store', () => ({
    analysisV2ProgressStore: { loadForOwner: mocks.loadProgress },
}));

vi.mock('@/lib/services/earlybird/order-status', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/services/earlybird/order-status')>(),
    loadLatestEarlybirdOrder: mocks.loadLatestEarlybirdOrder,
}));

import { GET as getOrderProgress } from '@/app/api/admin/orders/[orderId]/progress/route';
import { POST as setOrderHold } from '@/app/api/admin/orders/[orderId]/hold/route';
import { GET as getOverview } from '../../../../../../app/api/admin/overview/route';
import { GET as getLeadInputs } from '../../../../../../app/api/admin/lead-inputs/route';
import { GET as getPreflightDistribution } from '@/app/api/admin/lead-inputs/summary/route';
import { GET as getOrderCustomers } from '../../../../../../app/api/admin/order-customers/route';
import { DELETE as deleteRetainedDemographics } from '@/app/api/admin/users/retained-demographics/route';
import { GET as getOrders } from '../../../../../../app/api/admin/orders/route';
import { GET as getOrderCosts } from '@/app/api/admin/order-audit/[requestId]/costs/route';
import { GET as getResultFeedback, POST as getUserResultFeedback } from '@/app/api/admin/result-feedback/route';
import { adminOrderStatus, adminOrdersSchema, overviewSchema } from '@/app/admin/console/console-data';
import { setKstDateRange } from '@/app/admin/console/table-date-range';
import { encodeOrderCursor } from '@/lib/services/admin/console-records';
import { POST as getUserOrderHistory } from '@/app/api/admin/user-order-history/route';
import { GET as getUsers, POST as lookupUser } from '../../../../../../app/api/admin/users/route';
import { GET as getUserStats } from '../../../../../../app/api/admin/user-stats/route';

const operatorId = '423e4567-e89b-42d3-a456-426614174001';
const requestId = '623e4567-e89b-42d3-a456-426614174003';
const leadRow = {
    inputAt: '2026-11-19T05:05:00.000+00:00',
    mappingStatus: 'authenticated_user',
    userName: '김민연',
    attributionLabel: 'UTM: 인스타그램',
    targetInstagramId: 'target.account',
    excludedInstagramId: 'excluded.account',
    preflightId: '923e4567-e89b-42d3-a456-426614174006',
    preflightStatus: 'failed',
    preflightStage: 'profile',
    preflightErrorCode: 'TARGET_PRIVATE',
    preflightOutcomeAt: '2026-11-19T05:06:00.000+00:00',
    preflightFollowersCount: null,
    preflightFollowingCount: null,
    preflightIsPrivate: null,
    preflightRequiredPlanId: null,
    preflightScreenAvailable: false,
    cursorCreatedAt: '2026-11-19T05:05:00.000+00:00',
    cursorId: '723e4567-e89b-42d3-a456-426614174004',
};

const orderRow = (id: string) => ({
    orderId: id, requestId: null, orderStatus: 'completed', preflightId: null, preflightScreenArchived: false, planId: 'basic', targetInstagramId: 't.one',
    excludedInstagramId: null, paidAt: '2026-08-30T10:00:00+00:00', paidAmountKrw: 14900, userName: '이현준',
    gender: 'male', birthyear: '1994', attributionLabel: null, deviceLabel: null, bundle: null,
    costSnapshot: { knownUsd: 0.8, conservativeUsd: 1, complete: false, usageUnknown: false },
    cursorPaidAt: '2026-08-30T10:00:00+00:00', cursorId: id,
});

describe('operator console routes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.unstubAllEnvs();
        vi.stubEnv('AMPLITUDE_SECRET_KEY', '');
        mocks.createClient.mockResolvedValue({ auth: { getUser: mocks.getUser } });
        mocks.getUser.mockResolvedValue({ data: { user: { id: operatorId } }, error: null });
        mocks.decision.mockReturnValue('authorized');
        mocks.from.mockReturnValue({ select: mocks.select, delete: mocks.deleteRow });
        mocks.select.mockReturnValue({ eq: mocks.eq, in: mocks.filterIds });
        mocks.filterIds.mockReturnValue({ in: mocks.filterScreens });
        mocks.filterScreens.mockResolvedValue({ data: [], error: null });
        mocks.eq.mockReturnValue({ maybeSingle: mocks.maybeSingle });
    });

    it('loads only operator-visible live progress from the paid order’s current request', async () => {
        const orderId = '30000000-0000-4000-8000-000000000011';
        const ownerId = '30000000-0000-4000-8000-000000000012';
        const successorId = '30000000-0000-4000-8000-000000000013';
        const request = new Request(`https://example.test/api/admin/orders/${orderId}/progress?requestId=${requestId}`);
        const get = () => getOrderProgress(request, { params: Promise.resolve({ orderId }) });

        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await get()).status).toBe(403);
        expect(mocks.from).not.toHaveBeenCalled();

        const order = {
            user_id: ownerId, result_request_id: null, status: 'paid', paid_at: '2026-12-04T07:00:00Z',
            disclosure_text: 'accepted', actual_amount_krw: 4900, expected_amount_krw: 4900, preflight_id: null,
        };
        mocks.maybeSingle.mockResolvedValueOnce({ data: { ...order, disclosure_text: 'retained_order_ledger' }, error: null });
        expect((await get()).status).toBe(404);
        expect(mocks.rpc).not.toHaveBeenCalled();

        mocks.maybeSingle.mockResolvedValueOnce({ data: order, error: null });
        mocks.rpc.mockResolvedValue({ data: true, error: null });
        const queued = await get();
        expect(await queued.json()).toMatchObject({ status: 'queued', progressBp: null });
        expect(queued.headers.get('Cache-Control')).toBe('private, no-store');
        expect(mocks.loadProgress).not.toHaveBeenCalled();

        const linked = { ...order, result_request_id: successorId, status: 'analysis_in_progress' };
        mocks.maybeSingle.mockResolvedValueOnce({ data: linked, error: null });
        const track = { state: 'running', progressBp: 3500, stageCode: 'PROFILE_SCREENING', done: 7, total: 20 };
        mocks.loadProgress.mockResolvedValueOnce({
            snapshot: {
                status: 'processing', progressBp: 3500,
                candidateMedia: [{ imageUrl: 'private' }], activeProfile: { maskedUsername: 'pr***' },
                tracks: { relationshipAi: track, interactions: track, finalization: track },
            }, events: [],
        });
        const body = await (await get()).json();
        expect(body).toMatchObject({ status: 'processing', progressBp: 3500, message: '맞팔 계정을 판독하고 있습니다.' });
        expect(body.tracks.relationshipAi).toEqual({ state: 'running', progressBp: 3500 });
        expect(body).not.toHaveProperty('candidateMedia');
        expect(body).not.toHaveProperty('activeProfile');
        expect(mocks.eq).toHaveBeenLastCalledWith('id', orderId);
        expect(mocks.loadProgress).toHaveBeenLastCalledWith({ requestId: successorId, userId: ownerId, eventLimit: 50 });

        mocks.maybeSingle.mockResolvedValueOnce({ data: { ...linked, status: 'completed' }, error: null });
        expect(await (await get()).json()).toMatchObject({ status: 'completed', progressBp: 10_000 });
        expect(mocks.loadProgress).toHaveBeenCalledTimes(1);
    });

    it('returns the owner-screen projection for the linked paid request to an operator only', async () => {
        const orderId = '30000000-0000-4000-8000-000000000011';
        const ownerId = '30000000-0000-4000-8000-000000000012';
        const successorId = '30000000-0000-4000-8000-000000000013';
        const request = new Request(`https://example.test/api/admin/orders/${orderId}/progress?view=customer&currentRequest=${requestId}&afterSeq=50`);
        const get = () => getOrderProgress(request, { params: Promise.resolve({ orderId }) });
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await get()).status).toBe(403);
        expect(mocks.loadProgress).not.toHaveBeenCalled();

        const order = {
            user_id: ownerId, result_request_id: successorId, status: 'analysis_in_progress', paid_at: '2026-12-04T07:00:00Z',
            disclosure_text: 'accepted', actual_amount_krw: 4900, expected_amount_krw: 4900, preflight_id: null,
        };
        mocks.maybeSingle.mockResolvedValueOnce({ data: order, error: null });
        mocks.rpc
            .mockResolvedValueOnce({ data: true, error: null })
            .mockResolvedValueOnce({ data: { waiting: false, startedAt: '2026-12-04T07:00:15Z', expectedMaxMinutes: 30 }, error: null });
        const track = { state: 'running', progressBp: 0, stageCode: 'PROFILE_SCREENING', done: 0, total: 20 };
        const snapshot = {
            schemaVersion: 1, requestId: successorId, revision: 1, status: 'processing', progressBp: 0, backgroundProcessing: true,
            tracks: { relationshipAi: track, interactions: track, finalization: track },
            activeProfile: null, candidateMedia: [{ maskedUsername: 'pr***', imageUrl: null, feedImageUrls: [] }],
            etaRange: null, lastEventSeq: 0,
        };
        mocks.loadProgress.mockResolvedValueOnce({ snapshot, events: [] });
        const response = await get();
        expect(response.status).toBe(200);
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await response.json()).toEqual({
            kind: 'progress', progress: { schemaVersion: 1, snapshot, events: [] }, expectedAnalysisMaxMinutes: 30,
        });
        expect(mocks.loadProgress).toHaveBeenLastCalledWith({
            requestId: successorId, userId: ownerId, afterSequence: 0, eventLimit: 200, includeCandidateMedia: true,
        });

        mocks.maybeSingle.mockResolvedValueOnce({ data: order, error: null });
        mocks.loadProgress.mockResolvedValueOnce({
            snapshot: { ...snapshot, status: 'failed', candidateMedia: [] }, events: [],
        });
        mocks.loadLatestEarlybirdOrder.mockResolvedValueOnce({ orderId, acceptedAt: '2026-12-04T07:00:00Z', planId: 'basic' });
        expect(await (await get()).json()).toMatchObject({
            kind: 'progress', progress: { paidFailureOrder: { orderId, planId: 'basic', outcome: null } },
        });
        expect(mocks.loadLatestEarlybirdOrder).toHaveBeenLastCalledWith(ownerId, undefined, orderId, successorId);
    });

    it('rejects a missing session, a non-operator, and an unavailable allowlist before any RPC', async () => {
        mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: null });
        expect((await getOverview(new Request('https://example.test/api/admin/overview'))).status).toBe(401);
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs'))).status).toBe(403);
        mocks.decision.mockReturnValueOnce('unavailable');
        expect((await getOrderCustomers(new Request(`https://example.test/api/admin/order-customers?requestId=${requestId}`))).status).toBe(503);
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await getOrderCosts(new Request(`https://example.test/api/admin/order-audit/${requestId}/costs`), { params: Promise.resolve({ requestId }) })).status).toBe(403);
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await getResultFeedback(new Request('https://example.test/api/admin/result-feedback'))).status).toBe(403);
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(mocks.from).not.toHaveBeenCalled();
    });

    it('lists stored feedback privately and pages consistently through matching timestamps', async () => {
        const feedbackAt = '2026-12-02T01:02:03.123456+00:00';
        const rows = Array.from({ length: 26 }, (_, index) => ({
            id: `623e4567-e89b-42d3-a456-${String(40 - index).padStart(12, '0')}`,
            request_id: requestId, body: '첫 문장\n다음 문장', created_at: feedbackAt, user_id: operatorId,
        }));
        mocks.select.mockReturnValueOnce({ order: mocks.order });
        mocks.order.mockReturnValue({ order: mocks.order, limit: mocks.limit });
        mocks.limit.mockResolvedValueOnce({ data: rows, error: null });
        const url = 'https://example.test/api/admin/result-feedback';
        const response = await getResultFeedback(new Request(url));
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        const page = await response.json();
        expect(page.rows).toHaveLength(25);
        expect(page.rows[0]).toEqual({ id: rows[0]!.id, request_id: requestId, body: rows[0]!.body, created_at: feedbackAt });
        expect(mocks.from).toHaveBeenCalledWith('result_feedback');
        expect(mocks.select).toHaveBeenCalledWith('id,request_id,body,created_at');
        expect(mocks.order.mock.calls).toEqual([['created_at', { ascending: false }], ['id', { ascending: false }]]);

        mocks.select.mockReturnValueOnce({ order: mocks.order });
        mocks.limit.mockReturnValueOnce({ or: mocks.or });
        mocks.or.mockResolvedValueOnce({ data: [rows[25]], error: null });
        const next = await getResultFeedback(new Request(`${url}?cursor=${page.nextCursor}`));
        expect((await next.json()).nextCursor).toBeNull();
        expect(mocks.or).toHaveBeenCalledWith(`created_at.lt.${feedbackAt},and(created_at.eq.${feedbackAt},id.lt.${rows[24]!.id})`);
        expect((await getResultFeedback(new Request(`${url}?cursor=bogus`))).status).toBe(400);
    });

    it('filters drawer feedback by the selected user without exposing its internal owner ID', async () => {
        const post = () => getUserResultFeedback(new Request('https://example.test/api/admin/result-feedback', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: operatorId }),
        }));
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await post()).status).toBe(403);
        expect(mocks.from).not.toHaveBeenCalled();

        const row = { id: requestId, request_id: requestId, body: '고객의 피드백', created_at: '2026-12-02T01:00:00Z' };
        mocks.select.mockReturnValueOnce({ order: mocks.order });
        mocks.order.mockReturnValue({ order: mocks.order, limit: mocks.limit });
        mocks.limit.mockReturnValueOnce({ eq: mocks.eq });
        mocks.eq.mockResolvedValueOnce({ data: [{ ...row, user_id: operatorId }], error: null });
        const response = await post();
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        expect(mocks.eq).toHaveBeenCalledWith('user_id', operatorId);
        expect(await response.json()).toEqual({ rows: [row], nextCursor: null });
    });

    it('separates reconciled Apify and metered Vertex amounts without exposing raw rollups', async () => {
        const rollup = {
            total_known_cost_usd: 0.75135, total_conservative_cost_usd: 0.75135,
            directly_attributable_cost_complete: true, usage_unknown: false,
            provider_actual_total_usd: 0.75, apify_actual_charge_usd: 0.5,
            preflight_coverage_unknown: false, preflight_attribution_gap_count: 0, preflight_usage_unknown_count: 0,
            provider_active_count: 0, provider_usage_unknown_count: 0, provider_coverage_gap_count: 0,
            metered_estimated_cost_usd: 0.00135, ai_reserved_count: 0, ai_usage_unknown_count: 0, ai_coverage_gap_count: 0,
            vertex_budget_unmatched_count: 0, vertex_budget_usage_unknown_count: 0, vertex_budget_duplicate_count: 0,
            vertex_budget_mismatch_count: 0, vertex_budget_coverage_gap_count: 0, cost_provenance: ['internal'],
        };
        const costs = () => getOrderCosts(new Request(`https://example.test/api/admin/order-audit/${requestId}/costs`), { params: Promise.resolve({ requestId }) });
        mocks.maybeSingle.mockResolvedValueOnce({ data: rollup, error: null });
        const response = await costs();
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await response.json()).toEqual({
            total: { knownUsd: 0.75135, conservativeUsd: 0.75135, partial: false },
            apify: { knownUsd: 0.75, partial: false }, vertex: { knownUsd: 0.00135, partial: false },
        });
        expect(mocks.from).toHaveBeenCalledWith('analysis_v2_cost_rollup_history');
        expect(mocks.eq).toHaveBeenCalledWith('request_id', requestId);
        expect(mocks.select.mock.calls[0]?.[0]).not.toContain('cost_provenance');

        mocks.maybeSingle.mockResolvedValueOnce({ data: {
            ...rollup, total_known_cost_usd: 0.75, total_conservative_cost_usd: 0.8,
            directly_attributable_cost_complete: false, usage_unknown: true,
            provider_active_count: 1, metered_estimated_cost_usd: 0, ai_usage_unknown_count: 1,
        }, error: null });
        expect(await (await costs()).json()).toEqual({
            total: { knownUsd: 0.75, conservativeUsd: 0.8, partial: true },
            apify: { knownUsd: 0.75, partial: true }, vertex: { knownUsd: null, partial: true },
        });
        mocks.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
        expect(await (await costs()).json()).toBeNull();
    });

    it('returns lead inputs with a next-page cursor and private caching', async () => {
        mocks.rpc.mockResolvedValue({ data: { rows: [leadRow, { ...leadRow, cursorId: '823e4567-e89b-42d3-a456-426614174005' }] }, error: null });
        const response = await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs?pageSize=1&instagramId=%40Excluded.Account'));
        expect(response.status).toBe(200);
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        const body = await response.json();
        expect(body.rows).toHaveLength(1);
        expect(body.rows[0]).toMatchObject({
            inputAt: leadRow.inputAt, mappingStatus: 'authenticated_user', userName: '김민연',
            attributionLabel: 'UTM: 인스타그램', targetInstagramId: 'target.account', excludedInstagramId: 'excluded.account',
            preflightStatus: 'failed', preflightErrorCode: 'TARGET_PRIVATE', preflightScreenAvailable: false,
        });
        expect(body.rows[0]).not.toHaveProperty('cursorId');
        expect(typeof body.nextCursor).toBe('string');
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_lead_inputs', expect.objectContaining({
            p_instagram_id: 'excluded.account', p_page_size: 2,
        }));
    });

    it('passes only a scheme-and-host referrer origin through to the Preflight table', async () => {
        mocks.rpc.mockResolvedValue({ data: { rows: [
            { ...leadRow, attributionLabel: '외부 참조: 기타', attributionOrigin: 'https://band.us/' },
            { ...leadRow, attributionLabel: '외부 참조: 기타', attributionOrigin: 'https://band.us/path?q=1', cursorId: '823e4567-e89b-42d3-a456-426614174005' },
            { ...leadRow, cursorId: '823e4567-e89b-42d3-a456-426614174006' },
        ] }, error: null });
        const response = await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs?pageSize=3'));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.rows.map((row: { attributionOrigin: string | null }) => row.attributionOrigin))
            .toEqual(['https://band.us/', null, null]);
    });

    it('passes an 8-character browser code through only on signed-out rows from the last 7 days', async () => {
        const recent = new Date(Date.now() - 60_000).toISOString();
        const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
        const anonymous = (visitorKey: unknown, n: number, inputAt = recent) => ({
            ...leadRow, inputAt, mappingStatus: 'anonymous_device', userName: null, visitorKey, cursorId: `823e4567-e89b-42d3-a456-42661417401${n}`,
        });
        mocks.rpc.mockResolvedValue({ data: { rows: [
            anonymous('0a1b2c3d', 1), anonymous('0a1b2c3d4e5f', 2), anonymous('ZZZZZZZZ', 3), anonymous(null, 4),
            anonymous('0a1b2c3d', 5, old),
            { ...leadRow, inputAt: recent, visitorKey: '0a1b2c3d' },
        ] }, error: null });
        const response = await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs?pageSize=6'));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.rows.map((row: { visitorKey: string | null }) => row.visitorKey)).toEqual(['0a1b2c3d', null, null, null, null, null]);
    });

    it("names the source of a row saved as '외부 참조: 기타' when its origin now has a host rule", async () => {
        const saved = (attributionOrigin: string, n: number) => ({
            ...leadRow, attributionLabel: '외부 참조: 기타', attributionOrigin, cursorId: `823e4567-e89b-42d3-a456-42661417400${n}`,
        });
        mocks.rpc.mockResolvedValue({ data: { rows: [
            saved('https://l.threads.com/', 1), saved('https://t.co/', 2), saved('https://everytime.kr/', 3),
            saved('https://cherry.yeosachin.com/', 4), saved('https://band.us/', 5),
        ] }, error: null });
        const response = await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs?pageSize=5'));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.rows.map((row: { attributionLabel: string | null }) => row.attributionLabel)).toEqual([
            '외부 참조: 쓰레드', '외부 참조: X', '외부 참조: 에브리타임', '내부 참조: 체리', '외부 참조: 기타',
        ]);
    });

    it('rejects unknown lead query keys and tampered cursors', async () => {
        expect((await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs?context=target'))).status).toBe(400);
        expect((await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs?preflightStatus=done'))).status).toBe(400);
        expect((await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs?cursor=bogus'))).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it('loads the preflight outcome distribution with the table period and user filter', async () => {
        const distribution = {
            checked: [
                { status: 'completed', code: null, count: 7895, inputs: 8921 },
                { status: 'failed', code: 'TARGET_PRIVATE', count: 3358, inputs: 3841 },
            ],
            excluded: [{ reason: 'notStarted', count: 973, inputs: 1506 }],
        };
        mocks.rpc.mockResolvedValue({ data: distribution, error: null });
        const params = new URLSearchParams({ mappingStatus: 'anonymous_device' });
        setKstDateRange(params, '2026-12-01', '2026-12-13');
        const response = await getPreflightDistribution(new Request(`https://example.test/api/admin/lead-inputs/summary?${params}`));
        expect(response.status).toBe(200);
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await response.json()).toEqual(distribution);
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_preflight_outcome_distribution', {
            p_mapping_status: 'anonymous_device', p_from: '2026-11-30T15:00:00.000Z', p_to: '2026-12-13T15:00:00.000Z',
        });

        mocks.rpc.mockResolvedValue({ data: { checked: [{ status: 'completed', code: null, count: -1, inputs: 1 }], excluded: [] }, error: null });
        expect((await getPreflightDistribution(new Request('https://example.test/api/admin/lead-inputs/summary'))).status).toBe(503);
        mocks.rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
        expect((await getPreflightDistribution(new Request('https://example.test/api/admin/lead-inputs/summary'))).status).toBe(503);
    });

    it('rejects distribution requests from non-operators and with table-only or malformed filters', async () => {
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await getPreflightDistribution(new Request('https://example.test/api/admin/lead-inputs/summary'))).status).toBe(403);
        for (const query of ['preflightStatus=failed', 'instagramId=a', 'pageSize=25', 'mappingStatus=nope', 'from=yesterday',
            'from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z', 'mappingStatus=anonymous_device&mappingStatus=authenticated_user']) {
            expect((await getPreflightDistribution(new Request(`https://example.test/api/admin/lead-inputs/summary?${query}`))).status).toBe(400);
        }
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it('links a failed preflight to a recorded fallback even without a plan snapshot', async () => {
        mocks.rpc.mockResolvedValue({ data: { rows: [leadRow] }, error: null });
        mocks.filterScreens.mockResolvedValue({ data: [{ preflight_id: leadRow.preflightId }], error: null });
        const result = await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs'));
        expect((await result.json()).rows[0].preflightScreenAvailable).toBe(true);
        expect(mocks.filterIds).toHaveBeenCalledWith('preflight_id', [leadRow.preflightId]);
        expect(mocks.filterScreens).toHaveBeenCalledWith('screen', ['fallback_plans', 'fallback_retry']);
    });

    it('preserves lead rows and flags the screen lookup as unavailable when it fails', async () => {
        mocks.rpc.mockResolvedValue({ data: { rows: [leadRow] }, error: null });
        mocks.filterScreens.mockResolvedValue({ data: null, error: { message: 'database unavailable' } });
        const result = await getLeadInputs(new Request('https://example.test/api/admin/lead-inputs'));
        expect(result.status).toBe(200);
        expect((await result.json()).rows[0]).toMatchObject({ preflightId: leadRow.preflightId, preflightScreenAvailable: null });
    });

    it('validates order customer ids and normalizes gender', async () => {
        expect((await getOrderCustomers(new Request('https://example.test/api/admin/order-customers?requestId=nope'))).status).toBe(400);
        mocks.rpc.mockResolvedValue({ data: { rows: [{
            requestId, userId: operatorId, userName: '김민연', gender: 'female', birthyear: '1997', deviceLabel: 'iPhone · Safari',
            attributionLabel: '직접 방문', paidAmountKrw: 14900,
        }] }, error: null });
        const response = await getOrderCustomers(new Request(`https://example.test/api/admin/order-customers?requestId=${requestId}&requestId=${requestId}`));
        expect(response.status).toBe(200);
        const { rows } = await response.json();
        expect(rows[0]).toMatchObject({ gender: '여성', paidAmountKrw: 14900 });
        expect(rows[0]).not.toHaveProperty('userId');
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_order_customers', { p_request_ids: [requestId] });
    });

    it('combines order status, a KST day, and the paid-at cursor in one database request', async () => {
        const id = '30000000-0000-4000-8000-000000000001';
        const cursorAt = '2026-12-03T14:59:59.999999Z';
        const params = new URLSearchParams({ status: 'recovery_waiting', cursor: encodeOrderCursor(cursorAt, id), pageSize: '2' });
        setKstDateRange(params, '2026-12-03', '2026-12-03');
        mocks.rpc.mockResolvedValue({ data: { rows: [] }, error: null });
        const response = await getOrders(new Request(`https://example.test/api/admin/orders?${params}`));
        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_orders_filtered', {
            p_status: 'recovery_waiting', p_from: '2026-12-02T15:00:00.000Z', p_to: '2026-12-03T15:00:00.000Z',
            p_cursor_paid_at: cursorAt, p_cursor_id: id, p_page_size: 3, p_order_id: null, p_request_id: null,
        });
        params.set('to', '2026-12-02T15:00:00.000Z');
        expect((await getOrders(new Request(`https://example.test/api/admin/orders?${params}`))).status).toBe(400);
    });

    it('deletes only the selected account’s retained demographics after operator authorization', async () => {
        const remove = (origin = 'https://example.test') => deleteRetainedDemographics(new Request(
            'https://example.test/api/admin/users/retained-demographics',
            { method: 'DELETE', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: operatorId }) },
        ));

        expect((await remove('https://other.test')).status).toBe(403);
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await remove()).status).toBe(403);
        expect(mocks.from).not.toHaveBeenCalled();

        mocks.deleteRow.mockReturnValueOnce({ eq: mocks.eq });
        mocks.eq.mockResolvedValueOnce({ error: null });
        const result = await remove();
        expect(result.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await result.json()).toEqual({ removed: true });
        expect(mocks.from).toHaveBeenCalledExactlyOnceWith('admin_retained_withdrawal_demographics');
        expect(mocks.eq).toHaveBeenCalledExactlyOnceWith('account_id', operatorId);
    });

    it('provides User ID only for operator detail lookups', async () => {
        const id = '30000000-0000-4000-8000-000000000001';
        const endpoint = 'https://example.test/api/admin/orders';
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await getOrders(new Request(`${endpoint}?orderId=${id}`))).status).toBe(403);
        expect(mocks.rpc).not.toHaveBeenCalled();
        mocks.rpc.mockResolvedValue({ data: { rows: [{ ...orderRow(id), userId: operatorId }] }, error: null });
        const detail = await getOrders(new Request(`${endpoint}?orderId=${id}`));
        expect(detail.headers.get('Cache-Control')).toBe('private, no-store');
        expect(adminOrdersSchema.parse(await detail.json()).rows[0]?.userId).toBe(operatorId);
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_order_detail_with_retained_link', expect.objectContaining({ p_order_id: id }));
        const linkedDetail = await getOrders(new Request(`${endpoint}?requestId=${requestId}`));
        expect(adminOrdersSchema.parse(await linkedDetail.json()).rows[0]?.userId).toBe(operatorId);
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_order_detail_with_retained_link', expect.objectContaining({ p_request_id: requestId }));
        expect((await getOrders(new Request(`${endpoint}?requestId=${requestId}&status=paid`))).status).toBe(400);
        expect((await (await getOrders(new Request(endpoint))).json()).rows[0]).not.toHaveProperty('userId');
    });

    it('serves the overview with unknown visitors when Amplitude is not configured', async () => {
        const bucket = (start: string) => ({
            start, payers: 1, basicPayers: 0, standardPayers: 1, knownCostUsd: 1, conservativeCostUsd: 1.2,
            preflightCostUsd: 0.2, analysisCostUsd: 0.6, aiCostUsd: 0.2, unsettledCalls: 1,
        });
        const overview = {
            signups: { total: 10, today: 1, last7Days: 4 },
            payersSinceConversion: 2,
            daily: Array.from({ length: 14 }, (_, i) => bucket(`2026-11-${String(6 + i).padStart(2, '0')}`)),
            weekly: Array.from({ length: 8 }, (_, i) => bucket(new Date(Date.UTC(2026, 8, 28 + 7 * i)).toISOString().slice(0, 10))),
        };
        const analyzerOverview = {
            ...overview,
            daily: overview.daily.map(row => ({ ...row, signups: 4, payers: 2, standardPayers: 2, standardOnlyPayers: 1, plusPayers: 1, apifyConservativeCostUsd: 0.6, apifyKnownCostUsd: 0.4 })),
            weekly: overview.weekly.map(row => ({ ...row, signups: 21, payers: 3, standardPayers: 3, standardOnlyPayers: 1, plusPayers: 2, apifyConservativeCostUsd: 0.7 })),
        };
        Object.entries({
            VERCEL_ENV: 'production',
            NODE_ENV: 'production',
            PAID_RESULT_EMAIL_ENABLED: 'true',
            PAID_RESULT_EMAIL_KEY: 'A'.repeat(43),
            NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT: 'true',
            EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED: 'true',
            EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE: '2026-11-19T00:00:00+09:00',
        }).forEach(([key, value]) => vi.stubEnv(key, value));
        mocks.rpc.mockImplementation(async (name: string) => {
            if (name === 'load_admin_preflight_trend') return {
                data: { daily: { '2026-11-19': 5 }, weekly: { '2026-11-16': 24 } }, error: null,
            };
            if (name === 'load_admin_analyzer_revenue_trend') return {
                data: { since: '2026-11-19', totalKrw: 14900, daily: { '2026-11-19': 14900 }, weekly: { '2026-11-16': 14900 } }, error: null,
            };
            if (name === 'load_admin_analysis_wait') return {
                data: { orderCount: 3, longestWaitSeconds: 3600, averageWaitSeconds: 2400 }, error: null,
            };
            if (name === 'load_admin_paid_analysis_queue_v1') return {
                data: { waiting: true, queuePosition: 2, peopleAhead: 4 }, error: null,
            };
            return { data: name === 'load_admin_cherry_overview' ? overview : analyzerOverview, error: null };
        });
        const response = await getOverview(new Request('https://example.test/api/admin/overview'));
        expect(response.status).toBe(200);
        const body = overviewSchema.parse(await response.json());
        expect(body.visitorSource).toBe('unavailable');
        expect(body.conversion).toEqual({ payers: 2, visitors: null, planViewers: null, base: 'visitors', ratePercent: null });
        expect(body.analysisWait).toEqual({ orderCount: 3, longestWaitSeconds: 3600, averageWaitSeconds: 2400 });
        expect(body.customerQueue).toEqual({ waiting: true, queuePosition: 2, peopleAhead: 4 });
        expect(body.today).toMatchObject({ start: '2026-11-19', signups: 4, preflightRequests: 5, plusPayers: 1, standardOnlyPayers: 1, standardPayers: 2 });
        expect(body.daily[0]?.preflightRequests).toBe(0);
        expect(body.revenue).toEqual({ since: '2026-11-19', totalKrw: 14900 });
        expect(body.today.revenueKrw).toBe(14900);
        expect(body.daily[0]?.revenueKrw).toBeNull();
        expect(body.weekly.at(-1)?.revenueKrw).toBe(14900);
        expect(body.today.apifyConservativeCostUsd).toBe(0.6);
        expect(body.today.apifyKnownCostUsd).toBe(0.4);
        expect(body.weekly.at(-1)?.apifyConservativeCostUsd).toBe(0.7);
        expect(body.weekly.at(-1)).toMatchObject({ signups: 21, preflightRequests: 24, plusPayers: 2, standardOnlyPayers: 1, standardPayers: 3 });
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_preflight_trend', { p_now: body.generatedAt });
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_analysis_wait', { p_now: body.generatedAt });
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_analyzer_revenue_trend', { p_now: body.generatedAt });

        mocks.rpc.mockClear();
        const cherry = await getOverview(new Request('https://example.test/api/admin/overview?product=cherry'));
        const cherryOverview = overviewSchema.parse(await cherry.json());
        const cherryToday = cherryOverview.today;
        expect(cherryOverview.analysisWait).toBeNull();
        expect(cherryOverview.customerQueue).toBeNull();
        expect(cherryToday.preflightRequests).toBeNull();
        expect(cherryOverview.revenue).toBeNull();
        expect(cherryToday.revenueKrw).toBeNull();
        expect(cherryToday.apifyConservativeCostUsd).toBeUndefined();
        expect(cherryToday.plusPayers).toBeUndefined();
        expect(mocks.rpc).not.toHaveBeenCalledWith('load_admin_preflight_trend', expect.anything());
        expect(mocks.rpc).not.toHaveBeenCalledWith('load_admin_analysis_wait', expect.anything());
        expect(mocks.rpc).not.toHaveBeenCalledWith('load_admin_paid_analysis_queue_v1', expect.anything());
        expect(mocks.rpc).not.toHaveBeenCalledWith('load_admin_analyzer_revenue_trend', expect.anything());

        mocks.rpc.mockImplementation(async (name: string) => ['load_admin_preflight_trend', 'load_admin_analysis_wait', 'load_admin_paid_analysis_queue_v1', 'load_admin_analyzer_revenue_trend'].includes(name)
            ? { data: null, error: { code: 'PGRST202' } }
            : { data: overview, error: null });
        const missingTrend = await getOverview(new Request('https://example.test/api/admin/overview'));
        expect(missingTrend.status).toBe(200);
        const missingMetrics = overviewSchema.parse(await missingTrend.json());
        expect(missingMetrics.today.preflightRequests).toBeNull();
        expect(missingMetrics.revenue).toBeNull();
        expect(missingMetrics.analysisWait).toBeNull();
        expect(missingMetrics.customerQueue).toBeNull();

        mocks.rpc.mockClear();
        vi.stubEnv('NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT', 'false');
        const manualCheckout = await getOverview(new Request('https://example.test/api/admin/overview'));
        expect(overviewSchema.parse(await manualCheckout.json()).customerQueue).toEqual({ waiting: false });
        expect(mocks.rpc).not.toHaveBeenCalledWith('load_admin_paid_analysis_queue_v1', expect.anything());
    });

    it('fails closed when the overview RPC errors', async () => {
        mocks.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
        expect((await getOverview(new Request('https://example.test/api/admin/overview'))).status).toBe(503);
    });

    it('lists paid orders with a cursor and normalized gender', async () => {
        mocks.rpc.mockResolvedValue({ data: { rows: [orderRow('30000000-0000-4000-8000-000000000001'), orderRow('30000000-0000-4000-8000-000000000002')] }, error: null });
        const response = await getOrders(new Request('https://example.test/api/admin/orders?pageSize=1'));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.rows).toHaveLength(1);
        expect(body.rows[0]).toMatchObject({ gender: '남성', costSnapshot: { knownUsd: 0.8 } });
        expect(body.rows[0]).not.toHaveProperty('cursorId');
        expect(typeof body.nextCursor).toBe('string');
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_orders', { p_cursor_paid_at: null, p_cursor_id: null, p_page_size: 2 });
        expect((await getOrders(new Request('https://example.test/api/admin/orders?cursor=bogus'))).status).toBe(400);
        expect((await getOrders(new Request('https://example.test/api/admin/orders?status=bogus'))).status).toBe(400);
    });

    it('passes the completion sort and its own cursor without losing subsecond precision', async () => {
        const id = '30000000-0000-4000-8000-000000000001';
        const completedAt = '2026-12-04T12:00:00.123456Z';
        const first = { ...orderRow(id), completedAt };
        const params = new URLSearchParams({ sort: 'completedAt', pageSize: '1', status: 'completed' });
        mocks.rpc.mockResolvedValueOnce({
            data: { rows: [first, { ...orderRow('30000000-0000-4000-8000-000000000002'), completedAt: null }] },
            error: null,
        });
        const response = await getOrders(new Request(`https://example.test/api/admin/orders?${params}`));
        expect(response.status).toBe(200);
        const result = adminOrdersSchema.parse(await response.json());
        expect(result.rows[0].completedAt).toBe(completedAt);
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_orders_sorted', expect.objectContaining({
            p_sort: 'completedAt', p_status: 'completed', p_cursor_completed_at: null, p_page_size: 2,
        }));
        expect(result.nextCursor).toBeTruthy();

        params.set('cursor', result.nextCursor!);
        mocks.rpc.mockResolvedValue({ data: { rows: [] }, error: null });
        expect((await getOrders(new Request(`https://example.test/api/admin/orders?${params}`))).status).toBe(200);
        expect(mocks.rpc).toHaveBeenLastCalledWith('load_admin_orders_sorted', expect.objectContaining({
            p_cursor_completed_at: completedAt, p_cursor_paid_at: first.cursorPaidAt, p_cursor_id: id,
        }));
        mocks.rpc.mockResolvedValueOnce({ data: { rows: [], sortVersion: 2 }, error: null });
        expect((await getOrders(new Request(`https://example.test/api/admin/orders?${params}`))).status).toBe(409);
        params.set('sort', 'paidAt');
        expect((await getOrders(new Request(`https://example.test/api/admin/orders?${params}`))).status).toBe(400);
    });

    it('labels a queued recovery even with unknown cost and leaves ordinary queue labels alone', async () => {
        const recovery = {
            ...orderRow('30000000-0000-4000-8000-000000000001'),
            orderStatus: 'paid',
            recoveryWaiting: true,
            costSnapshot: null,
        };
        const queued = {
            ...orderRow('30000000-0000-4000-8000-000000000002'),
            orderStatus: 'paid',
            recoveryWaiting: false,
        };
        mocks.rpc.mockResolvedValue({ data: { rows: [recovery, queued] }, error: null });

        const response = await getOrders(new Request('https://example.test/api/admin/orders'));
        expect(response.status).toBe(200);
        const [recovering, waiting] = adminOrdersSchema.parse(await response.json()).rows;
        expect(recovering.orderStatus).toBe('paid');
        expect(adminOrderStatus(recovering)).toMatchObject({ tone: 'warn', label: '복구 대기' });
        expect(adminOrderStatus(waiting).label).toBe('분석 대기');
    });

    it('adds the stored failure cause to an unfinished order detail only', async () => {
        const id = '30000000-0000-4000-8000-000000000001';
        const endpoint = 'https://example.test/api/admin/orders';
        const unfinished = { ...orderRow(id), requestId, orderStatus: 'analysis_in_progress' };
        let detailRow: Record<string, unknown> = unfinished;
        mocks.rpc.mockImplementation(async (name: string) => {
            if (name === 'load_admin_order_detail_with_retained_link') return { data: { rows: [detailRow] }, error: null };
            if (name === 'load_paid_analysis_failure_causes_v1') {
                return {
                    data: [{
                        order_id: id, alert_id: null,
                        fulfillment_error_code: 'ANALYSIS_FAILED',
                        failure_error_code: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
                        failed_job_key: 'track:profile-ai:batch:2',
                        failed_at: '2026-12-07T15:00:00+00:00',
                    }],
                    error: null,
                };
            }
            return { data: [], error: null };
        });

        const detail = adminOrdersSchema.parse(await (await getOrders(new Request(`${endpoint}?orderId=${id}`))).json());
        expect(mocks.rpc).toHaveBeenCalledWith('load_paid_analysis_failure_causes_v1', {
            p_order_ids: [id], p_alert_ids: null,
        });
        expect(detail.rows[0]?.failureCause).toEqual({
            fulfillmentErrorCode: 'ANALYSIS_FAILED',
            failureErrorCode: 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            failedJobKey: 'track:profile-ai:batch:2',
            failedAt: '2026-12-07T15:00:00.000Z',
        });

        mocks.rpc.mockClear();
        detailRow = { ...unfinished, orderStatus: 'completed' };
        const completed = adminOrdersSchema.parse(await (await getOrders(new Request(`${endpoint}?orderId=${id}`))).json());
        expect(completed.rows[0]?.failureCause).toBeUndefined();
        expect(mocks.rpc).not.toHaveBeenCalledWith('load_paid_analysis_failure_causes_v1', expect.anything());

        mocks.rpc.mockClear();
        detailRow = unfinished;
        mocks.rpc.mockImplementation(async (name: string) => {
            if (name === 'load_admin_order_detail_with_retained_link') return { data: { rows: [detailRow] }, error: null };
            if (name === 'load_paid_analysis_failure_causes_v1') return { data: null, error: { message: 'missing' } };
            return { data: [], error: null };
        });
        const failOpen = await getOrders(new Request(`${endpoint}?orderId=${id}`));
        expect(failOpen.status).toBe(200);
        expect(adminOrdersSchema.parse(await failOpen.json()).rows[0]?.failureCause).toBeUndefined();

        mocks.rpc.mockClear();
        mocks.rpc.mockImplementation(async (name: string) => name === 'load_admin_orders'
            ? { data: { rows: [unfinished] }, error: null }
            : { data: [], error: null });
        const list = adminOrdersSchema.parse(await (await getOrders(new Request(endpoint))).json());
        expect(list.rows[0]?.failureCause).toBeUndefined();
        expect(mocks.rpc).not.toHaveBeenCalledWith('load_paid_analysis_failure_causes_v1', expect.anything());
    });

    it('shows precise analysis follow-up for the eligible order without changing its order status', async () => {
        const reviewOrder = {
            ...orderRow('30000000-0000-4000-8000-000000000001'),
            requestId,
            orderStatus: 'analysis_in_progress',
        };
        const ongoingOrder = {
            ...reviewOrder,
            orderId: '30000000-0000-4000-8000-000000000002',
            cursorId: '30000000-0000-4000-8000-000000000002',
        };
        mocks.rpc.mockImplementation(async (name: string) => name === 'load_admin_orders'
            ? { data: { rows: [reviewOrder, ongoingOrder] }, error: null }
            : { data: [{ order_id: reviewOrder.orderId, outcome: 'refund_required' }], error: null });

        const response = await getOrders(new Request('https://example.test/api/admin/orders'));
        expect(response.status).toBe(200);
        const [review, ongoing] = adminOrdersSchema.parse(await response.json()).rows;
        expect(review.orderStatus).toBe('analysis_in_progress');
        expect(adminOrderStatus(review)).toMatchObject({
            tone: 'warn',
            label: '정밀 분석 필요',
            reason: expect.stringContaining('1영업일 이내에'),
        });
        expect(ongoing.precisionReviewRequired).toBeUndefined();
    });

    it('labels a held order 분석 보류 and leaves it out of the precision review check', async () => {
        const held = {
            ...orderRow('30000000-0000-4000-8000-000000000001'),
            requestId,
            orderStatus: 'analysis_in_progress',
            hold: { reason: 'buyer_withdrawn', heldAt: '2026-12-06T12:30:00.123456+00:00' },
        };
        mocks.rpc.mockImplementation(async (name: string) => name === 'load_admin_orders'
            ? { data: { rows: [held] }, error: null }
            : { data: [{ order_id: held.orderId, outcome: 'refund_required' }], error: null });

        const response = await getOrders(new Request('https://example.test/api/admin/orders'));
        const [row] = adminOrdersSchema.parse(await response.json()).rows;
        expect(mocks.rpc).not.toHaveBeenCalledWith('load_earlybird_final_analysis_failures', expect.anything());
        expect(row.precisionReviewRequired).toBeUndefined();
        expect(row.orderStatus).toBe('analysis_in_progress');
        expect(adminOrderStatus(row)).toMatchObject({
            tone: 'none', label: '분석 보류', reason: expect.stringContaining('구매자 탈퇴 · 환불 없음'),
        });
        expect(adminOrderStatus({ ...row, orderStatus: 'completed' }).label).not.toBe('분석 보류');
    });

    it('holds and releases a paid order only through a same-origin operator request', async () => {
        const orderId = '30000000-0000-4000-8000-000000000001';
        const context = { params: Promise.resolve({ orderId }) };
        const post = (body: unknown, origin = 'https://example.test') => setOrderHold(new Request(
            `https://example.test/api/admin/orders/${orderId}/hold`,
            { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
        ), context);
        const hold = { reason: 'buyer_withdrawn', heldAt: '2026-12-06T12:30:00.123456+00:00' };

        expect((await post({ action: 'hold', reason: 'buyer_withdrawn' }, 'https://other.test')).status).toBe(403);
        expect(mocks.getUser).not.toHaveBeenCalled();
        expect((await post({ action: 'hold', reason: 'refund' })).status).toBe(400);
        expect((await post({ action: 'release', reason: 'other' })).status).toBe(400);
        expect((await setOrderHold(new Request(`https://example.test/api/admin/orders/not-a-uuid/hold`, {
            method: 'POST', headers: { Origin: 'https://example.test', 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'release' }),
        }), { params: Promise.resolve({ orderId: 'not-a-uuid' }) })).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();

        mocks.rpc.mockResolvedValueOnce({ data: { hold }, error: null });
        const held = await post({ action: 'hold', reason: 'buyer_withdrawn' });
        expect(held.headers.get('Cache-Control')).toContain('no-store');
        expect(await held.json()).toEqual({ hold });
        expect(mocks.rpc).toHaveBeenLastCalledWith('set_admin_order_hold_v1', {
            p_order_id: orderId, p_operator_id: operatorId, p_action: 'hold', p_reason: 'buyer_withdrawn',
        });

        mocks.rpc.mockResolvedValueOnce({ data: { hold: null }, error: null });
        expect(await (await post({ action: 'release' })).json()).toEqual({ hold: null });
        expect(mocks.rpc).toHaveBeenLastCalledWith('set_admin_order_hold_v1', {
            p_order_id: orderId, p_operator_id: operatorId, p_action: 'release', p_reason: null,
        });

        for (const [code, status] of [['55000', 409], ['22023', 400], ['42501', 503]] as const) {
            mocks.rpc.mockResolvedValueOnce({ data: null, error: { code, message: 'ADMIN_ORDER_HOLD_NOT_HOLDABLE' } });
            const refused = await post({ action: 'hold', reason: 'other' });
            expect(refused.status).toBe(status);
            expect(JSON.stringify(await refused.json())).not.toContain('ADMIN_ORDER_HOLD');
        }
        mocks.decision.mockReturnValue('forbidden');
        expect((await post({ action: 'release' })).status).toBe(403);
    });

    it('checks precision review for the specific request when opening an audit link', async () => {
        const id = '30000000-0000-4000-8000-000000000001';
        mocks.rpc.mockImplementation(async (name: string) => name === 'load_admin_order_detail_with_retained_link'
            ? { data: { rows: [{ ...orderRow(id), requestId, orderStatus: 'analysis_in_progress' }] }, error: null }
            : { data: [], error: null });
        const response = await getOrders(new Request(`https://example.test/api/admin/orders?requestId=${requestId}`));
        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith('load_earlybird_final_analysis_failures', {
            p_order_ids: [id], p_user_id: null, p_request_id: requestId,
        });
        expect(adminOrdersSchema.parse(await response.json()).rows[0]?.precisionReviewRequired).toBeUndefined();
    });

    it.each([true, false])('keeps publication and audit findings separate (published=%s)', async resultPublished => {
        const order = {
            ...orderRow('30000000-0000-4000-8000-000000000001'),
            resultPublished,
            bundle: {
                version: 3,
                completenessStatus: 'inconsistent',
                gapCodes: ['CANDIDATE_KEY_SET_GAP'],
                relationshipCountGapWithinTolerance: false,
                costStatus: 'unknown',
                knownUsd: null,
                conservativeUsd: null,
                assembledAt: '2026-08-30T10:00:00+00:00',
                retentionState: 'retained',
            },
        };
        mocks.rpc.mockResolvedValue({ data: { rows: [order] }, error: null });
        const response = await getOrders(new Request('https://example.test/api/admin/orders'));
        const [row] = adminOrdersSchema.parse(await response.json()).rows;

        expect(row.bundle?.gapCodes).toEqual(['CANDIDATE_KEY_SET_GAP']);
        expect(adminOrderStatus(row)).toMatchObject(resultPublished ? {
            label: '완료',
            tone: 'warn',
            badgeTone: 'ok',
            reason: '주의 · 증거 불일치 · 원가 미확정',
        } : { label: '차단', tone: 'block' });
    });

    it('returns every user column without the internal cursor field', async () => {
        mocks.rpc.mockResolvedValue({ data: { rows: [{
            id: '10000000-0000-4000-8000-000000000001', email: 'a@x.kr', name: '김민연', phone_number: '010-1111-2222',
            is_paid_user: true, paid_order_count: 2, cursor_created_at: '2026-11-19T01:00:00+00:00',
        }] }, error: null });
        const response = await getUsers(new Request('https://example.test/api/admin/users?search=%20%EA%B9%80%20'));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.rows[0]).toEqual({ id: '10000000-0000-4000-8000-000000000001', email: 'a@x.kr', name: '김민연', phone_number: '010-1111-2222', is_paid_user: true, paid_order_count: 2 });
        expect(body.nextCursor).toBeNull();
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_users_with_withdrawal', expect.objectContaining({ p_search: '김', p_page_size: 26 }));
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await getUsers(new Request('https://example.test/api/admin/users'))).status).toBe(403);
    });

    it('resolves the customer from a paid order before looking up the exact account', async () => {
        const id = '30000000-0000-4000-8000-000000000001';
        const endpoint = 'https://example.test/api/admin/users';
        expect((await getUsers(new Request(`${endpoint}?orderId=${id}&search=someone`))).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();

        mocks.rpc.mockResolvedValueOnce({ data: { rows: [{ ...orderRow(id), userId: operatorId }] }, error: null });
        mocks.rpc.mockResolvedValueOnce({ data: { rows: [{ id: operatorId, name: '고객', cursor_created_at: '2026-11-19T01:00:00Z' }] }, error: null });
        const response = await getUsers(new Request(`${endpoint}?orderId=${id}`));
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await response.json()).toEqual({ rows: [{ id: operatorId, name: '고객' }], nextCursor: null });
        expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'load_admin_order_detail_with_retained_link', expect.objectContaining({ p_order_id: id }));
        expect(mocks.rpc).toHaveBeenNthCalledWith(2, 'load_admin_users_with_withdrawal', expect.objectContaining({ p_user_id: operatorId, p_search: null }));
    });

    it('returns completed and pending withdrawal states alongside retained totals', async () => {
        const waitingId = '10000000-0000-4000-8000-000000000002';
        const retiredId = '10000000-0000-4000-8000-000000000003';
        const withdrawnAt = '2026-12-04T01:35:00Z';
        const cursorTime = '2026-11-21T00:00:00Z';
        const rows = [
            { id: operatorId, lifecycle: 'retired', paid_order_count: 2, refunded_order_count: 1,
                withdrawal_state: 'completed', withdrawn_at: withdrawnAt },
            { id: waitingId, lifecycle: 'retired', paid_order_count: 0, withdrawal_state: 'in_progress', withdrawn_at: null },
            { id: retiredId, lifecycle: 'retired', paid_order_count: 0 },
        ];
        mocks.rpc.mockResolvedValue({ data: { rows: rows.map(row => ({ ...row, cursor_created_at: cursorTime })) }, error: null });

        const result = await getUsers(new Request('https://example.test/api/admin/users'));
        expect(result.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await result.json()).toEqual({ rows, nextCursor: null });
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_users_with_withdrawal', expect.objectContaining({ p_user_id: null }));
        expect(mocks.from).not.toHaveBeenCalled();
    });

    it('passes the withdrawal filter to both paged and exact user queries', async () => {
        const endpoint = 'https://example.test/api/admin/users';
        mocks.rpc.mockResolvedValue({ data: { rows: [] }, error: null });
        expect((await getUsers(new Request(`${endpoint}?withdrawnOnly=true&search=somebody`))).status).toBe(200);
        expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'load_admin_users_with_withdrawal', expect.objectContaining({
            p_search: 'somebody', p_withdrawn_only: true,
        }));

        const result = await lookupUser(new Request(endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: operatorId, withdrawnOnly: true }),
        }));
        expect(await result.json()).toEqual({ rows: [], nextCursor: null });
        expect(mocks.rpc).toHaveBeenNthCalledWith(2, 'load_admin_users_with_withdrawal', expect.objectContaining({
            p_user_id: operatorId, p_withdrawn_only: true,
        }));
    });

    it('requires an operator and matches an exact user ID for the direct lookup', async () => {
        const request = (userId: string) => new Request('https://example.test/api/admin/users', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId }),
        });
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await lookupUser(request(operatorId))).status).toBe(403);
        expect((await lookupUser(request('invalid-id'))).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();

        const row = { id: operatorId, lifecycle: 'retired', withdrawal_state: 'completed', paid_order_count: 1 };
        mocks.rpc.mockResolvedValueOnce({ data: { rows: [{ ...row, cursor_created_at: '2026-11-21T00:00:00Z' }] }, error: null });
        const found = await lookupUser(request(` ${operatorId.toUpperCase()} `));
        expect(found.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await found.json()).toEqual({ rows: [row], nextCursor: null });
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_users_with_withdrawal', expect.objectContaining({
            p_user_id: operatorId, p_search: null,
        }));
    });

    it('loads a customer’s paid and reversed orders under the operator gate with a stable cursor', async () => {
        const endpoint = 'https://example.test/api/admin/user-order-history';
        const post = (body: object) => getUserOrderHistory(new Request(endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }));
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await post({ userId: operatorId })).status).toBe(403);
        expect((await post({ userId: operatorId, cursor: 'invalid' })).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();

        const orders = Array.from({ length: 11 }, (_, index) => ({
            orderId: `30000000-0000-4000-8000-${String(11 - index).padStart(12, '0')}`,
            orderStatus: ['refunded', 'cancelled'][index] ?? 'completed',
            targetInstagramId: 'example.target', planId: 'basic',
            paidAt: '2026-12-03T08:00:00Z', paidAmountKrw: 14900, partiallyRefunded: false,
        }));
        mocks.rpc.mockResolvedValueOnce({ data: { rows: orders }, error: null });
        mocks.rpc.mockResolvedValueOnce({ data: { rows: orders.slice(10) }, error: null });
        const response = await post({ userId: operatorId });
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        const first = await response.json();
        expect(first.rows).toEqual(orders.slice(0, 10));
        expect(first.nextCursor).toEqual(encodeOrderCursor(orders[9]!.paidAt, orders[9]!.orderId));
        expect(await (await post({ userId: operatorId, cursor: first.nextCursor })).json())
            .toEqual({ rows: orders.slice(10), nextCursor: null });
        expect(mocks.rpc).toHaveBeenLastCalledWith('load_admin_user_order_history', {
            p_user_id: operatorId, p_cursor_paid_at: orders[9]!.paidAt, p_cursor_id: orders[9]!.orderId, p_page_size: 11,
        });
    });

    it.each(['not_requested', 'restricted', 'failed'])('forwards the %s preflight filter to the lead RPC', async status => {
        mocks.rpc.mockResolvedValue({ data: { rows: [] }, error: null });
        const params = new URLSearchParams({ preflightStatus: status });
        setKstDateRange(params, '2026-12-02', '2026-12-02');
        const response = await getLeadInputs(new Request(`https://example.test/api/admin/lead-inputs?${params}`));
        expect(response.status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_lead_inputs', expect.objectContaining({
            p_preflight_status: status, p_from: '2026-12-01T15:00:00.000Z', p_to: '2026-12-02T15:00:00.000Z',
        }));
    });

    it('serves user demographics and daily signups', async () => {
        mocks.rpc.mockResolvedValue({ data: {
            total: 3, paidUsers: 1, refundedOrCancelledUsers: 1,
            byGenderAge: [{ gender: 'female', ageBand: '25_29', users: 1, paidUsers: 1 }],
            bySource: [{ source: 'UTM: 인스타그램', users: 1, paidUsers: 1 }],
            daily: [{ day: '2026-11-19', signups: 1 }],
        }, error: null });
        const response = await getUserStats();
        expect(response.status).toBe(200);
        const stats = await response.json();
        expect(stats.refundedOrCancelledUsers).toBe(1);
        expect(stats.byGenderAge[0]).toEqual({ gender: 'female', ageBand: '25_29', users: 1, paidUsers: 1 });
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_user_stats', expect.objectContaining({ p_days: 30 }));
        mocks.rpc.mockResolvedValue({ data: { total: 'x' }, error: null });
        expect((await getUserStats()).status).toBe(503);
    });
});
