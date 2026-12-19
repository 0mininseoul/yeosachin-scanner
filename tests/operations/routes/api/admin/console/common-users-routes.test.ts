import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    createClient: vi.fn(),
    getUser: vi.fn(),
    decision: vi.fn(),
    rpc: vi.fn(),
    from: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: mocks.rpc, from: mocks.from } }));
vi.mock('@/lib/services/analysis/score-audit', async () => {
    const actual = await vi.importActual<typeof import('@/lib/services/analysis/score-audit')>('@/lib/services/analysis/score-audit');
    return { ...actual, getAnalysisAuditOperatorDecision: mocks.decision };
});

import { GET as getStats } from '@/app/api/admin/common-users/stats/route';
import { GET as getUsers, POST as lookupUser } from '@/app/api/admin/common-users/route';
import { DELETE as deleteMemo, GET as getMemos, POST as addMemo } from '@/app/api/admin/common-users/memos/route';
import { commonUserStatsSchema, commonUsersPageSchema } from '@/lib/contracts/admin-common-users';

const operatorId = '423e4567-e89b-42d3-a456-426614174001';
const personId = '10000000-0000-4000-8000-000000000001';
const endpoint = 'https://example.test/api/admin/common-users';

/** A chainable PostgREST stand-in: every call returns itself and awaiting it gives `result`. */
function query(result: { data: unknown; error: unknown }) {
    const calls: [string, unknown[]][] = [];
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'insert', 'delete', 'eq', 'in', 'order', 'limit', 'not']) {
        chain[method] = (...args: unknown[]) => { calls.push([method, args]); return chain; };
    }
    chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
    return { chain, calls };
}

const day = (date: string, value = 0) => ({
    day: date,
    signups: { all: value, yeosachin: value, cherry: 0 },
    payers: { all: 0, yeosachin: 0, cherry: 0 },
    revenue: { yeosachin: 0, cherry: value * 9900 },
});

const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id, name: '김서연', nickname: '쿠키', provider: 'kakao', email: 'user01@example.com', phone_number: '+82 10-0000-0001',
    phone_number_normalized: '+821000000001', gender: 'female', birthyear: '2002', retained_demographics: false,
    profile_image: null, created_at: '2026-12-01T00:00:00Z', lifecycle: 'active', account_class: 'production',
    traffic_class: 'external', withdrawal_state: null, withdrawn_at: null, withdrawn_contacts: null, memo_count: 0,
    yeosachin: null,
    cherry: {
        joined_at: '2026-12-10T00:00:00Z', last_seen_at: '2026-12-18T00:00:00Z', signed_up_via_cherry: true, variant: 'bf', source: null,
        page_variant: 'bf', lookup_count: 3, reserved: true, subscription_count: 1,
        subscription: {
            id: '20000000-0000-4000-8000-000000000001', status: 'active', status_reason: null, target_username: 'someone',
            price_krw: 9900, payment_provider: 'toss', cancel_at_period_end: true, current_period_end: '2027-01-10T00:00:00Z',
            ended_at: null, first_paid_at: '2026-12-10T00:00:00Z', payment_count: 1, refunded_krw: 0, refund_open_krw: 0,
        },
    },
    cursor_at: '2026-12-10T00:00:00Z',
    ...extra,
});

