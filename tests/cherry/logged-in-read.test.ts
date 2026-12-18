import { beforeEach, describe, expect, it, vi } from 'vitest';

// The save talks to the database and the check code; both are stood in for here, the read's own rules are real.
const db = vi.hoisted(() => ({
    newest: [] as Record<string, unknown>[], claimed: [{ id: 'check-1' }] as { id: string }[] | null,
    claimError: null as { code: string } | null, updates: [] as { patch: Record<string, unknown>; filters: [string, unknown][] }[],
}));
const fakes = vi.hoisted(() => ({
    subscription: null as Record<string, unknown> | null,
    apply: vi.fn(async () => undefined), audit: vi.fn(async () => undefined),
    diff: { changed: [], mutuals: 169, events: [{ id: '7', kind: 'new' }, { id: '8', kind: 'supplement' }] },
}));
vi.mock('@/lib/supabase/admin', () => ({
    supabaseAdmin: {
        from: () => {
            const state: { patch: Record<string, unknown> | null; filters: [string, unknown][] } = { patch: null, filters: [] };
            const chain = {
                select: () => chain, order: () => chain, limit: () => chain,
                eq: (column: string, value: unknown) => { state.filters.push([column, value]); return chain; },
                update: (patch: Record<string, unknown>) => { state.patch = patch; db.updates.push({ patch, filters: state.filters }); return chain; },
                then: (resolve: (value: unknown) => void) => resolve(state.patch === null ? { data: db.newest, error: null }
                    : state.patch.status === 'running' ? { data: db.claimError ? null : db.claimed, error: db.claimError } : { data: null, error: null }),
            };
            return chain;
        },
    },
}));
vi.mock('@/lib/services/cherry/store', () => ({
    loadCherrySubscription: async () => fakes.subscription,
    isCherryTargetBlocked: async () => false,
    recordCherryAudit: fakes.audit,
}));
vi.mock('@/lib/services/cherry/target-reports', () => ({ isCherryTargetSuspended: async () => false }));
vi.mock('@/lib/services/cherry/checks', () => ({
    diffCherryOperatorLists: async () => fakes.diff,
    applyCherryOperatorLists: fakes.apply,
}));

import {
    cherryLoggedInReadLists, cherryLoggedInReadSchema, cherryLoggedInReadShort, runCherryLoggedInRead, type CherryLoggedInRead,
} from '@/lib/services/cherry/logged-in-read';
import { cherryLoggedInReadScript } from '@/lib/services/cherry/logged-in-read-script';

const NOW = Date.parse('2026-12-18T05:00:00Z');
const user = (id: number) => ({ pk: id, username: `U${id}`, full_name: id % 2 ? `이름${id}` : '', is_private: id % 3 === 0, is_verified: false, profile_pic_url: `https://scontent.cdninstagram.com/${id}.jpg` });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** Runs the read code against a made-up Instagram, the way DevTools would: its globals passed in, no real waiting. */
async function runScript(pages: (path: string) => { status: number; body?: unknown }) {
    const requests: string[] = [];
    let copied: string | null = null;
    const fetch = async (path: string) => {
        requests.push(path);
        const page = pages(path);
        return { status: page.status, ok: page.status === 200, json: async () => page.body, text: async () => String(page.body) };
    };
    const script = cherryLoggedInReadScript({ id: '43870307737', username: 'target_one' });
    const run = new Function('location', 'fetch', 'copy', 'console', 'setTimeout', 'window', `return ${script}`);
    await run({ hostname: 'www.instagram.com' }, fetch, (text: string) => { copied = text; }, { log: () => undefined },
        (done: () => void) => done(), {});
    return { requests, copied: copied as string | null };
}

