import { describe, expect, it, vi } from 'vitest';
import { cherryProfileSlots, eligibleFreeSlots } from '@/lib/services/cherry/apify-slots';
import {
    applyCherryOperatorLists, collectCherryProfilesWithFallback, diffCherryOperatorLists, processCherryCheck, relationshipBuild, type CherryCheckDeps,
} from '@/lib/services/cherry/checks';
import type { CherryCountRecord, CherryDirection, CherryListAccount, CherryRelation } from '@/lib/services/cherry/detection';
import { CherryDeferError } from '@/lib/services/cherry/errors';
import { normalizeTargetUsername, parseProfileRows, parseRelationshipRows } from '@/lib/services/cherry/instagram';
import { cherryAvatarSources } from '@/lib/services/cherry/avatar-sources';
import { runCherryActor, type CherryRunDeps, type CherryRunRequest } from '@/lib/services/cherry/provider-runs';
import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID, APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, DEFAULT_APIFY_RELATIONSHIP_BUILD,
} from '@/lib/services/instagram/providers/apify';
import type { CherryCheck, CherrySettings, CherrySubscription } from '@/lib/services/cherry/store';
import type { ApifyCredentialSlot } from '@/lib/services/instagram/providers/types';

const CREATED = '2026-12-02T22:00:00.000Z';
const NOW = Date.parse('2026-12-02T22:05:00.000Z');
const check = (kind: CherryCheck['kind']): CherryCheck => ({
    id: '33333333-3333-4333-8333-333333333333', subscription_id: 'sub', kind, check_date: '2026-12-03', attempts: 1, series: 0,
    lease_token: 'lease', created_at: CREATED,
});
const profileRow = (overrides: Record<string, unknown> = {}) => ({
    id: '9001', username: 'target', followersCount: 30, followsCount: 30, postsCount: 1, private: false, verified: false, ...overrides,
});
const listRow = (direction: 'Followers' | 'Following', id: number) => ({
    username_scrape: 'target', type: direction, id, username: `u${id}`, full_name: '', is_private: false, is_verified: false, profile_pic_url: 'x',
});
const officialRow = (direction: 'followers' | 'following', id: number) => ({
    sourceUsername: 'target', type: direction === 'followers' ? 'follower' : 'following', userId: String(id), username: `u${id}`,
    fullName: '', profilePicUrl: 'https://x', isPrivate: false, isVerified: false,
});
const coregentRows = (direction: 'followers' | 'following', list: number[]) => {
    const relationshipType = direction === 'followers' ? 'FOLLOWER' : 'FOLLOWING';
    const sourceProfile = { username: 'target', id: '9001' };
    return [
        ...list.map(id => ({ rowType: 'relationship', relationshipType, sourceProfile, user: {
            id: String(id), username: `u${id}`, fullName: '', profilePicUrl: 'https://x', isPrivate: false, isVerified: false,
        } })),
        { rowType: 'summary', relationshipType, sourceProfile, coverage: { rowsReturned: list.length, filteredOut: 0 } },
    ];
};
const ids = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index);

function setup(options: {
    profile?: Record<string, unknown> | null; followers?: number[]; following?: number[]; subscription?: Partial<CherrySubscription>;
    settings?: Partial<CherrySettings>; relations?: Map<string, CherryRelation>; attempt?: number; rowsUsed?: number;
    suspended?: boolean; history?: CherryCountRecord[];
    /** A first list's earlier short read, and what the official Actor returns after it. */
    earlier?: { followers?: number[]; following?: number[] }; official?: { followers?: number[]; following?: number[] };
    coregent?: { followers?: number[]; following?: number[] };
    /** An official read set aside as too short on an earlier try. */
    officialShort?: { followers?: number[]; following?: number[] };
    /** The free accounts offered, and the account of the profile read that marked the target unavailable. */
    profileSlots?: ApifyCredentialSlot[]; markedBy?: ApifyCredentialSlot[];
}) {
    const runs: CherryRunRequest[] = [];
    const marks: { subscriptionId: string; before: string }[] = [];
    const calls: { name: string; params: Record<string, unknown> }[] = [];
    const reject = vi.fn(async () => undefined);
    const deps: CherryCheckDeps = {
        now: () => NOW,
        profileSlots: async () => options.profileSlots ?? ['tertiary'],
        profileReadSlots: async (subscriptionId, before) => {
            marks.push({ subscriptionId, before });
            return options.markedBy ?? [];
        },
        isBlocked: async () => false,
        isSuspended: async () => options.suspended ?? false,
        rowsUsed: async () => options.rowsUsed ?? 0,
        loadRelations: async () => options.relations ?? new Map(),
        loadCountHistory: async () => options.history ?? [],
        loadSettings: async () => ({
            monthly_item_limit: 6000, apify_limit_usd: 100, apify_usage_usd: 10, analyzer_reserve_usd: 20,
            apify_observed_at: new Date(NOW - 5 * 60_000).toISOString(), ...options.settings,
        }) as CherrySettings,
        loadSubscription: async () => ({
            id: 'sub', status: 'active', target_instagram_id: '9001', target_username: 'target', followers_count: 30,
            following_count: 30, followers_listed_at: CREATED, following_listed_at: CREATED, followers_gap: 0, following_gap: 0,
            items_used: 0, items_period_start: CREATED, ...options.subscription,
        }) as CherrySubscription,
        reject,
        shortRun: async (_owner, op) => {
            const direction = op.startsWith('followers') ? 'Followers' : 'Following';
            const kind = direction === 'Followers' ? 'followers' : 'following';
            if (op.includes('_official_')) {
                const kept = options.officialShort?.[kind];
                return kept ? kept.map(id => officialRow(kind, id)) : null;
            }
            const list = options.earlier?.[kind];
            return list ? list.map(id => listRow(direction, id)) : null;
        },
        hasShortRun: async () => Boolean(options.earlier),
        rpc: async <T,>(name: string, params: Record<string, unknown>) => { calls.push({ name, params }); return {} as T; },
        run: async request => {
            runs.push(request);
            if (request.operation.startsWith('profile')) {
                return { ledgerId: 'p', attempt: 1, rows: options.profile === null ? [] : [options.profile ?? profileRow()] };
            }
            const direction = request.operation.startsWith('followers') ? 'Followers' : 'Following';
            if (request.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID) {
                const kind = direction === 'Followers' ? 'followers' : 'following';
                return { ledgerId: `${kind}-official`, attempt: 1, rows: (options.official?.[kind] ?? []).map(id => officialRow(kind, id)) };
            }
            if (request.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID) {
                const kind = direction === 'Followers' ? 'followers' : 'following';
                return { ledgerId: `${kind}-coregent`, attempt: 1, rows: coregentRows(kind, options.coregent?.[kind] ?? []) };
            }
            const list = direction === 'Followers' ? options.followers ?? [] : options.following ?? [];
            return { ledgerId: direction, attempt: options.attempt ?? 1, rows: list.slice(0, request.items).map(id => listRow(direction, id)) };
        },
    };
    return { deps, runs, calls, reject, marks };
}
const stored = (followers: number[], following: number[]) => {
    const rows = new Map<string, CherryRelation>();
    for (const id of new Set([...followers, ...following])) rows.set(String(id), {
        id: String(id), username: `u${id}`, fullName: null, isPrivate: false, isVerified: false,
        follower: followers.includes(id), following: following.includes(id), followerNew: false, followingNew: false,
        followerMisses: 0, followingMisses: 0, followerMissingSince: null, followingMissingSince: null,
    });
    return rows;
};
const payload = (calls: { name: string; params: Record<string, unknown> }[]) =>
    calls.find(call => call.name === 'cherry_apply_check')?.params.p_payload as Record<string, unknown> & { events: { id: string; kind: string }[]; result: Record<string, unknown> };

