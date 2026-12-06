import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), auth: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: mocks.rpc } }));
vi.mock('@/lib/services/admin/operator-route', () => ({
    requireConsoleOperator: mocks.auth,
    privateJson: (body: unknown, status = 200) => NextResponse.json(body, {
        status, headers: { 'Cache-Control': 'private, no-store' },
    }),
}));

import { GET, PATCH } from '@/app/api/admin/order-audit/[requestId]/gender-review/route';

const requestId = '10000000-0000-4000-8000-000000000001';
const operatorId = '10000000-0000-4000-8000-000000000002';
const url = `https://example.test/api/admin/order-audit/${requestId}/gender-review`;
const context = { params: Promise.resolve({ requestId }) };
const decision = { candidateId: 'candidate:test', decision: 'female' };
const input = { bundleVersion: 1, expectedRevision: 0, changes: [decision] };
const review = {
    editable: true, bundleVersion: 1, revision: 1, savedAt: '2026-12-05T14:10:00+09:00',
    decisions: [decision], editableCandidateIds: [decision.candidateId],
};

function patch(body = input, origin = 'https://example.test') {
    return new Request(url, {
        method: 'PATCH',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('admin manual gender review', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.auth.mockResolvedValue({ ok: true, userId: operatorId });
        mocks.rpc.mockResolvedValue({ data: review, error: null });
    });

    it('blocks cross-origin and unauthorized saves before touching the database', async () => {
        expect((await PATCH(patch(input, 'https://other.test'), context)).status).toBe(403);
        expect(mocks.auth).not.toHaveBeenCalled();
        mocks.auth.mockResolvedValue({ ok: false, response: new Response(null, { status: 401 }) });
        expect((await PATCH(patch(), context)).status).toBe(401);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it('reads and saves only the review revision with the authenticated operator', async () => {
        const loaded = await GET(new Request(url), context);
        expect(loaded.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await loaded.json()).toEqual(review);
        expect(mocks.rpc).toHaveBeenLastCalledWith('load_admin_paid_gender_review_v1', { p_request_id: requestId });

        expect((await PATCH(patch({ ...input, changes: [decision, decision] }), context)).status).toBe(400);
        const saved = await PATCH(patch(), context);
        expect(await saved.json()).toEqual(review);
        expect(mocks.rpc).toHaveBeenLastCalledWith('save_admin_paid_gender_review_v1', {
            p_request_id: requestId, p_bundle_version: 1, p_expected_revision: 0,
            p_operator_id: operatorId, p_changes: [decision],
        });
        expect(mocks.rpc).toHaveBeenCalledTimes(2);
    });

    it('reports a stale or closed review without disclosing database details', async () => {
        mocks.rpc.mockResolvedValue({ data: null, error: { code: '40001', message: 'internal database message' } });
        const response = await PATCH(patch(), context);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'Review is no longer editable or has changed' });
    });
});