describe('the read code', () => {
    it('reads both lists past repeated pages and a rate limit, then copies a read the console accepts', async () => {
        let limited = false;
        const { requests, copied } = await runScript(path => {
            if (path.includes('/info/')) {
                return { status: 200, body: { user: { pk: 43870307737, username: 'target_one', full_name: '타깃', follower_count: 6, following_count: 4, media_count: 0, is_private: false, is_verified: false, profile_pic_url: 'https://scontent.cdninstagram.com/t.jpg' } } };
            }
            const query = new URL(path, 'https://www.instagram.com').searchParams;
            if (path.includes('/followers/') && query.get('count') === '100') {
                // The first pass repeats accounts and never shows 5 and 6.
                return query.get('max_id') ? { status: 200, body: { users: [user(2), user(3)] } } : { status: 200, body: { users: [user(1), user(2)], next_max_id: 'a' } };
            }
            if (path.includes('/followers/')) {
                if (!limited) { limited = true; return { status: 429 }; }
                return { status: 200, body: { users: [user(4), user(5), user(6)] } };
            }
            return { status: 200, body: { users: range(11, 14).map(user) } };
        });
        expect(requests.filter(path => path.includes('/followers/'))).toHaveLength(4);
        expect(requests.filter(path => path.includes('/following/'))).toHaveLength(1);
        const read = cherryLoggedInReadSchema.parse(JSON.parse(copied!));
        expect(read.target).toMatchObject({ id: '43870307737', followers: 6, following: 4, isPrivate: false });
        expect(read.followers.map(entry => entry.id)).toEqual(['1', '2', '3', '4', '5', '6']);
        expect(read.followers[0]).toEqual({ id: '1', username: 'U1', fullName: '이름1', isPrivate: false, isVerified: false, pictureUrl: 'https://scontent.cdninstagram.com/1.jpg' });
        expect(read.followers[1].fullName).toBeNull();
        expect(read.following).toHaveLength(4);
    });

    it('reads the counts from the profile page when Instagram refuses the profile request', async () => {
        const page = '<html><head><title>&#xd0c0;&#xae43; (&#064;target_one) • Instagram 사진 및 동영상</title>'
            + '<meta property="og:url" content="https://www.instagram.com/target_one/" />'
            + '<meta content="&#xd314;&#xb85c;&#xc6cc; 1,203&#xba85;, &#xd314;&#xb85c;&#xc789; 4&#xba85;, &#xac8c;&#xc2dc;&#xbb3c; 7&#xac1c; - &#xd0c0;&#xae43;" property="og:description" />'
            + '</head><body><script>{"props":{"id":"43870307737"},"params":{"page_id":"profilePage_43870307737"},"is_private":false}</script></body></html>';
        const { requests, copied } = await runScript(path => {
            if (path.includes('/info/')) return { status: 429 };
            if (path === '/target_one/') return { status: 200, body: page };
            return { status: 200, body: { users: path.includes('/followers/') ? range(1, 1203).map(user) : range(2001, 2004).map(user) } };
        });
        // No waiting on the refused request: one try, then the page.
        expect(requests.filter(path => path.includes('/info/'))).toHaveLength(1);
        expect(requests.filter(path => path === '/target_one/')).toHaveLength(1);
        const read = cherryLoggedInReadSchema.parse(JSON.parse(copied!));
        expect(read.target).toEqual({ id: '43870307737', username: 'target_one', fullName: '타깃', followers: 1203, following: 4, posts: 7,
            isPrivate: false, isVerified: false, pictureUrl: null });
        expect(read.followers).toHaveLength(1203);
    });

    it('reads the counts from an English profile page too, and stops on a page not the target\'s, private or abbreviated', async () => {
        const owner = '{"page_id":"profilePage_43870307737"}';
        const english = '<title>A &amp;quot; B (@target_one)</title><meta property="og:description" content="6 Followers, 4 Following, 1 Post - from 300 Followers" />' + owner;
        const { copied } = await runScript(path => path.includes('/info/') ? { status: 429 }
            : path === '/target_one/' ? { status: 200, body: english } : { status: 200, body: { users: [user(1)] } });
        expect(cherryLoggedInReadSchema.parse(JSON.parse(copied!)).target).toMatchObject({ followers: 6, following: 4, posts: 1, fullName: 'A &quot; B' });
        const counts = '<meta property="og:description" content="6 Followers, 4 Following" />';
        for (const [body, message] of [
            // Another account's page that only mentions the target (a tag, a follower).
            [counts + '{"page_id":"profilePage_1"},{"id":"43870307737"}', '등록된 계정을 찾지 못했어요'],
            [counts + owner + ',"is_private":true', '비공개 계정이에요'],
            ['<meta property="og:description" content="팔로워 1.2만명, 팔로잉 4명" />' + owner, '수를 읽지 못했어요'],
        ]) {
            const outcome = runScript(path => path.includes('/info/') ? { status: 429 } : { status: 200, body });
            await expect(outcome).rejects.toThrow(message);
        }
    });

    it('reads a list still under 95% a third time with another page size, and not one a few accounts short', async () => {
        const { requests, copied } = await runScript(path => {
            if (path.includes('/info/')) {
                return { status: 200, body: { user: { pk: 43870307737, username: 'target_one', follower_count: 20, following_count: 20, is_private: false } } };
            }
            const count = new URL(path, 'https://www.instagram.com').searchParams.get('count');
            if (path.includes('/followers/')) return { status: 200, body: { users: range(1, count === '200' ? 19 : count === '50' ? 12 : 10).map(user) } };
            return { status: 200, body: { users: range(101, count === '100' ? 117 : 118).map(user) } };
        });
        const counts = (direction: string) => requests.filter(path => path.includes(`/${direction}/`))
            .map(path => new URL(path, 'https://www.instagram.com').searchParams.get('count'));
        expect(counts('followers')).toEqual(['100', '50', '200']);
        expect(counts('following')).toEqual(['100', '50']);
        const read = cherryLoggedInReadSchema.parse(JSON.parse(copied!));
        expect([read.followers.length, read.following.length]).toEqual([19, 18]);
    });

    it('leaves an empty profile picture out rather than sending one the console refuses', async () => {
        const { copied } = await runScript(path => path.includes('/info/')
            ? { status: 200, body: { user: { pk: 43870307737, username: 'target_one', follower_count: 1, following_count: 1, is_private: false, profile_pic_url: '' } } }
            : { status: 200, body: { users: [user(1)] } });
        expect(cherryLoggedInReadSchema.parse(JSON.parse(copied!)).target.pictureUrl).toBeNull();
    });

    it('stops on another account, a private one or missing counts without copying anything', async () => {
        for (const info of [{ pk: 1, username: 'someone' }, { pk: 43870307737, username: 'target_one', is_private: true },
            { pk: 43870307737, username: 'target_one', follower_count: undefined }]) {
            const outcome = runScript(() => ({ status: 200, body: { user: { follower_count: 1, following_count: 1, ...info } } }));
            await expect(outcome).rejects.toThrow('[체리]');
        }
    });
});