describe('cherry check', () => {
    it('stores both first lists', async () => {
        const { deps, calls, runs } = setup({ followers: ids(1, 30), following: ids(21, 30), subscription: { status: 'preparing' } });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
        expect(payload(calls)).toMatchObject({
            mutuals: 10, items: 60, events: [], followers: { count: 30, gap: 0 }, following: { count: 30, gap: 0 },
        });
        // The count read runs on a free account; only the follower and following lists use 'secondary'.
        expect(runs.map(run => [run.operation.split('_')[0], run.slot])).toEqual([
            ['profile', 'tertiary'], ['followers', 'secondary'], ['following', 'secondary'],
        ]);
    });

    it('buys no count read while the secondary budget for the lists is closed', async () => {
        for (const settings of [{ apify_usage_usd: 80 }, { apify_observed_at: new Date(NOW - 2 * 3_600_000).toISOString() }]) {
            const { deps, runs } = setup({ settings });
            await expect(processCherryCheck(check('daily'), NOW + 500_000, deps)).resolves.toMatchObject({ outcome: 'deferred' });
            expect(runs).toEqual([]);
        }
    });

    it('spends nothing on lists when both counts are unchanged', async () => {
        const { deps, runs, calls } = setup({});
        await processCherryCheck(check('daily'), NOW + 500_000, deps);
        expect(runs).toHaveLength(1);
        expect(payload(calls)).toMatchObject({ items: 0, relations: [] });
    });

    it('reads both lists when one count rose and the other moved', async () => {
        const { deps, runs, calls } = setup({
            profile: profileRow({ followersCount: 31, followsCount: 29 }), followers: [...ids(1, 30), 99], following: [99, ...ids(101, 28)],
            relations: stored(ids(1, 30), [99, ...ids(101, 29)]),
        });
        await processCherryCheck(check('daily'), NOW + 500_000, deps);
        expect(runs.map(run => run.operation)).toEqual(['profile_s0', 'followers_s0', 'following_s0']);
        expect(payload(calls).events).toMatchObject([{ id: '99', kind: 'new', certainty: 'confirmed' }]);
        expect(payload(calls)).toMatchObject({ followers: { count: 31, gap: 0 }, following: { count: 29, gap: 0 } });
    });

    it('reads no list when both counts fell or only one rose, and says the counts moved', async () => {
        for (const [followersCount, followsCount, moved] of [[28, 25, ['followers', 'following']], [31, 30, ['followers']]] as const) {
            const { deps, runs, calls } = setup({ profile: profileRow({ followersCount, followsCount }) });
            expect(await processCherryCheck(check('daily'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
            expect(runs.map(run => run.operation)).toEqual(['profile_s0']);
            expect(payload(calls)).toMatchObject({ items: 0, relations: [], result: { read: [], paced: [], moved } });
        }
    });

    it('measures a rise from the lowest count since the last read, not from the last read', async () => {
        // Read at 30/30, then both fell to 20/22. Today's 19/24 is below the last read on both sides, yet following rose
        // by 2 from its low, so its 2 unseen accounts are confirmed new and the follower among them is a new mutual.
        const history = [{ followers: 30, following: 30, read: ['followers', 'following'] }, { followers: 20, following: 22, read: [] }] as CherryCountRecord[];
        const { deps, runs, calls } = setup({
            profile: profileRow({ followersCount: 19, followsCount: 24 }), followers: [...ids(1, 18), 99], following: [...ids(101, 22), 98, 99],
            relations: stored([...ids(1, 29), 99], ids(101, 30)), subscription: { following_gap: 1 }, history,
        });
        await processCherryCheck(check('daily'), NOW + 500_000, deps);
        expect(runs.map(run => run.operation)).toEqual(['profile_s0', 'followers_s0', 'following_s0']);
        expect(payload(calls).events).toMatchObject([{ id: '99', kind: 'new', certainty: 'confirmed' }]);
    });

    it('reads a list an earlier change still owes once the month allows it', async () => {
        const history = [
            { followers: 30, following: 30, read: ['followers', 'following'] }, { followers: 31, following: 29, read: [] },
        ] as CherryCountRecord[];
        const { deps, runs } = setup({ profile: profileRow({ followersCount: 31, followsCount: 29 }), followers: ids(1, 31), following: ids(1, 29), history });
        await processCherryCheck(check('daily'), NOW + 500_000, deps);
        expect(runs.map(run => run.operation)).toEqual(['profile_s0', 'followers_s0', 'following_s0']);
    });

    it('reads both lists again after two weeks or a lapse even when counts are unchanged', async () => {
        for (const followers_listed_at of [null, '2026-11-15T00:00:00.000Z']) {
            const { deps, runs } = setup({ followers: ids(1, 30), relations: stored(ids(1, 30), []), subscription: { followers_listed_at } });
            await processCherryCheck(check('daily'), NOW + 500_000, deps);
            expect(runs.map(run => run.operation)).toEqual(['profile_s0', 'followers_s0']);
        }
    });

    it('leaves a change pending when the month is used up faster than it passes', async () => {
        const { deps, runs, calls } = setup({ profile: profileRow({ followersCount: 31, followsCount: 31 }), rowsUsed: 5990 });
        expect(await processCherryCheck(check('daily'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
        expect(runs.map(run => run.operation)).toEqual(['profile_s0']);
        expect(payload(calls)).not.toHaveProperty('followers');
        expect(payload(calls).result).toMatchObject({ paced: ['followers', 'following'], moved: [] });
    });

    it('retries an incomplete first list with a new run and never activates on it', async () => {
        const { deps, calls, reject } = setup({ followers: ids(1, 20), following: ids(1, 30), subscription: { status: 'preparing' } });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'deferred', code: 'list_incomplete' });
        expect(reject).toHaveBeenCalledWith('Followers', 'incomplete');
        expect(payload(calls)).toBeUndefined();
        expect(calls.at(-1)).toMatchObject({ name: 'cherry_defer_check', params: { p_terminal: false, p_error: 'list_incomplete', p_delay_seconds: 60 } });
    });

    it('reads a short first list once more with the official Actor and judges the two reads together', async () => {
        // The first read held 27 of 30 followers (90%); the official one 27 too, but two the first missed: 29 together.
        const { deps, runs, calls, reject } = setup({
            following: ids(101, 30), subscription: { status: 'preparing' },
            earlier: { followers: ids(1, 27) }, official: { followers: [...ids(3, 25), 28, 29] },
        });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
        // The two directions run together, so only the set of reads is fixed, not their order.
        expect(runs.map(run => [run.operation, run.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID]).sort()).toEqual([
            ['followers_official_s0', true], ['following_s0', false], ['profile_s0', false],
        ]);
        expect(runs.find(run => run.operation === 'followers_official_s0')).toMatchObject({ slot: 'secondary', input: { usernames: ['target'], dataToScrape: 'followers' }, estimatedUsdPerItem: 0.0014 });
        expect(reject).not.toHaveBeenCalled();
        expect(payload(calls)).toMatchObject({ followers: { count: 30, gap: 1 }, following: { count: 30, gap: 0 } });
    });

    it('reads a first list a third time with coregent when the official read stays short too, judged together at 93%', async () => {
        // A following list cut at its first page by both Actors (2026-12-17): 25 of 30 twice, coregent the rest.
        const { deps, runs, calls, reject } = setup({
            following: ids(101, 30), subscription: { status: 'preparing' },
            earlier: { followers: ids(1, 25) }, official: { followers: ids(1, 25) }, coregent: { followers: ids(1, 29) },
        });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
        expect(runs.map(run => run.operation).sort()).toEqual(['followers_coregent_s0', 'followers_official_s0', 'following_s0', 'profile_s0']);
        expect(runs.find(run => run.operation === 'followers_coregent_s0'))
            .toMatchObject({ slot: 'secondary', actorId: APIFY_COREGENT_FOLLOWING_ACTOR_ID, memoryMbytes: 1_024 });
        expect(reject.mock.calls).toEqual([['followers-official', 'incomplete']]);
        expect(payload(calls)).toMatchObject({ followers: { count: 30, gap: 1 } });
    });

    it('does not read a first list a third time when the official read brings it to 93%', async () => {
        const { deps, runs } = setup({
            following: ids(101, 30), subscription: { status: 'preparing' },
            earlier: { followers: ids(1, 25) }, official: { followers: ids(1, 28) }, coregent: { followers: ids(1, 30) },
        });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
        expect(runs.some(run => run.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID)).toBe(false);
    });

    it('reads back an official read set aside on an earlier try instead of buying it again', async () => {
        // The third read was still running on the last try; this one only waits on it. Only the kept official read holds
        // 25-27, so the three together pass (27 of 30) where the first and third alone would not (24).
        const { deps, runs, reject } = setup({
            following: ids(101, 30), subscription: { status: 'preparing' },
            earlier: { followers: ids(1, 20) }, officialShort: { followers: ids(25, 3) }, coregent: { followers: ids(1, 24) },
        });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
        expect(runs.map(run => run.operation).sort()).toEqual(['followers_coregent_s0', 'following_s0', 'profile_s0']);
        expect(reject).not.toHaveBeenCalled();
    });

    it('waits on a third read still running without ending the first list', async () => {
        const { deps, reject, calls } = setup({
            following: ids(101, 30), subscription: { status: 'preparing' },
            earlier: { followers: ids(1, 25) }, official: { followers: ids(1, 25) },
        });
        const run = deps.run;
        deps.run = async request => {
            if (request.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID) throw new CherryDeferError('provider_pending', { delaySeconds: 30, countAttempt: false });
            return run(request);
        };
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'deferred', code: 'provider_pending' });
        expect(reject.mock.calls).toEqual([['followers-official', 'incomplete']]);
        expect(calls.at(-1)).toMatchObject({ name: 'cherry_defer_check', params: { p_terminal: false } });
    });

    it('buys an official read again rather than dropping it when it cannot be read back', async () => {
        const unreadable = async (attempts: number) => {
            const { deps, runs } = setup({
                following: ids(101, 30), subscription: { status: 'preparing' },
                earlier: { followers: ids(1, 20) }, official: { followers: ids(25, 3) }, coregent: { followers: ids(1, 24) },
            });
            const shortRun = deps.shortRun;
            deps.shortRun = async (owner, op, deadline) => {
                if (op.includes('_official_')) throw new CherryDeferError('short_run_unreadable', { delaySeconds: 60 });
                return shortRun(owner, op, deadline);
            };
            const outcome = await processCherryCheck({ ...check('baseline'), attempts }, NOW + 500_000, deps);
            return [outcome, runs.filter(run => run.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID).length];
        };
        expect(await unreadable(2)).toEqual([{ outcome: 'deferred', code: 'short_run_unreadable' }, 0]);
        expect(await unreadable(3)).toEqual([{ outcome: 'done' }, 1]);
    });

    it('leaves a first list to the operator when even all three reads together hold under 93%', async () => {
        const { deps, calls, reject } = setup({
            following: ids(101, 30), subscription: { status: 'preparing' },
            earlier: { followers: ids(1, 26) }, official: { followers: ids(1, 26) }, coregent: { followers: ids(1, 26) },
        });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'failed', code: 'list_incomplete' });
        expect(reject.mock.calls).toEqual([['followers-official', 'incomplete'], ['followers-coregent', 'incomplete']]);
        expect(calls.at(-1)).toMatchObject({ name: 'cherry_defer_check', params: { p_terminal: true, p_error: 'list_incomplete' } });
    });

    it('waits a few tries for an unreadable first read, then judges the second read on its own', async () => {
        const unreadable = async (attempts: number) => {
            const { deps, runs } = setup({ following: ids(101, 30), subscription: { status: 'preparing' }, official: { followers: ids(1, 29) } });
            deps.shortRun = async (_owner, op) => {
                if (op === 'followers_s0') throw new CherryDeferError('short_run_unreadable', { delaySeconds: 60 });
                return null;
            };
            const outcome = await processCherryCheck({ ...check('baseline'), attempts }, NOW + 500_000, deps);
            return [outcome, runs.some(run => run.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID)];
        };
        expect(await unreadable(2)).toEqual([{ outcome: 'deferred', code: 'short_run_unreadable' }, false]);
        expect(await unreadable(3)).toEqual([{ outcome: 'done' }, true]);
    });

    it('reads a short daily list once more with coregent and judges the two reads together at 95%', async () => {
        // 31 followers: the first read held 28 (90%); coregent 28 too, with the two the first missed: 30 together (96.8%).
        const { deps, runs, calls } = setup({
            profile: profileRow({ followersCount: 31, followsCount: 29 }), following: ids(101, 29),
            relations: stored(ids(1, 30), ids(101, 30)),
            earlier: { followers: ids(1, 28) }, coregent: { followers: [...ids(3, 26), 29, 30] }, official: { followers: ids(1, 31) },
        });
        expect(await processCherryCheck(check('daily'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
        expect(runs.map(run => run.operation)).toEqual(['profile_s0', 'followers_coregent_s0', 'following_s0']);
        expect(runs[1]).toMatchObject({
            actorId: APIFY_COREGENT_FOLLOWING_ACTOR_ID, slot: 'secondary', items: 42, memoryMbytes: 1024,
            input: { profiles: ['target'], relationshipType: 'FOLLOWERS', maxFollowersPerProfile: 41 },
            estimatedUsdPerItem: 0.001, estimatedUsdPerRun: 0.005,
        });
        expect(runs.some(run => run.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID)).toBe(false);
        expect(payload(calls)).toMatchObject({ followers: { count: 31, gap: 1 } });
    });

    it('reads the retry of a short daily list against the first try\'s counts, and any other try against fresh ones', async () => {
        const reuse = async (error_code: string | null, short: boolean, kind: CherryCheck['kind'] = 'daily') => {
            const { deps, runs } = setup({ ...(short ? { earlier: { followers: ids(1, 28) } } : {}) });
            await processCherryCheck({ ...check(kind), attempts: 2, error_code }, NOW + 500_000, deps);
            return runs[0].reuseSeconds;
        };
        // Whatever delayed the retry since (its second read still running, say), the ledger's short read decides.
        expect(await reuse('list_incomplete', true)).toBe(72_000);
        expect(await reuse('provider_pending', true)).toBe(72_000);
        expect([await reuse('target_private', false), await reuse(null, false), await reuse('list_incomplete', true, 'baseline')])
            .toEqual([2700, 2700, 2700]);
    });

    it('reads a short list once more an hour later, then leaves it to the next day', async () => {
        const defer = async (followers: number, retry?: { earlier: number; coregent: number }, failure_streak = 0) => {
            const { deps, calls } = setup({
                profile: profileRow({ followersCount: 100, followsCount: 31 }), followers: ids(1, followers), following: ids(1, 31),
                subscription: { failure_streak },
                ...(retry ? { earlier: { followers: ids(1, retry.earlier) }, coregent: { followers: ids(1, retry.coregent) } } : {}),
            });
            await processCherryCheck(check('daily'), NOW + 500_000, deps);
            const last = calls.at(-1)!;
            return last.name === 'cherry_defer_check' ? [last.params.p_delay_seconds, last.params.p_terminal] : 'applied';
        };
        expect(await defer(94)).toEqual([3600, false]);
        // Bad days before change nothing: the retry is the same one.
        expect(await defer(80, undefined, 3)).toEqual([3600, false]);
        expect(await defer(95)).toBe('applied');
        expect(await defer(0, { earlier: 94, coregent: 90 })).toEqual([0, true]);
        expect(await defer(0, { earlier: 94, coregent: 95 })).toBe('applied');
        // A short list may miss three accounts once a retry agrees.
        expect(await defer(0, { earlier: 90, coregent: 97 })).toBe('applied');
    });

    it('drops an unusable profile run so the next try buys a new one', async () => {
        const { deps, reject, calls } = setup({ profile: null });
        await processCherryCheck(check('daily'), NOW + 500_000, deps);
        expect(reject).toHaveBeenCalledWith('p', 'profile_unusable');
        expect(calls.at(-1)?.params.p_error).toBe('profile_unavailable');
    });

    it('keeps counting a list that has failed for longer than a month', async () => {
        const { deps, runs } = setup({ profile: profileRow({ followersCount: 31, followsCount: 29 }), rowsUsed: 6000,
            subscription: { items_period_start: '2026-10-01T00:00:00.000Z' } });
        const since: string[] = [];
        deps.rowsUsed = async (_id, from) => { since.push(from); return 6000; };
        await processCherryCheck(check('daily'), NOW + 500_000, deps);
        expect(runs.map(run => run.operation)).toEqual(['profile_s0']);
        expect(Date.parse(since[0])).toBe(NOW - 30 * 86_400_000);
    });

    it('uses fresh paid runs when an operator asks again', async () => {
        const { deps, runs } = setup({});
        await processCherryCheck({ ...check('daily'), series: 2 }, NOW + 500_000, deps);
        expect(runs[0].operation).toBe('profile_s2');
    });

    it('stops a reported target before buying anything, and holds its subscription', async () => {
        const { deps, runs, calls } = setup({ suspended: true });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'deferred', code: 'target_reported' });
        expect(runs).toHaveLength(0);
        expect(calls.map(call => call.name)).toEqual(['cherry_hold_reported_subscription', 'cherry_defer_check']);
        expect(calls[0].params).toEqual({ p_subscription: 'sub' });
        expect(calls[1].params).toMatchObject({ p_error: 'target_reported', p_terminal: false, p_count_attempt: false });
    });

    it('treats private, missing, replaced and unreadable targets differently', async () => {
        const cases: [Record<string, unknown> | null, string, string | undefined][] = [
            [profileRow({ private: true }), 'cherry_mark_unavailable', 'private'],
            [{ username: 'target', error: 'not_found' }, 'cherry_mark_unavailable', 'not_found'],
            [null, 'cherry_defer_check', undefined],
            [profileRow({ id: '777' }), 'cherry_mark_unavailable', 'not_found'],
            [profileRow({ followersCount: 2300, followsCount: 201 }), 'cherry_mark_unavailable', 'too_large'],
        ];
        for (const [profile, name, code] of cases) {
            const { deps, calls } = setup({ profile });
            await processCherryCheck(check('daily'), NOW + 500_000, deps);
            expect(calls.at(-1)?.name).toBe(name);
            if (code) expect(calls.at(-1)?.params.p_code).toBe(code);
        }
    });

    it('looks at a target that looked private again on another account than the read that marked it', async () => {
        const marked = (minutesAgo: number) => ({ unavailable_code: 'private' as const, unavailable_since: new Date(NOW - minutesAgo * 60_000).toISOString() });
        const look = async (options: Parameters<typeof setup>[0]) => {
            const { deps, runs, calls, marks } = setup({ profile: profileRow({ private: true }), ...options });
            await processCherryCheck(check('daily'), NOW + 500_000, deps);
            return { slot: runs[0]?.slot, reuse: runs[0]?.reuseSeconds, last: calls.at(-1), marks };
        };
        // The first look: any free account, an earlier run of the last 45 minutes reused as usual, no lookup.
        expect(await look({ profileSlots: ['tertiary', 'nonary'], markedBy: ['tertiary'] })).toMatchObject({
            slot: 'tertiary', reuse: 45 * 60, marks: [], last: { name: 'cherry_mark_unavailable', params: { p_code: 'private' } },
        });
        // The second look, an hour on: never the marking read's account, found by the subscription and the mark's time.
        expect(await look({ subscription: marked(60), profileSlots: ['tertiary', 'nonary'], markedBy: ['tertiary'] })).toMatchObject({
            slot: 'nonary', reuse: 45 * 60, last: { name: 'cherry_mark_unavailable' },
            marks: [{ subscriptionId: 'sub', before: new Date(NOW - 60 * 60_000).toISOString() }],
        });
        // Sooner than 45 minutes on, only runs after the mark may be reused: never the marking read itself.
        expect(await look({ subscription: marked(20), profileSlots: ['nonary'], markedBy: ['tertiary'] })).toMatchObject({ slot: 'nonary', reuse: 19 * 60 });
        expect(await look({ subscription: marked(60), profileSlots: ['tertiary'], markedBy: ['tertiary'] })).toMatchObject({ slot: 'secondary' });
        // A mark read on secondary with no free account left reads on secondary again rather than hold the subscription.
        expect(await look({ subscription: marked(60), profileSlots: [], markedBy: ['secondary'] }))
            .toMatchObject({ slot: 'secondary', last: { name: 'cherry_mark_unavailable' } });
        expect(await look({ subscription: marked(60), profileSlots: ['nonary'], markedBy: ['secondary'] })).toMatchObject({ slot: 'nonary' });
        // A short list's retry read the target after the mark: its own reuse rule, no second look.
        expect(await look({ subscription: marked(60), earlier: { followers: ids(1, 20) }, markedBy: ['tertiary'] }))
            .toMatchObject({ slot: 'tertiary', reuse: 20 * 3600, marks: [] });
    });

    it('keeps an account registered under the 2,000 limit that grew, reading each list up to 2,500', async () => {
        const { deps, calls, runs } = setup({
            profile: profileRow({ followersCount: 2495, followsCount: 5 }), followers: ids(1, 2495), following: ids(5001, 5),
            subscription: { status: 'preparing' },
        });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, deps)).toEqual({ outcome: 'done' });
        expect(runs.map(run => [run.operation, run.items])).toEqual([['profile_s0', 2], ['followers_s0', 2500], ['following_s0', 25]]);
        expect(calls.map(call => call.name)).toEqual(['cherry_apply_check']);
    });
});

