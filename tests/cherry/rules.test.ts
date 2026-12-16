import { describe, expect, it } from 'vitest';
import {
    canCollect, CHERRY_LIST_COVERAGE, classifyUnseen, countsSuggestMutual, diffBaseline, diffObservations, listGap, replayCounts,
    type CherryCountRecord, type CherryDirection, type CherryListAccount, type CherryObservation, type CherryRelation,
} from '@/lib/services/cherry/detection';
import { planPricing } from '@/lib/services/cherry/offers';

const NOW = Date.parse('2026-12-10T00:00:00Z');
const DAY = 86_400_000;
const account = (id: string): CherryListAccount => ({ id, username: `u${id}`, fullName: null, isPrivate: false, isVerified: false });
const stored = (followers: string[], following: string[]) => new Map<string, CherryRelation>(
    diffBaseline(followers.map(account), following.map(account)).changed.map(row => [row.id, row]),
);
const observe = (direction: 'followers' | 'following', list: string[], declaredCount: number, previousCount: number, previousGap = 0): CherryObservation =>
    ({ direction, accounts: list.map(account), declaredCount, previousCount, previousGap });
const merge = (relations: Map<string, CherryRelation>, changed: CherryRelation[]) =>
    new Map([...relations, ...changed.map(row => [row.id, row] as const)]);

describe('cherry detection', () => {
    it('counts the first mutual list without announcing it', () => {
        expect(diffBaseline(['1', '2'].map(account), ['2', '3'].map(account))).toMatchObject({ events: [], mutuals: 1 });
    });

    it('announces a follow-back wherever it appears in the list', () => {
        const diff = diffObservations(stored(['1', '2', '3'], ['9', '8']), [observe('followers', ['2', '1', '9', '3'], 4, 3)], NOW);
        expect(diff.events).toMatchObject([{ id: '9', kind: 'new', certainty: 'confirmed' }]);
        expect(diff.mutuals).toBe(1);
    });

    it('stays quiet about an account an earlier list had left out', () => {
        const diff = diffObservations(stored(['1', '2', '3'], ['9']), [observe('followers', ['9', '1', '2', '3'], 4, 4, 1)], NOW);
        expect(diff.events).toMatchObject([{ id: '9', kind: 'supplement' }]);
    });

    it('marks an announcement as possible when a left-out account could explain part of it', () => {
        const relations = stored(['1', '2', '3'], ['8', '9']);
        const one = diffObservations(relations, [observe('followers', ['1', '2', '3', '9'], 5, 4, 1)], NOW);
        expect(one.events).toMatchObject([{ id: '9', kind: 'new', certainty: 'confirmed' }]);
        const both = diffObservations(relations, [observe('followers', ['1', '2', '3', '8', '9'], 5, 4, 1)], NOW);
        expect(both.events.map(event => [event.id, event.certainty])).toEqual([['8', 'possible'], ['9', 'possible']]);
        expect(classifyUnseen(3, observe('followers', [], 4, 4, 1))).toBe('possible');
    });

    it('announces a left-out side when the other side was seen as new after the first list', () => {
        const relations = stored(['1', '2', '3'], ['5', '6']);
        const first = diffObservations(relations, [observe('following', ['9', '5', '6'], 3, 2)], NOW);
        expect(first.events).toEqual([]);
        const second = diffObservations(merge(relations, first.changed), [observe('followers', ['1', '2', '3', '9'], 4, 4, 1)], NOW);
        expect(second.events).toMatchObject([{ id: '9', kind: 'new', certainty: 'possible' }]);
    });

    it('announces both sides appearing on the same day once', () => {
        const diff = diffObservations(stored(['1', '2'], ['4', '5']), [
            observe('followers', ['9', '1', '2'], 3, 2), observe('following', ['9', '4', '5'], 3, 2),
        ], NOW);
        expect(diff.events.map(event => event.id)).toEqual(['9']);
    });

    it('never announces a mutual that only disappeared from a list for a while', () => {
        let relations = stored(['1', '2', '3', '4'], ['4']);
        const gone = diffObservations(relations, [observe('followers', ['1', '2', '3'], 3, 4)], NOW);
        expect(gone).toMatchObject({ mutuals: 1, events: [], changed: [{ id: '4', follower: true, followerMisses: 1 }] });
        relations = merge(relations, gone.changed);
        const again = diffObservations(relations, [observe('followers', ['1', '2', '3'], 3, 3)], NOW + 5 * DAY);
        expect(again.changed).toMatchObject([{ id: '4', follower: true, followerMisses: 2 }]);
        relations = merge(relations, again.changed);
        const back = diffObservations(relations, [observe('followers', ['4', '1', '2', '3'], 4, 3)], NOW + 6 * DAY);
        expect(back.events).toEqual([]);
        expect(back.changed).toMatchObject([{ id: '4', followerMisses: 0, followerMissingSince: null }]);
    });

    it('announces a return only after two lists and two weeks without the account', () => {
        let relations = stored(['1', '2', '3', '4'], ['4']);
        relations = merge(relations, diffObservations(relations, [observe('followers', ['1', '2', '3'], 3, 4)], NOW).changed);
        const removed = diffObservations(relations, [observe('followers', ['1', '2', '3'], 3, 3)], NOW + 15 * DAY);
        expect(removed).toMatchObject({ mutuals: 0, changed: [{ id: '4', follower: false, following: true }] });
        relations = merge(relations, removed.changed);
        expect(diffObservations(relations, [observe('followers', ['4', '1', '2', '3'], 4, 3)], NOW + 20 * DAY).events)
            .toMatchObject([{ id: '4', kind: 'new' }]);
    });

    it('follows a renamed account by its id', () => {
        const relations = stored(['1'], ['1']);
        const diff = diffObservations(relations, [{ ...observe('followers', [], 1, 1), accounts: [{ ...account('1'), username: 'renamed' }] }], NOW);
        expect(diff.events).toEqual([]);
        expect(diff.changed).toMatchObject([{ id: '1', username: 'renamed' }]);
    });

    it('reads a quiet account at once and paces a busy one within its month', () => {
        const pace = (day: number, used: number, planned: number, listTotal: number) =>
            canCollect({ nowMs: NOW + day * DAY, periodStartMs: NOW, used, planned, monthlyLimit: 6000, listTotal });
        expect(pace(0, 0, 400, 800)).toBe(true);
        expect(pace(1, 1600, 400, 800)).toBe(false);
        expect(pace(3, 1600, 400, 800)).toBe(true);
        expect(pace(30, 5900, 750, 1500)).toBe(false);
    });

    it('takes a list holding 95% of its public count, the same on the first read and the retry', () => {
        expect(CHERRY_LIST_COVERAGE).toBe(0.95);
        expect([listGap(475, 476), listGap(476, 475)]).toEqual([1, 0]);
    });
});