const read = (followers: number, following: number, overrides: Partial<CherryLoggedInRead['target']> = {}): CherryLoggedInRead => ({
    kind: 'cherry_logged_in_read', version: 1, readAt: new Date(NOW - 60_000).toISOString(),
    target: { id: '9001', username: 'Target', fullName: null, followers: 241, following: 230, posts: 0, isPrivate: false, isVerified: false, pictureUrl: null, ...overrides },
    followers: range(1, followers).map(id => ({ id: String(id), username: `U${id}`, fullName: null, isPrivate: false, isVerified: false, pictureUrl: null })),
    following: range(1001, 1000 + following).map(id => ({ id: String(id), username: `U${id}`, fullName: null, isPrivate: false, isVerified: false, pictureUrl: null })),
});

describe('a pasted read', () => {
    it('keeps one row per account, leaves the target out and lowercases usernames', () => {
        const pasted = read(2, 1);
        pasted.followers.push({ ...pasted.followers[0] }, { id: '9001', username: 'Target', fullName: null, isPrivate: false, isVerified: false, pictureUrl: null });
        const lists = cherryLoggedInReadLists(pasted);
        expect(lists.get('followers')!.map(entry => [entry.id, entry.username])).toEqual([['1', 'u1'], ['2', 'u2']]);
        expect(lists.get('following')).toHaveLength(1);
    });

    it('stands for the lists at 90% or a few accounts short, and is read again below', () => {
        const profile = (followers: number, following: number) => ({ followersCount: followers, followingCount: following }) as never;
        const lists = (followers: number, following: number) => cherryLoggedInReadLists(read(followers, following));
        expect(cherryLoggedInReadShort(profile(241, 230), lists(224, 216))).toBe(false);
        expect(cherryLoggedInReadShort(profile(241, 230), lists(216, 230))).toBe(true);
        expect(cherryLoggedInReadShort(profile(20, 10), lists(17, 7))).toBe(false);
        expect(cherryLoggedInReadShort(profile(20, 10), lists(17, 6))).toBe(true);
        expect(cherryLoggedInReadShort(profile(2, 10), lists(0, 10))).toBe(true);
        expect(cherryLoggedInReadShort(profile(0, 10), lists(0, 10))).toBe(false);
    });
});