describe('cherry list build', () => {
    it('follows the paid analysis build unless the worker pins another', () => {
        // 0.0.71 was deleted by the provider and every list start was refused with 403 (2026-12-08).
        expect(relationshipBuild({})).toBe(DEFAULT_APIFY_RELATIONSHIP_BUILD);
        expect(relationshipBuild({ APIFY_RELATIONSHIP_BUILD: '0.0.99' })).toBe('0.0.99');
        expect(relationshipBuild({ APIFY_RELATIONSHIP_BUILD: 'latest' })).toBe(DEFAULT_APIFY_RELATIONSHIP_BUILD);
    });
});

describe('cherry provider rows', () => {
    it('keeps stable ids and provider order, and refuses rows for another account', () => {
        expect(parseRelationshipRows([listRow('Followers', 3), listRow('Followers', 1), listRow('Followers', 3)], 'target', 'followers').map(row => row.id)).toEqual(['3', '1']);
        expect(() => parseRelationshipRows([listRow('Following', 1)], 'target', 'followers')).toThrow('CHERRY_RELATIONSHIP_MISMATCH');
        expect(() => parseRelationshipRows([{ ...listRow('Followers', 1), id: null }], 'target', 'followers')).toThrow('CHERRY_RELATIONSHIP_SCHEMA');
    });

    it('keeps Instagram picture links, keyed by the picture file, for the report pictures', async () => {
        const picture = (file: string) => `https://scontent-ssn1-1.cdninstagram.com/v/t51.2885-19/${file}?oe=6A000000&_nc_ht=x`;
        const accounts = parseRelationshipRows([
            { ...listRow('Followers', 1), profile_pic_url: picture('111_n.jpg') }, { ...listRow('Followers', 2), profile_pic_url: 'https://evil.example/a.jpg' },
            listRow('Followers', 3),
        ], 'target', 'followers');
        expect(accounts.map(account => account.pictureUrl ?? null)).toEqual([picture('111_n.jpg'), 'https://evil.example/a.jpg', null]);
        const [profile] = [...parseProfileRows([profileRow({ profilePicUrl: picture('900_n.jpg') })], ['target']).values()]
            .map(result => result.status === 'found' ? result.profile : null);
        expect(cherryAvatarSources(profile!, [accounts])).toEqual([
            { id: '9001', url: picture('900_n.jpg'), anchor: '900_n.jpg', expires_at: new Date(0x6A000000 * 1000).toISOString() },
            { id: '1', url: picture('111_n.jpg'), anchor: '111_n.jpg', expires_at: new Date(0x6A000000 * 1000).toISOString() },
        ]);

        // A check records them only after its lists are applied, and a failure there leaves the check done.
        const { deps, calls } = setup({ profile: profileRow({ profilePicUrl: picture('900_n.jpg') }), followers: ids(1, 30), following: ids(1, 30), subscription: { status: 'preparing' } });
        const noteAvatars = vi.fn(async () => { expect(calls.map(call => call.name)).toEqual(['cherry_apply_check']); throw new Error('down'); });
        expect(await processCherryCheck(check('baseline'), NOW + 500_000, { ...deps, noteAvatars })).toEqual({ outcome: 'done' });
        expect(noteAvatars).toHaveBeenCalledWith('sub', [expect.objectContaining({ id: '9001', anchor: '900_n.jpg' })]);
    });

    it('keeps every picture of a carousel in order, and one picture for any other post', () => {
        const url = (name: string) => `https://scontent.cdninstagram.com/${name}.jpg`;
        const [profile] = [...parseProfileRows([profileRow({ latestPosts: [
            { id: '1', shortCode: 'A', type: 'Sidecar', displayUrl: url('a1'), images: [url('a1'), url('a2'), 'http://insecure/a3.jpg', url('a4')] },
            { id: '2', shortCode: 'B', type: 'Image', displayUrl: url('b1'), images: [] },
            // Children stand in when the list itself is missing.
            { id: '3', shortCode: 'C', type: 'Sidecar', displayUrl: url('c1'), childPosts: [{ displayUrl: url('c1') }, { displayUrl: url('c2') }, null] },
        ] })], ['target']).values()].map(result => result.status === 'found' ? result.profile : null);
        expect(profile!.posts.map(post => [post.imageUrl, post.imageUrls])).toEqual([
            [url('a1'), [url('a1'), url('a2'), url('a4')]], [url('b1'), [url('b1')]], [url('c1'), [url('c1'), url('c2')]],
        ]);
    });

    it('never reports a missing row as a missing account', () => {
        const rows = parseProfileRows([profileRow({ username: 'a' }), { username: 'b', errorCode: 'NOT_FOUND' }], ['a', 'b', 'c']);
        expect([rows.get('a')?.status, rows.get('b')?.status, rows.get('c')?.status]).toEqual(['found', 'not_found', 'unavailable']);
    });

    it('accepts an id, an @id, or a profile link', () => {
        expect(['Some.User', '@some_user ', 'https://www.instagram.com/some_user/?hl=ko', 'instagram.com/p/abc', 'not ok', ''].map(normalizeTargetUsername))
            .toEqual(['some.user', 'some_user', 'some_user', null, null, null]);
    });
});