describe('console common users routes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.createClient.mockResolvedValue({ auth: { getUser: mocks.getUser } });
        mocks.getUser.mockResolvedValue({ data: { user: { id: operatorId } }, error: null });
        mocks.decision.mockReturnValue('authorized');
    });

    it('groups both services into the Cherry console age bands by gender, counting age as this KST year minus birth year', async () => {
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await getStats()).status).toBe(403);
        expect(mocks.rpc).not.toHaveBeenCalled();

        const totals = {
            all: { signups: 30, payers: 6 },
            yeosachin: { signups: 20, payers: 5, reversedPayers: 1 },
            cherry: { signups: 12, payers: 2, activePayers: 1, cancelScheduledPayers: 1, refundedPayers: 0 },
            overlap: { signups: 2, payers: 1 },
        };
        mocks.rpc.mockResolvedValueOnce({ data: {
            totals,
            daily: [day('2026-12-18', 2), day('2026-12-19', 1)],
            distribution: [
                { service: 'yeosachin', gender: 'female', birthyear: '2004', signups: 4, payers: 2 },
                { service: 'yeosachin', gender: 'male', birthyear: '2003', signups: 1, payers: 0 },
                { service: 'yeosachin', gender: 'female', birthyear: '2006', signups: 2, payers: 1 },
                { service: 'cherry', gender: 'unknown', birthyear: null, signups: 3, payers: 0 },
                { service: 'cherry', gender: 'female', birthyear: '1980', signups: 1, payers: 1 },
            ],
        }, error: null });
        const response = await getStats();
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
        const body = commonUserStatsSchema.parse(await response.json());
        expect(mocks.rpc).toHaveBeenCalledWith('load_admin_common_user_stats', expect.objectContaining({ p_days: 30 }));
        expect(body.totals).toEqual(totals);
        // 2026 − 2004 = 22 and 2026 − 2003 = 23 → 20대 초반; 2026 − 2006 = 20 → 20대 초반 too; 1980 → 46 → 40대 이상.
        expect(body.services.yeosachin.signups.twenties_early).toEqual({ female: 6, male: 1, unknown: 0 });
        expect(body.services.yeosachin.payers.twenties_early).toEqual({ female: 3, male: 0, unknown: 0 });
        expect(body.services.cherry.signups.unknown).toEqual({ female: 0, male: 0, unknown: 3 });
        expect(body.services.cherry.payers.forties_plus).toEqual({ female: 1, male: 0, unknown: 0 });
        expect(body.services.cherry.signups.thirties).toEqual({ female: 0, male: 0, unknown: 0 });
        expect(body.daily.map(entry => entry.revenue.cherry)).toEqual([19800, 9900]);
    });

    it('pages one scope at a time with its own keyset cursor and hides the cursor field', async () => {
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await getUsers(new Request(endpoint))).status).toBe(403);
        expect((await getUsers(new Request(`${endpoint}?scope=everyone`))).status).toBe(400);
        expect((await getUsers(new Request(`${endpoint}?scope=all&scope=cherry`))).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();

        const second = '10000000-0000-4000-8000-000000000002';
        mocks.rpc.mockResolvedValueOnce({ data: { rows: [row(personId), row(second, { cursor_at: '2026-12-09T00:00:00Z' })] }, error: null });
        const first = commonUsersPageSchema.parse(await (await getUsers(new Request(`${endpoint}?scope=cherry&search=%20010-0000%20&pageSize=1`))).json());
        expect(mocks.rpc).toHaveBeenLastCalledWith('load_admin_common_users', {
            p_scope: 'cherry', p_user_id: null, p_search: '010-0000', p_withdrawn_only: false,
            p_cursor_at: null, p_cursor_id: null, p_page_size: 2,
        });
        expect(first.rows).toHaveLength(1);
        expect(first.rows[0]).not.toHaveProperty('cursor_at');
        expect(first.rows[0]?.cherry?.subscription?.cancel_at_period_end).toBe(true);
        expect(first.nextCursor).toEqual(expect.any(String));

        expect(first.rows[0]?.withdrawal_reason).toBeNull();
        expect(mocks.from).not.toHaveBeenCalled();

        const left = { withdrawal_state: 'completed', withdrawn_at: '2026-12-19T13:00:00Z' };
        const reasons = query({ data: [{ account_id: personId, reason: '가격이 부담돼요' }], error: null });
        mocks.from.mockReturnValueOnce(reasons.chain);
        mocks.rpc.mockResolvedValueOnce({ data: { rows: [row(personId, left)] }, error: null });
        const withdrawn = await getUsers(new Request(`${endpoint}?scope=cherry&pageSize=1&withdrawnOnly=true&cursor=${first.nextCursor}`));
        expect(commonUsersPageSchema.parse(await withdrawn.json()).rows[0]?.withdrawal_reason).toBe('가격이 부담돼요');
        expect(reasons.calls).toContainEqual(['in', ['account_id', [personId]]]);
        expect(mocks.rpc).toHaveBeenLastCalledWith('load_admin_common_users', expect.objectContaining({
            p_scope: 'cherry', p_withdrawn_only: true, p_cursor_at: '2026-12-10T00:00:00Z', p_cursor_id: personId,
        }));
        expect((await getUsers(new Request(`${endpoint}?cursor=not-a-cursor`))).status).toBe(400);
    });

    it('opens an order’s customer and a pasted user ID across both services', async () => {
        const orderId = '30000000-0000-4000-8000-000000000001';
        expect((await getUsers(new Request(`${endpoint}?orderId=${orderId}&search=someone`))).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();
        const order = {
            orderId, requestId: null, orderStatus: 'completed', preflightId: null, preflightScreenArchived: false, planId: 'basic',
            targetInstagramId: 't.one', excludedInstagramId: null, paidAt: '2026-12-01T10:00:00+00:00', paidAmountKrw: 3900,
            userName: '김서연', gender: 'female', birthyear: '2002', attributionLabel: null, deviceLabel: null, bundle: null,
            costSnapshot: { knownUsd: 0.8, conservativeUsd: 1, complete: false, usageUnknown: false },
            cursorPaidAt: '2026-12-01T10:00:00+00:00', cursorId: orderId, userId: personId,
        };
        mocks.rpc.mockResolvedValueOnce({ data: { rows: [order] }, error: null });
        mocks.rpc.mockResolvedValueOnce({ data: { rows: [row(personId)] }, error: null });
        const customer = await getUsers(new Request(`${endpoint}?orderId=${orderId}`));
        expect(commonUsersPageSchema.parse(await customer.json()).rows.map(entry => entry.id)).toEqual([personId]);
        expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'load_admin_order_detail_with_retained_link', expect.objectContaining({ p_order_id: orderId }));
        expect(mocks.rpc).toHaveBeenNthCalledWith(2, 'load_admin_common_users', expect.objectContaining({ p_scope: 'all', p_user_id: personId }));

        mocks.rpc.mockResolvedValueOnce({ data: { rows: [row(personId)] }, error: null });
        const found = await lookupUser(new Request(endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: ` ${personId.toUpperCase()} ` }),
        }));
        expect(commonUsersPageSchema.parse(await found.json()).rows.map(entry => entry.id)).toEqual([personId]);
        expect(mocks.rpc).toHaveBeenLastCalledWith('load_admin_common_users', expect.objectContaining({ p_scope: 'all', p_user_id: personId, p_page_size: 2 }));
    });

    it('keeps memos operator-only, same-origin for writes, and lets only the author delete one', async () => {
        const memoId = '50000000-0000-4000-8000-000000000001';
        const post = (body: unknown, origin = 'https://example.test') => addMemo(new Request(`${endpoint}/memos`, {
            method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }));
        expect((await post({ userId: personId, body: '환불 문의 응대함' }, 'https://other.test')).status).toBe(403);
        mocks.decision.mockReturnValueOnce('forbidden');
        expect((await post({ userId: personId, body: '환불 문의 응대함' })).status).toBe(403);
        expect((await post({ userId: personId, body: '   ' })).status).toBe(400);
        expect((await post({ userId: personId, body: 'x'.repeat(1001) })).status).toBe(400);
        expect(mocks.from).not.toHaveBeenCalled();

        const insert = query({ data: null, error: null });
        const list = query({ data: [
            { id: memoId, body: '환불 문의 응대함', created_at: '2026-12-19T01:00:00Z', author_id: operatorId },
            { id: '50000000-0000-4000-8000-000000000002', body: '이전 메모', created_at: '2026-12-18T01:00:00Z', author_id: null },
        ], error: null });
        const authors = query({ data: [{ id: operatorId, name: '운영자 A', nickname: null }], error: null });
        mocks.from.mockReturnValueOnce(insert.chain).mockReturnValueOnce(list.chain).mockReturnValueOnce(authors.chain);
        const added = await post({ userId: personId, body: '  환불 문의 응대함  ' });
        expect(added.status).toBe(200);
        expect(insert.calls).toContainEqual(['insert', [{ user_id: personId, author_id: operatorId, body: '환불 문의 응대함' }]]);
        expect(await added.json()).toEqual({ memos: [
            { id: memoId, body: '환불 문의 응대함', createdAt: '2026-12-19T01:00:00Z', author: '운영자 A', mine: true },
            { id: '50000000-0000-4000-8000-000000000002', body: '이전 메모', createdAt: '2026-12-18T01:00:00Z', author: null, mine: false },
        ] });

        expect((await getMemos(new Request(`${endpoint}/memos?userId=${personId}&userId=${personId}`))).status).toBe(400);

        const remove = query({ data: [], error: null });
        mocks.from.mockReturnValueOnce(remove.chain);
        const missing = await deleteMemo(new Request(`${endpoint}/memos`, {
            method: 'DELETE', headers: { origin: 'https://example.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ memoId }),
        }));
        expect(missing.status).toBe(404);
        expect(remove.calls).toEqual(expect.arrayContaining([['eq', ['id', memoId]], ['eq', ['author_id', operatorId]]]));
    });
});
