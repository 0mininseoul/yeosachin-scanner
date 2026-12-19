import { describe, expect, it, vi } from 'vitest';
import {
    AccountDeletionError,
    deleteAccountPermanently,
    isAuthUserAlreadyDeleted,
} from '../../../lib/services/identity/account-deletion';
import { parseAccountDeletionRetryArgs, runAccountDeletionRetry } from '../../../scripts/retry-account-deletions';
import { CANONICAL_MIRROR_TIMEOUT_MS } from '@/lib/services/operations/canonical-operations-store';

describe('deleteAccountPermanently', () => {
    it('runs the database step before Auth deletion and deletes no result image', async () => {
        const calls: string[] = [];
        const rpc = vi.fn(async (name: string) => {
            calls.push(`rpc:${name}`);
            if (name === 'begin_account_deletion_v1') {
                return { data: { state: 'requested', objectKeys: ['v1/a.webp', 'v1/b.webp'] }, error: null };
            }
            return { data: name === 'complete_account_deletion_v1' ? true : { state: 'database_purged' }, error: null };
        });

        await deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
            withdrawCherry: async () => { calls.push('cherry'); },
            forgetCherryPictures: async () => { calls.push('pictures'); },
            rpc,
            deleteAuthUser: vi.fn(async () => { calls.push('auth'); }),
        });

        expect(calls).toEqual([
            'rpc:begin_account_deletion_v1',
            'cherry',
            'rpc:finalize_account_deletion_database_v2',
            'auth',
            'pictures',
            'rpc:complete_account_deletion_v1',
        ]);
        expect(rpc).toHaveBeenNthCalledWith(2, 'finalize_account_deletion_database_v2', {
            p_account_id: '6d809496-1cb8-4e4f-a081-8efc14a7a64c',
        });
    });

    it('does not delete Auth when the database purge fails', async () => {
        const rpc = vi.fn(async (name: string) => (name === 'begin_account_deletion_v1'
            ? { data: { state: 'requested', objectKeys: ['v1/a.webp'] }, error: null }
            : { data: null, error: { message: 'database unavailable' } }));
        const deleteAuthUser = vi.fn();

        await expect(deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
            withdrawCherry: async () => undefined,
            rpc,
            deleteAuthUser,
        })).rejects.toMatchObject({ code: 'ACCOUNT_DELETION_DATABASE_PURGE_FAILED' });

        expect(rpc).toHaveBeenCalledTimes(2);
        expect(deleteAuthUser).not.toHaveBeenCalled();
    });

    it('treats an Auth user that is already gone as deleted, and nothing else', () => {
        expect(isAuthUserAlreadyDeleted({ status: 404, code: 'user_not_found' })).toBe(true);
        expect(isAuthUserAlreadyDeleted({ status: 404 })).toBe(true);
        expect(isAuthUserAlreadyDeleted({ status: 500, code: 'unexpected_failure' })).toBe(false);
        expect(isAuthUserAlreadyDeleted(new Error('network'))).toBe(false);
        expect(isAuthUserAlreadyDeleted(null)).toBe(false);
    });

    it('reports an account that may not leave by itself before touching anything', async () => {
        const withdrawCherry = vi.fn(async () => undefined);
        const rpc = vi.fn(async () => ({ data: null, error: { code: 'P0001', message: 'ACCOUNT_DELETION_NOT_ALLOWED' } }));
        await expect(deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', { withdrawCherry, rpc }))
            .rejects.toMatchObject({ code: 'ACCOUNT_DELETION_NOT_ALLOWED' });
        expect(withdrawCherry).not.toHaveBeenCalled();
    });

    it('stops before any analyzer deletion when the Cherry step fails', async () => {
        const rpc = vi.fn(async () => ({ data: { state: 'requested', objectKeys: ['v1/a.webp'] }, error: null }));
        await expect(deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
            withdrawCherry: async () => { throw new Error('unavailable'); },
            rpc,
        })).rejects.toMatchObject({ code: 'ACCOUNT_DELETION_DATABASE_PURGE_FAILED' });
        expect(rpc).toHaveBeenCalledTimes(1);
    });

    it('leaves the job open, with the code that signs the member out, when only the pictures could not be deleted', async () => {
        const rpc = vi.fn(async (name: string) => ({
            data: name === 'begin_account_deletion_v1' ? { state: 'requested', objectKeys: [] } : { state: 'database_purged' }, error: null,
        }));
        const deleteAuthUser = vi.fn(async () => undefined);
        await expect(deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
            withdrawCherry: async () => undefined,
            forgetCherryPictures: async () => { throw new Error('CHERRY_IMAGE_DELETE_FAILED'); },
            rpc,
            deleteAuthUser,
        })).rejects.toMatchObject({ code: 'ACCOUNT_DELETION_COMPLETION_FAILED' });
        expect(deleteAuthUser).toHaveBeenCalledOnce();
        expect(rpc.mock.calls.map(([name]) => name)).not.toContain('complete_account_deletion_v1');
    });

    it('resumes database-purged work without purging the database again', async () => {
        const rpc = vi.fn(async (name: string) => ({
            data: name === 'begin_account_deletion_v1'
                ? { state: 'database_purged', objectKeys: [] }
                : true,
            error: null,
        }));
        const deleteAuthUser = vi.fn();

        await deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
            withdrawCherry: async () => undefined,
            forgetCherryPictures: async () => undefined,
            rpc,
            deleteAuthUser,
        });

        expect(rpc.mock.calls.map(([name]) => name)).toEqual([
            'begin_account_deletion_v1',
            'complete_account_deletion_v1',
        ]);
        expect(deleteAuthUser).toHaveBeenCalledOnce();
    });

    it('records completion lifecycle evidence before returning for an already-completed begin result', async () => {
        const lifecycle: string[] = [];
        const rpc = vi.fn(async (name: string) => ({
            data: name === 'begin_account_deletion_v1'
                ? { state: 'completed', objectKeys: [] }
                : true,
            error: null,
        }));
        const appendLifecycle = vi.fn(async input => {
            lifecycle.push(`${input.eventKind}:${input.state}`);
        });

        await deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
            withdrawCherry: async () => undefined,
            rpc,
            dualWrite: true,
            appendLifecycle,
            deleteAuthUser: vi.fn(),
        });

        expect(lifecycle).toEqual([
            'deletion_requested:started:begin',
            'deletion_requested:completed:begin',
            'retired:completed:completion',
        ]);
        expect(appendLifecycle).toHaveBeenCalledTimes(3);
        expect(rpc).toHaveBeenCalledTimes(1);
    });

    it('appends lifecycle evidence before each irreversible deletion phase', async () => {
        const lifecycle: string[] = [];
        const rpc = vi.fn(async (name: string) => ({
            data: name === 'begin_account_deletion_v1'
                ? { state: 'requested', objectKeys: ['v1/a.webp'] }
                : name === 'complete_account_deletion_v1'
                    ? true
                    : { state: 'database_purged' },
            error: null,
        }));

        await deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
            withdrawCherry: async () => undefined,
            forgetCherryPictures: async () => undefined,
            rpc,
            deleteAuthUser: vi.fn(async () => undefined),
            dualWrite: true,
            appendLifecycle: vi.fn(async input => {
                lifecycle.push(`${input.eventKind}:${input.state}`);
            }),
        });

        expect(lifecycle).toEqual([
            'deletion_requested:started:begin',
            'deletion_requested:completed:begin',
            'database_purged:prepared:database',
            'database_purged:started:database',
            'database_purged:completed:database',
            'retired:prepared:auth',
            'retired:started:auth',
            'retired:completed:auth',
            'retired:prepared:completion',
            'retired:started:completion',
            'retired:completed:completion',
        ]);
    });

    it('stops before the first irreversible step when lifecycle evidence is unavailable', async () => {
        const rpc = vi.fn(async () => ({
            data: { state: 'requested', objectKeys: ['v1/a.webp'] },
            error: null,
        }));
        const appendLifecycle = vi.fn(async () => {
            throw new Error('canonical lifecycle unavailable');
        });

        await expect(deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
            withdrawCherry: async () => undefined,
            rpc,
            deleteAuthUser: vi.fn(),
            dualWrite: true,
            appendLifecycle,
        })).rejects.toMatchObject({ code: 'ACCOUNT_DELETION_LIFECYCLE_UNAVAILABLE' });

        expect(rpc).not.toHaveBeenCalled();
    });

    it('bounds a never-settling lifecycle append before any irreversible step', async () => {
        vi.useFakeTimers();
        try {
            const rpc = vi.fn();
            const pending = deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
                withdrawCherry: async () => undefined,
                rpc,
                dualWrite: true,
                appendLifecycle: vi.fn(() => new Promise<never>(() => undefined)),
                    deleteAuthUser: vi.fn(),
            });
            const outcome = expect(pending).rejects.toMatchObject({
                code: 'ACCOUNT_DELETION_LIFECYCLE_UNAVAILABLE',
            });
            await vi.advanceTimersByTimeAsync(CANONICAL_MIRROR_TIMEOUT_MS);
            await outcome;
            expect(rpc).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('bounds a never-settling lifecycle recovery enqueue after append failure', async () => {
        vi.useFakeTimers();
        try {
            const rpc = vi.fn();
            const queueMaintenanceJob = vi.fn(() => new Promise<never>(() => undefined));
            const pending = deleteAccountPermanently('6d809496-1cb8-4e4f-a081-8efc14a7a64c', {
                withdrawCherry: async () => undefined,
                rpc,
                dualWrite: true,
                appendLifecycle: vi.fn(async () => {
                    throw new Error('canonical lifecycle unavailable');
                }),
                queueMaintenanceJob,
                    deleteAuthUser: vi.fn(),
            });
            const outcome = expect(pending).rejects.toMatchObject({
                code: 'ACCOUNT_DELETION_LIFECYCLE_UNAVAILABLE',
            });
            await vi.runAllTimersAsync();
            await outcome;
            expect(rpc).not.toHaveBeenCalled();
            expect(queueMaintenanceJob).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('retry-account-deletions script', () => {
    const jobs = [
        { account_id: '6d809496-1cb8-4e4f-a081-8efc14a7a64c', state: 'requested' as const, requested_at: '2026-08-12T14:59:04Z' },
        { account_id: '7d809496-1cb8-4e4f-a081-8efc14a7a64c', state: 'requested' as const, requested_at: '2026-12-03T04:32:00Z' },
    ];

    it('lists unfinished jobs without deleting anything unless --apply is given', async () => {
        const lines: string[] = [];
        const deleteAccount = vi.fn();
        expect(parseAccountDeletionRetryArgs([])).toEqual({ apply: false, limit: 50 });

        await runAccountDeletionRetry({ apply: false, limit: 50 }, {
            loadPendingJobs: async () => jobs,
            deleteAccount,
            writeStdout: line => lines.push(line),
            now: () => new Date('2026-12-06T13:00:00Z'),
        });

        expect(deleteAccount).not.toHaveBeenCalled();
        expect(lines).toEqual([
            'dry-run: 2 unfinished deletion job(s)',
            '#1 requested 2026-08-12 23:59 KST (115d) state=requested',
            '#2 requested 2026-12-03 13:32 KST (3d) state=requested',
        ]);
    });

    it('retries each job on --apply and reports only a failure code', async () => {
        const lines: string[] = [];
        const deleteAccount = vi.fn(async (accountId: string) => {
            if (accountId === jobs[1].account_id) {
                throw new AccountDeletionError('ACCOUNT_DELETION_DATABASE_PURGE_FAILED');
            }
        });
        expect(parseAccountDeletionRetryArgs(['--apply', '--limit', '2'])).toEqual({ apply: true, limit: 2 });

        const summary = await runAccountDeletionRetry({ apply: true, limit: 2 }, {
            loadPendingJobs: async () => jobs,
            deleteAccount,
            writeStdout: line => lines.push(line),
            now: () => new Date('2026-12-06T13:00:00Z'),
        });

        expect(summary).toEqual({ pending: 2, completed: 1, failed: 1 });
        expect(deleteAccount.mock.calls).toEqual([[jobs[0].account_id], [jobs[1].account_id]]);
        expect(lines.slice(1)).toEqual([
            '#1 requested 2026-08-12 23:59 KST (115d) state=requested -> completed',
            '#2 requested 2026-12-03 13:32 KST (3d) state=requested -> failed ACCOUNT_DELETION_DATABASE_PURGE_FAILED',
        ]);
        expect(lines.join('\n')).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    });
});