describe('cherry paid runs', () => {
    const request: CherryRunRequest = {
        ownerKey: 'check:33333333-3333-4333-8333-333333333333', operation: 'followers_s0', subscriptionId: null, slot: 'secondary',
        actorId: 'actor', input: {}, items: 100, maxChargeUsd: 0.1, estimatedUsdPerItem: 0.0007, timeoutSecs: 900,
        deadlineAtMs: Date.now() + 300_000, reuseSeconds: 3600,
    };
    function runner(reservation: Record<string, unknown>, options: {
        status?: string; statuses?: string[]; start?: () => Promise<{ id: string }>; pages?: unknown[][];
        listItems?: () => Promise<unknown>;
    } = {}) {
        const updates: Record<string, unknown>[] = [];
        const start = vi.fn(options.start ?? (async () => ({ id: 'run1234567' })));
        const rows = options.pages ?? [[{ a: 1 }, { a: 2 }]];
        const statuses = [...(options.statuses ?? [])];
        const waitForFinish = vi.fn(async () => ({
            id: 'run1234567', status: statuses.shift() ?? options.status ?? 'SUCCEEDED', defaultDatasetId: 'ds',
        }));
        const listItems = vi.fn(options.listItems ?? (async () => ({ items: rows[0], total: rows[0].length, offset: 0, count: rows[0].length })));
        const deps: CherryRunDeps = {
            reserve: async () => ({ id: 'ledger', slot: 'secondary', maxChargeUsd: 0.1, attempt: 1, ...reservation }) as never,
            update: async (_id, patch) => { updates.push(patch); },
            sleep: async () => undefined,
            client: () => ({
                actor: () => ({ start }),
                run: () => ({ waitForFinish }),
                dataset: () => ({ listItems }),
            }) as never,
        };
        return { deps, updates, start, waitForFinish, listItems };
    }

    it('records the run before waiting and its result after', async () => {
        const { deps, updates } = runner({ outcome: 'reserved' });
        const result = await runCherryActor(request, deps);
        expect(result.rows).toHaveLength(2);
        expect(updates.map(update => update.status)).toEqual(['started', 'succeeded']);
    });

    it('resumes the recorded run without a second start', async () => {
        const { deps, start } = runner({ outcome: 'resume', runId: 'run1234567', status: 'started' });
        await runCherryActor(request, deps);
        expect(start).not.toHaveBeenCalled();
    });

    it('does not refresh the age of a finished run it reads again', async () => {
        const { deps, updates } = runner({ outcome: 'resume', runId: 'run1234567', status: 'succeeded' });
        await runCherryActor(request, deps);
        expect(updates).toEqual([]);
    });

    it('waits for a running actor, and records an unknown start for an operator', async () => {
        const pending = runner({ outcome: 'reserved' }, { status: 'RUNNING' });
        await expect(runCherryActor(request, pending.deps)).rejects.toMatchObject({ code: 'provider_pending' });
        expect(pending.updates.map(update => update.status)).toEqual(['started']);
        const unknown = runner({ outcome: 'reserved' }, { start: async () => { throw new Error('socket hang up'); } });
        await expect(runCherryActor(request, unknown.deps)).rejects.toBeInstanceOf(CherryDeferError);
        expect(unknown.updates.map(update => update.status)).toEqual(['ambiguous']);
    });

    it('waits on a lookup\'s own run until it ends, and only a lookup does', async () => {
        const lookup = { ...request, timeoutSecs: 60, deadlineAtMs: Date.now() + 120_000, waitUntilDeadline: true };
        const stuck = runner({ outcome: 'reserved' }, { statuses: ['RUNNING', 'TIMING-OUT', 'TIMED-OUT'] });
        await expect(runCherryActor(lookup, stuck.deps)).rejects.toMatchObject({ code: 'provider_run_failed' });
        expect(stuck.start).toHaveBeenCalledTimes(1);
        expect(stuck.waitForFinish).toHaveBeenCalledTimes(3);
        expect(stuck.updates.map(update => update.status)).toEqual(['started', 'failed']);
        const endless = runner({ outcome: 'reserved' }, { status: 'RUNNING' });
        await expect(runCherryActor(lookup, endless.deps)).rejects.toMatchObject({ code: 'provider_pending' });
        expect(endless.waitForFinish).toHaveBeenCalledTimes(4);
        expect(endless.start).toHaveBeenCalledTimes(1);
        const list = runner({ outcome: 'reserved' }, { statuses: ['RUNNING'] });
        await expect(runCherryActor(request, list.deps)).rejects.toMatchObject({ code: 'provider_pending' });
        expect(list.waitForFinish).toHaveBeenCalledTimes(1);
    });

    it('asks again for a dataset page that does not answer, and leaves a run it cannot read to the next try', async () => {
        vi.useFakeTimers();
        try {
            const deadlineAtMs = Date.now() + 120_000;
            let calls = 0;
            const page = { items: [{ a: 1 }], total: 1, offset: 0, count: 1 };
            const hung = runner({ outcome: 'reserved' }, { listItems: () => (calls++ === 0 ? new Promise(() => undefined) : Promise.resolve(page)) });
            const read = runCherryActor({ ...request, deadlineAtMs }, hung.deps);
            await vi.advanceTimersByTimeAsync(30_000);
            await expect(read).resolves.toMatchObject({ rows: [{ a: 1 }] });
            expect(hung.listItems).toHaveBeenCalledTimes(2);

            const silent = runner({ outcome: 'reserved' }, { listItems: () => new Promise(() => undefined) });
            const never = runCherryActor({ ...request, deadlineAtMs: Date.now() + 50_000 }, silent.deps);
            const settled = expect(never).rejects.toMatchObject({ code: 'dataset_unsettled', options: { countAttempt: false } });
            await vi.advanceTimersByTimeAsync(50_000);
            await settled;
            // Still recorded as started, so the next try resumes the finished run instead of buying it again.
            expect(silent.updates.map(update => update.status)).toEqual(['started']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not start without budget or capacity', async () => {
        for (const outcome of ['budget', 'capacity', 'ambiguous']) {
            const { deps, start } = runner({ outcome });
            await expect(runCherryActor(request, deps)).rejects.toMatchObject({ code: `provider_${outcome}` });
            expect(start).not.toHaveBeenCalled();
        }
    });
});

describe('Apify account for profile reads', () => {
    const SLOTS = ['primary', 'secondary', 'tertiary', 'quaternary', 'quinary', 'senary', 'septenary', 'octonary', 'nonary', 'tenth'] as const;
    const env = Object.fromEntries([
        ...SLOTS.map(slot => [`APIFY_${slot.toUpperCase()}_API_TOKEN`, 'token']),
        ['PREFLIGHT_APIFY_API_TOKEN_SLOTS', 'primary,tertiary,quaternary,quinary,senary,septenary,octonary,nonary,tenth'],
    ]);
    const row = (credentialSlot: (typeof SLOTS)[number], overrides: Record<string, unknown> = {}) => ({
        credentialSlot, workloadRole: credentialSlot === 'secondary' ? 'paid' : 'free', healthState: 'healthy',
        manuallyExcluded: false, effectiveRemainingUsd: 1, ...overrides,
    }) as never;

    it('never picks the paid account, nor a free one that is excluded, unhealthy, spent or without a token; most credit first', () => {
        const inventory = [
            row('primary', { effectiveRemainingUsd: 0.4 }), row('secondary', { workloadRole: 'free', effectiveRemainingUsd: 50 }),
            row('tertiary', { manuallyExcluded: true, effectiveRemainingUsd: 9 }), row('quaternary', { healthState: 'degraded', effectiveRemainingUsd: 9 }),
            row('quinary', { effectiveRemainingUsd: 0.01 }), row('senary', { effectiveRemainingUsd: 2.5 }), row('tenth', { effectiveRemainingUsd: 9 }),
        ];
        expect(eligibleFreeSlots(inventory, { ...env, APIFY_TENTH_API_TOKEN: '' })).toEqual(['senary', 'primary']);
    });

    it('orders the free accounts at random so a surge is spread, the fallback included', async () => {
        const loadInventory = async () => [row('octonary', { effectiveRemainingUsd: 4.5 }), row('nonary', { effectiveRemainingUsd: 3 }), row('septenary', { effectiveRemainingUsd: 1 })];
        expect(await cherryProfileSlots({ loadInventory, env, random: () => 0 })).toEqual(['octonary', 'nonary', 'septenary']);
        expect(await cherryProfileSlots({ loadInventory, env, random: () => 0.5 })).toEqual(['nonary', 'septenary', 'octonary']);
        expect(await cherryProfileSlots({ loadInventory, env, random: () => 0.999 })).toEqual(['septenary', 'nonary', 'octonary']);
        // Every account is reachable as the first choice, about equally often.
        const firsts = new Set(await Promise.all([0, 0.34, 0.67].map(value => cherryProfileSlots({ loadInventory, env, random: () => value }).then(slots => slots[0]))));
        expect(firsts).toEqual(new Set(['octonary', 'nonary', 'septenary']));
    });

    it('returns no free account (secondary) when none is usable or the balances cannot be read', async () => {
        expect(await cherryProfileSlots({ loadInventory: async () => { throw new Error('down'); }, env })).toEqual([]);
        expect(await cherryProfileSlots({ loadInventory: async () => SLOTS.map(slot => row(slot, { effectiveRemainingUsd: 0 })), env })).toEqual([]);
    });

    it('runs the read again on secondary only when the free account surely bought nothing', async () => {
        const request = { ownerKey: 'target:x', operation: 'profile', subscriptionId: null, usernames: ['maru'], deadlineAtMs: NOW + 120_000 };
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const attempt = async (code: string, providerStatus?: number) => {
            const runs: string[] = [];
            const run = async (request: CherryRunRequest) => {
                runs.push(request.slot);
                if (request.slot !== 'secondary') throw new CherryDeferError(code, { delaySeconds: 300, providerStatus });
                return { ledgerId: 'l2', attempt: 2, rows: [] };
            };
            const outcome = await collectCherryProfilesWithFallback(request, { run, profileSlots: async () => ['quaternary'] })
                .then(() => 'secondary', (error: CherryDeferError) => error.code);
            return { outcome, runs };
        };
        // Out of credit, unauthorized or forbidden, and a run that ended without data, move to secondary.
        for (const status of [401, 402, 403]) expect(await attempt('provider_rejected', status)).toEqual({ outcome: 'secondary', runs: ['quaternary', 'secondary'] });
        expect(await attempt('provider_run_failed')).toEqual({ outcome: 'secondary', runs: ['quaternary', 'secondary'] });
        // A start that may have happened, a server error, a run still going: never bought twice.
        expect(await attempt('provider_start_failed')).toEqual({ outcome: 'provider_start_failed', runs: ['quaternary'] });
        expect(await attempt('provider_rejected', 500)).toEqual({ outcome: 'provider_rejected', runs: ['quaternary'] });
        expect(await attempt('provider_pending')).toEqual({ outcome: 'provider_pending', runs: ['quaternary'] });
        expect(warn).toHaveBeenCalledWith('[cherry] profile read refused by a free account', expect.objectContaining({ reason: 'provider_rejected', status: 402 }));
    });

    it('tries one other free account before secondary on a first refused start, and never a third', async () => {
        const request = { ownerKey: 'target:x', operation: 'profile', subscriptionId: null, usernames: ['maru'], deadlineAtMs: NOW + 120_000 };
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        // `refusedBefore` stands for refusals already in the ledger for this owner and operation.
        const attempt = async (refusing: readonly string[], refusedBefore = 0, code = 'provider_rejected') => {
            const runs: string[] = [];
            let refusals = refusedBefore;
            const run = async (request: CherryRunRequest) => {
                runs.push(request.slot);
                if (refusing.includes(request.slot)) {
                    refusals += 1;
                    throw new CherryDeferError(code, { delaySeconds: 600, providerStatus: 402, attempt: refusals });
                }
                return { ledgerId: 'l', attempt: refusals + 1, rows: [] };
            };
            await collectCherryProfilesWithFallback(request, { run, profileSlots: async () => ['nonary', 'octonary', 'septenary'] });
            return runs;
        };
        expect(await attempt([])).toEqual(['nonary']);
        expect(await attempt(['nonary'])).toEqual(['nonary', 'octonary']);
        expect(await attempt(['nonary', 'octonary'])).toEqual(['nonary', 'octonary', 'secondary']);
        // A read refused before keeps its remaining refusals: straight to secondary after the first free one.
        expect(await attempt(['nonary'], 1)).toEqual(['nonary', 'secondary']);
        // A run that failed after waiting leaves no time for a second free run.
        expect(await attempt(['nonary'], 0, 'provider_run_failed')).toEqual(['nonary', 'secondary']);
        // A refusal by the second free account that bought something stays a deferral, never a third account.
        const runs: string[] = [];
        const run = async (request: CherryRunRequest) => {
            runs.push(request.slot);
            if (request.slot === 'nonary') throw new CherryDeferError('provider_rejected', { delaySeconds: 600, providerStatus: 402, attempt: 1 });
            throw new CherryDeferError('provider_pending', { delaySeconds: 30, countAttempt: false });
        };
        await expect(collectCherryProfilesWithFallback(request, { run, profileSlots: async () => ['nonary', 'octonary', 'septenary'] }))
            .rejects.toMatchObject({ code: 'provider_pending' });
        expect(runs).toEqual(['nonary', 'octonary']);
    });

    it('goes straight to secondary when no free account is usable', async () => {
        const runs: string[] = [];
        const run = async (request: CherryRunRequest) => {
            runs.push(request.slot);
            return { ledgerId: 'l', attempt: 1, rows: [] };
        };
        await collectCherryProfilesWithFallback({ ownerKey: 'target:x', operation: 'profile', subscriptionId: null, usernames: ['maru'], deadlineAtMs: NOW + 120_000 },
            { run, profileSlots: async () => [] });
        expect(runs).toEqual(['secondary']);
    });

    it('passes a lookup\'s short run limit to both accounts', async () => {
        const seen: Partial<CherryRunRequest>[] = [];
        const run = async (request: CherryRunRequest) => {
            seen.push({ slot: request.slot, timeoutSecs: request.timeoutSecs, waitUntilDeadline: request.waitUntilDeadline });
            if (request.slot !== 'secondary') throw new CherryDeferError('provider_run_failed', { delaySeconds: 300 });
            return { ledgerId: 'l2', attempt: 2, rows: [] };
        };
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await collectCherryProfilesWithFallback({
            ownerKey: 'target:x', operation: 'profile', subscriptionId: null, usernames: ['maru'], deadlineAtMs: NOW + 120_000,
            timeoutSecs: 60, waitUntilDeadline: true,
        }, { run, profileSlots: async () => ['quaternary'] });
        expect(seen).toEqual([
            { slot: 'quaternary', timeoutSecs: 60, waitUntilDeadline: true }, { slot: 'secondary', timeoutSecs: 60, waitUntilDeadline: true },
        ]);
    });
});

describe('an operator\'s signed-in read', () => {
    const accounts = (list: number[]): CherryListAccount[] => list.map(id => ({ id: String(id), username: `u${id}`, fullName: null, isPrivate: false, isVerified: false }));
    const profile = { id: '9001', username: 'target', fullName: null, biography: '', followersCount: 31, followingCount: 29, postsCount: 1,
        isPrivate: false, isVerified: false, profilePicUrl: null, posts: [] };
    const lists = new Map<CherryDirection, CherryListAccount[]>([['followers', accounts([...ids(1, 30), 99])], ['following', accounts([99, ...ids(101, 28)])]]);

    it('is judged like a daily check\'s own lists and saved without buying or charging rows', async () => {
        const { deps, runs, calls } = setup({ relations: stored(ids(1, 30), [99, ...ids(101, 29)]) });
        const subscription = await deps.loadSubscription('sub');
        const diff = await diffCherryOperatorLists('daily', subscription!, profile, lists, deps);
        expect(diff.events).toMatchObject([{ id: '99', kind: 'new', certainty: 'confirmed' }]);
        await applyCherryOperatorLists(check('daily'), diff, profile, lists, deps);
        expect(runs).toEqual([]);
        expect(payload(calls)).toMatchObject({
            items: 0, followers: { count: 31, gap: 0 }, following: { count: 29, gap: 0 },
            result: { read: ['followers', 'following'], source: 'operator_logged_in_read', new: 1 },
        });
    });

    it('makes a first list from both reads as they are', async () => {
        const { deps } = setup({});
        const diff = await diffCherryOperatorLists('baseline', (await deps.loadSubscription('sub'))!, profile, lists, deps);
        expect(diff).toMatchObject({ mutuals: 1, events: [] });
    });
});

describe('an operator\'s signed-in daily read with a gap', () => {
    it('keeps unseen accounts it cannot tell new from missed as supplements, so no doubtful mutual reaches the member', async () => {
        // 5 followers were missing from the last list and the count grew by 1: six unseen followers are only 'possible'.
        const { deps } = setup({
            subscription: { followers_gap: 5 }, relations: stored(ids(1, 25), [26, 99, ...ids(101, 28)]),
        });
        const accounts = (list: number[]) => list.map(id => ({ id: String(id), username: `u${id}`, fullName: null, isPrivate: false, isVerified: false }));
        const profile = { id: '9001', username: 'target', fullName: null, biography: '', followersCount: 31, followingCount: 30, postsCount: 1,
            isPrivate: false, isVerified: false, profilePicUrl: null, posts: [] };
        const lists = new Map<CherryDirection, CherryListAccount[]>([
            ['followers', accounts([...ids(1, 30), 99])], ['following', accounts([26, 99, ...ids(101, 28)])],
        ]);
        const diff = await diffCherryOperatorLists('daily', (await deps.loadSubscription('sub'))!, profile, lists, deps);
        expect(diff.events.map(event => [event.id, event.kind])).toEqual([['26', 'supplement'], ['99', 'supplement']]);
        expect(diff.changed.filter(row => row.followerNew || row.followingNew)).toEqual([]);
        expect(diff.mutuals).toBe(2);
    });
});
