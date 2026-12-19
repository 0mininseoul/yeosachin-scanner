import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    getUser: vi.fn(),
    signOut: vi.fn(),
    deleteAccount: vi.fn(),
    saveReason: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
    createClient: vi.fn(async () => ({
        auth: { getUser: mocks.getUser, signOut: mocks.signOut },
    })),
}));
vi.mock('@/lib/services/identity/account-deletion', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../lib/services/identity/account-deletion')>()),
    deleteAccountPermanently: mocks.deleteAccount,
}));
vi.mock('@/lib/services/cherry/account', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../lib/services/cherry/account')>()),
    saveCherryWithdrawalReason: mocks.saveReason,
}));

import { POST } from '@/app/api/account/delete/route';
import { AccountDeletionError } from '@/lib/services/identity/account-deletion';

function request(body: unknown, origin = 'https://example.test') {
    return new Request('https://example.test/api/account/delete', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('account deletion route', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.getUser.mockResolvedValue({
            data: { user: { id: '6d809496-1cb8-4e4f-a081-8efc14a7a64c' } },
            error: null,
        });
        mocks.deleteAccount.mockResolvedValue(undefined);
        mocks.signOut.mockResolvedValue({ error: null });
    });

    it('rejects cross-origin and unconfirmed mutations', async () => {
        expect((await POST(request({ confirmation: '탈퇴' }, 'https://evil.test'))).status).toBe(403);
        expect((await POST(request({ confirmation: '삭제' }))).status).toBe(400);
        expect(mocks.deleteAccount).not.toHaveBeenCalled();
    });

    it('requires an authenticated user', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
        expect((await POST(request({ confirmation: '탈퇴' }))).status).toBe(401);
    });

    it('deletes the authenticated account and clears the local session', async () => {
        const response = await POST(request({ confirmation: '탈퇴' }));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deleted: true });
        expect(mocks.deleteAccount).toHaveBeenCalledWith('6d809496-1cb8-4e4f-a081-8efc14a7a64c');
        expect(mocks.signOut).toHaveBeenCalledWith({ scope: 'local' });
    });

    it('signs out an account that is already gone even when its job record could not be closed', async () => {
        mocks.deleteAccount.mockRejectedValue(new AccountDeletionError('ACCOUNT_DELETION_COMPLETION_FAILED'));
        expect((await POST(request({ confirmation: '탈퇴' }))).status).toBe(200);
        expect(mocks.signOut).toHaveBeenCalledOnce();
        mocks.deleteAccount.mockRejectedValue(new AccountDeletionError('ACCOUNT_DELETION_AUTH_DELETE_FAILED'));
        expect((await POST(request({ confirmation: '탈퇴' }))).status).toBe(503);
        expect(mocks.signOut).toHaveBeenCalledOnce();
    });

    it('keeps the reason only once the member has left, and never fails the withdrawal over it', async () => {
        const leave = (reason?: string) => POST(request({ confirmation: '탈퇴', reason }));
        expect((await leave('   ')).status).toBe(400);
        expect((await leave('가'.repeat(501))).status).toBe(400);
        mocks.deleteAccount.mockRejectedValueOnce(new AccountDeletionError('ACCOUNT_DELETION_DATABASE_PURGE_FAILED'));
        expect((await leave('가격이 부담돼요')).status).toBe(503);
        expect((await leave()).status).toBe(200);
        expect(mocks.saveReason).not.toHaveBeenCalled();

        mocks.saveReason.mockRejectedValueOnce(new Error('unavailable'));
        expect((await leave(' 가격이 부담돼요 ')).status).toBe(200);
        expect(mocks.saveReason).toHaveBeenCalledWith('6d809496-1cb8-4e4f-a081-8efc14a7a64c', '가격이 부담돼요');
        mocks.deleteAccount.mockRejectedValueOnce(new AccountDeletionError('ACCOUNT_DELETION_COMPLETION_FAILED'));
        expect((await leave('가격이 부담돼요')).status).toBe(200);
        mocks.deleteAccount.mockRejectedValueOnce(new AccountDeletionError('ACCOUNT_DELETION_AUTH_DELETE_FAILED'));
        expect((await leave('가격이 부담돼요')).status).toBe(503);
        expect(mocks.saveReason).toHaveBeenCalledTimes(3);
    });

    it('tells an operator account apart from a failure, and leaves it signed in', async () => {
        mocks.deleteAccount.mockRejectedValue(new AccountDeletionError('ACCOUNT_DELETION_NOT_ALLOWED'));
        const response = await POST(request({ confirmation: '탈퇴' }));
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ code: 'ACCOUNT_DELETION_NOT_ALLOWED' });
        expect(mocks.signOut).not.toHaveBeenCalled();
    });
});
