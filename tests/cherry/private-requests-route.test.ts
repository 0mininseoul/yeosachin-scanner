import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), member: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: mocks.rpc } }));
vi.mock('@/lib/services/cherry/session', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/services/cherry/session')>()),
    requireCherryMember: mocks.member,
}));

const CHECK = '0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b';
const USER = '11111111-1111-4111-8111-111111111111';

async function send(body: unknown) {
    const { POST } = await import('@/app/api/cherry/private-requests/route');
    return POST(new Request('https://yeosachin.com/api/cherry/private-requests', {
        method: 'POST', headers: { origin: 'https://yeosachin.com', 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
}

describe('POST /api/cherry/private-requests', () => {
    beforeEach(() => {
        mocks.rpc.mockReset();
        mocks.member.mockReset().mockResolvedValue({ ok: true, userId: USER });
    });

    it('saves the request for the signed-in member', async () => {
        mocks.rpc.mockResolvedValue({ data: { outcome: 'requested', created: true }, error: null });
        const response = await send({ targetCheckId: CHECK });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ requested: true });
        expect(mocks.rpc).toHaveBeenCalledWith('cherry_request_private_support', { p_user: USER, p_target_check: CHECK });
    });

    it('answers an expired or public lookup with 404', async () => {
        mocks.rpc.mockResolvedValue({ data: { outcome: 'not_found' }, error: null });
        expect((await send({ targetCheckId: CHECK })).status).toBe(404);
    });

    it('rejects a malformed body before touching the session or the database', async () => {
        expect((await send({ targetCheckId: 'nope' })).status).toBe(400);
        expect((await send({ targetCheckId: CHECK, extra: 1 })).status).toBe(400);
        expect(mocks.member).not.toHaveBeenCalled();
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it('sends a signed-out visitor back with 401', async () => {
        mocks.member.mockResolvedValue({ ok: false, response: NextResponse.json({ code: 'UNAUTHORIZED' }, { status: 401 }) });
        expect((await send({ targetCheckId: CHECK })).status).toBe(401);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it('answers 503 when the database fails', async () => {
        mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014' } });
        expect((await send({ targetCheckId: CHECK })).status).toBe(503);
    });
});

vi.mock('@/lib/services/cherry/billing', () => ({ forgetCherryBillingKey: vi.fn(async () => undefined) }));
vi.mock('@/lib/services/cherry/images', () => ({ deleteCherryImages: vi.fn(async () => undefined) }));

describe('leaving members', () => {
    it('forgets their private-account requests along with the rest of Cherry', async () => {
        mocks.rpc.mockReset().mockResolvedValue({ data: [], error: null });
        const { purgeCherryAccount } = await import('@/lib/services/cherry/account');
        await purgeCherryAccount(USER);
        const calls = mocks.rpc.mock.calls.map(([name]) => name);
        expect(calls).toContain('cherry_forget_private_requests');
        expect(calls.indexOf('cherry_forget_private_requests')).toBeLessThan(calls.indexOf('cherry_purge_account'));
    });

    it('still leaves when the request table is not deployed yet', async () => {
        mocks.rpc.mockReset().mockImplementation(async (name: string) => name === 'cherry_forget_private_requests'
            ? { data: null, error: { code: 'PGRST202', message: 'missing' } }
            : { data: [], error: null });
        const { purgeCherryAccount } = await import('@/lib/services/cherry/account');
        await expect(purgeCherryAccount(USER)).resolves.toBeUndefined();
        expect(mocks.rpc.mock.calls.map(([name]) => name)).toContain('cherry_purge_account');
    });
});