describe('saving a read', () => {
    beforeEach(() => {
        db.newest = [{ id: 'check-1', kind: 'baseline', status: 'failed', error_code: 'list_incomplete', check_date: '2026-12-17', attempts: 3, series: 1, created_at: '2026-12-17T08:00:00Z' }];
        db.claimed = [{ id: 'check-1' }];
        db.claimError = null;
        db.updates = [];
        fakes.subscription = { id: 'sub-1', status: 'preparing', target_instagram_id: '9001', target_username: 'target' };
        fakes.apply.mockReset();
        fakes.audit.mockReset();
    });
    const run = (save: boolean, pasted = read(224, 216)) =>
        runCherryLoggedInRead({ subscriptionId: 'sub-1', read: pasted, save, operatorId: 'operator', nowMs: NOW });

    it('previews without holding the check, then saves on the failed check under a lease and records it', async () => {
        const summary = {
            kind: 'baseline', mutuals: 169, newMutuals: 1, supplements: 1,
            lists: [{ direction: 'followers', read: 224, count: 241 }, { direction: 'following', read: 216, count: 230 }],
        };
        expect(await run(false)).toEqual({ outcome: 'preview', summary });
        expect(db.updates).toEqual([]);
        expect(await run(true)).toEqual({ outcome: 'saved', summary });
        expect(db.updates).toHaveLength(1);
        // Claimed with the attempts that make cherry_claim_checks fail it, should the save die holding it.
        expect(db.updates[0].patch).toMatchObject({ status: 'running', attempts: 12 });
        expect(db.updates[0].filters).toEqual([['id', 'check-1'], ['status', 'failed'], ['error_code', 'list_incomplete']]);
        const [check] = fakes.apply.mock.calls[0] as unknown as [{ id: string; lease_token: string; kind: string }];
        expect(check).toMatchObject({ id: 'check-1', kind: 'baseline', lease_token: db.updates[0].patch.lease_token });
        expect(fakes.audit).toHaveBeenCalledWith('operator', 'logged_in_read_save', 'sub-1', expect.objectContaining({ check: 'check-1', mutuals: 169 }));
    });

    it('puts the check back to failed when the save breaks, so the worker never buys its lists again', async () => {
        fakes.apply.mockRejectedValueOnce(new Error('CHERRY_CHECK_FENCE'));
        await expect(run(true)).rejects.toThrow('CHERRY_CHECK_FENCE');
        expect(db.updates.map(update => update.patch.status)).toEqual(['running', 'failed']);
        expect(db.updates[1].patch.attempts).toBe(3);
        expect(db.updates[1].filters).toEqual([['id', 'check-1'], ['lease_token', db.updates[0].patch.lease_token]]);
        expect(fakes.audit).not.toHaveBeenCalled();
    });

    it('takes nothing for another account, a private one, an old read, a short read or a check that is not waiting', async () => {
        expect(await run(true, read(224, 216, { id: '1234' }))).toEqual({ outcome: 'wrong_target' });
        expect(await run(true, read(224, 216, { isPrivate: true }))).toEqual({ outcome: 'target_private' });
        expect(await run(true, { ...read(224, 216), readAt: new Date(NOW - 7 * 3600_000).toISOString() })).toEqual({ outcome: 'stale_read' });
        expect(await run(true, read(200, 216))).toEqual({ outcome: 'too_short' });
        expect(await run(true, read(224, 216, { followers: 2000, following: 600 }))).toEqual({ outcome: 'too_large' });
        fakes.subscription = { ...fakes.subscription, last_checked_at: new Date(NOW - 30_000).toISOString() };
        expect(await run(true)).toEqual({ outcome: 'stale_read' });
        fakes.subscription = { ...fakes.subscription, last_checked_at: null };
        db.newest = [{ ...db.newest[0], status: 'queued' }];
        expect(await run(true)).toEqual({ outcome: 'busy' });
        db.newest = [{ ...db.newest[0], status: 'succeeded' }];
        expect(await run(true)).toEqual({ outcome: 'not_waiting' });
        fakes.subscription = { ...fakes.subscription, status: 'ended' };
        expect(await run(true)).toEqual({ outcome: 'not_live' });
        expect(db.updates).toEqual([]);
        expect(fakes.apply).not.toHaveBeenCalled();
    });

    it('reports a save as saved even when its audit row is lost', async () => {
        fakes.audit.mockRejectedValueOnce(new Error('audit down'));
        expect(await run(true)).toMatchObject({ outcome: 'saved' });
        expect(db.updates).toHaveLength(1);
    });

    it('steps back when the check was taken meanwhile', async () => {
        db.claimed = [];
        expect(await run(true)).toEqual({ outcome: 'not_waiting' });
        db.claimError = { code: '23505' };
        expect(await run(true)).toEqual({ outcome: 'busy' });
        expect(fakes.apply).not.toHaveBeenCalled();
    });
});