describe('cherry list reading rule', () => {
    const counts = (followers: number, following: number) => ({ followers, following });
    const day = (followers: number, following: number, ...read: CherryDirection[]): CherryCountRecord => ({ followers, following, read });

    it('reads lists only when one count rose and the other moved', () => {
        const low = counts(600, 607);
        expect(countsSuggestMutual(counts(601, 608), low)).toBe(true);
        expect(countsSuggestMutual(counts(601, 605), low)).toBe(true);
        expect(countsSuggestMutual(counts(598, 610), low)).toBe(true);
        // Both fell: only unfollows. One rose while the other stood still: taken as no new mutual.
        expect(countsSuggestMutual(counts(597, 522), low)).toBe(false);
        expect(countsSuggestMutual(counts(601, 607), low)).toBe(false);
        expect(countsSuggestMutual(counts(600, 610), low)).toBe(false);
        expect(countsSuggestMutual(counts(600, 607), low)).toBe(false);
    });

    it('skips a day where both counts fell, and reads the next day that rises from there', () => {
        // Owner's example (2026-12-16): 600/607 → 597/522 reads nothing; 595/525 reads.
        const afterFall = replayCounts([day(600, 607, 'followers', 'following'), day(597, 522)])!;
        expect(afterFall).toEqual({ low: counts(597, 522), pending: [] });
        expect(countsSuggestMutual(counts(595, 525), afterFall.low)).toBe(true);
    });

    it('measures each list from its own last read and keeps a held-back list wanted', () => {
        const replay = replayCounts([
            day(611, 604, 'followers', 'following'),
            day(608, 607, 'followers'),
            day(608, 609),
        ])!;
        // The second day suggested a mutual but only followers were read (the month's rows ran short for following).
        expect(replay).toEqual({ low: counts(608, 604), pending: ['following'] });
        expect(replayCounts([])).toBeNull();
    });

    it('rebuilds a live subscription\'s days the way the new rule would have read them', () => {
        // 2026-12-09..16 of a busy account: the 12-14 change (607/610 after 608/607) is still owed to both lists.
        const replay = replayCounts([
            day(611, 604, 'followers', 'following'), day(611, 607, 'following'), day(609, 606, 'followers', 'following'),
            day(608, 607, 'followers', 'following'), day(608, 608), day(607, 610), day(606, 522), day(606, 525),
        ])!;
        expect(replay).toEqual({ low: counts(606, 522), pending: ['followers', 'following'] });
    });
});

describe('cherry plan pricing', () => {
    it('derives the monthly price, discount from 10,000 won, and daily price shown on the card', () => {
        expect(planPricing(7900, 1)).toEqual({ monthlyKrw: 7900, discountPct: 21, perDayKrw: 260 });
        expect(planPricing(39000, 6)).toEqual({ monthlyKrw: 6500, discountPct: 35, perDayKrw: 214 });
        expect(planPricing(4900, 1)).toEqual({ monthlyKrw: 4900, discountPct: 51, perDayKrw: 161 });
        expect(planPricing(27000, 6)).toEqual({ monthlyKrw: 4500, discountPct: 55, perDayKrw: 148 });
    });
});
