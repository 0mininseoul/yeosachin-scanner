import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { applyCherryOperatorLists, diffCherryOperatorLists } from './checks';
import { coverageRatio, listGap, type CherryDirection, type CherryListAccount } from './detection';
import type { CherryProfile } from './instagram';
import { CHERRY_LOGGED_IN_READ_KIND, CHERRY_LOGGED_IN_READ_VERSION } from './logged-in-read-script';
import { assertNoDatabaseError } from './rpc';
import { isCherryTargetBlocked, loadCherrySubscription, recordCherryAudit, type CherryCheck } from './store';
import { isCherryTargetSuspended } from './target-reports';

/**
 * 로그인 수집 필요's save (owner, 2026-12-18): an operator reads a target's lists signed in to Instagram (see
 * logged-in-read-script.ts) and pastes the result. It replaces the subscription's newest check when that one failed on a
 * cut list, and is judged and saved like that check's own lists: a first list starts the subscription, a daily one
 * reports new mutuals as usual. A preview shows the change first; nothing is saved until the operator confirms.
 */

/** Below this, a signed-in read is read again; its followers come back with repeats (92.9% on 2026-12-18). */
export const CHERRY_LOGGED_IN_READ_COVERAGE = 0.9;
/** A short list misses at most this many accounts in any case (checks.ts' HIDDEN_ALLOWANCE). */
const FEW_HIDDEN = 3;
const MAX_READ_AGE_MS = 6 * 3600_000;
const MAX_ACCOUNTS = 3000;
const LEASE_MS = 10 * 60_000;
/** checks.ts' HARD_LIST_LIMIT: above it a check ends the subscription instead of reading. */
const MAX_LIST_TOTAL = 2500;
/**
 * cherry_claim_checks fails a check with this many attempts instead of running it, so a save that dies holding the check
 * leaves it failed (its list_incomplete kept) rather than to a worker that would buy its lists again.
 */
const CLAIM_ATTEMPTS = 12;

const id = z.string().regex(/^\d{1,30}$/);
const account = z.object({
    id, username: z.string().min(1).max(60), fullName: z.string().max(200).nullable(),
    isPrivate: z.boolean(), isVerified: z.boolean(), pictureUrl: z.string().url().max(2000).nullable(),
});
export const cherryLoggedInReadSchema = z.object({
    kind: z.literal(CHERRY_LOGGED_IN_READ_KIND), version: z.literal(CHERRY_LOGGED_IN_READ_VERSION),
    readAt: z.string().datetime({ offset: true }),
    target: z.object({
        id, username: z.string().min(1).max(60), fullName: z.string().max(200).nullable(),
        followers: z.number().int().min(0), following: z.number().int().min(0), posts: z.number().int().min(0),
        isPrivate: z.boolean(), isVerified: z.boolean(), pictureUrl: z.string().url().max(2000).nullable(),
    }),
    followers: z.array(account).max(MAX_ACCOUNTS), following: z.array(account).max(MAX_ACCOUNTS),
});
export type CherryLoggedInRead = z.infer<typeof cherryLoggedInReadSchema>;

export interface CherryLoggedInReadSummary {
    kind: CherryCheck['kind'];
    lists: { direction: CherryDirection; read: number; count: number }[];
    mutuals: number; newMutuals: number; supplements: number;
}
export type CherryLoggedInReadOutcome =
    | { outcome: 'preview' | 'saved'; summary: CherryLoggedInReadSummary }
    | { outcome: 'not_live' | 'wrong_target' | 'target_private' | 'target_stopped' | 'too_large' | 'busy' | 'not_waiting' | 'stale_read' | 'too_short' };

/** The read's accounts as a check's lists: one row per account, the target itself left out. */
export function cherryLoggedInReadLists(read: CherryLoggedInRead): Map<CherryDirection, CherryListAccount[]> {
    const list = (accounts: CherryLoggedInRead['followers']) => [...new Map(accounts.filter(entry => entry.id !== read.target.id)
        .map(entry => [entry.id, {
            id: entry.id, username: entry.username.toLowerCase(), fullName: entry.fullName, isPrivate: entry.isPrivate,
            isVerified: entry.isVerified, ...(entry.pictureUrl ? { pictureUrl: entry.pictureUrl } : {}),
        } satisfies CherryListAccount])).values()];
    return new Map<CherryDirection, CherryListAccount[]>([['followers', list(read.followers)], ['following', list(read.following)]]);
}

export function cherryLoggedInReadProfile(read: CherryLoggedInRead): CherryProfile {
    const target = read.target;
    return {
        id: target.id, username: target.username.toLowerCase(), fullName: target.fullName, biography: '',
        followersCount: target.followers, followingCount: target.following, postsCount: target.posts,
        isPrivate: target.isPrivate, isVerified: target.isVerified, profilePicUrl: target.pictureUrl, posts: [],
    };
}

/** Whether each list is complete enough to stand for the target's: the read's bar, or a few accounts short. */
export function cherryLoggedInReadShort(profile: CherryProfile, lists: ReadonlyMap<CherryDirection, CherryListAccount[]>): boolean {
    return (['followers', 'following'] as const).some(direction => {
        const read = lists.get(direction)?.length ?? 0;
        const count = direction === 'followers' ? profile.followersCount : profile.followingCount;
        // An empty read of a list that has accounts is a failed read, however few it lacks.
        if (count > 0 && read === 0) return true;
        return listGap(read, count) > FEW_HIDDEN && coverageRatio(read, count) < CHERRY_LOGGED_IN_READ_COVERAGE;
    });
}

interface NewestCheck { id: string; kind: CherryCheck['kind']; status: string; error_code: string | null; check_date: string; attempts: number; series: number; created_at: string }

export async function runCherryLoggedInRead(input: {
    subscriptionId: string; read: CherryLoggedInRead; save: boolean; operatorId: string; nowMs?: number;
}): Promise<CherryLoggedInReadOutcome> {
    const nowMs = input.nowMs ?? Date.now();
    const subscription = await loadCherrySubscription(input.subscriptionId);
    if (!subscription || !['preparing', 'active'].includes(subscription.status)) return { outcome: 'not_live' };
    const profile = cherryLoggedInReadProfile(input.read);
    if (profile.id !== subscription.target_instagram_id) return { outcome: 'wrong_target' };
    if (profile.isPrivate) return { outcome: 'target_private' };
    if (profile.followersCount + profile.followingCount > MAX_LIST_TOTAL) return { outcome: 'too_large' };
    if (await isCherryTargetBlocked(subscription.target_instagram_id, subscription.target_username)
        || await isCherryTargetSuspended({ instagramId: subscription.target_instagram_id, username: subscription.target_username })) {
        return { outcome: 'target_stopped' };
    }
    const readAt = Date.parse(input.read.readAt);
    if (!(nowMs - readAt <= MAX_READ_AGE_MS && readAt - nowMs <= 5 * 60_000)) return { outcome: 'stale_read' };
    // Older than the lists a check last saved, it would put yesterday's lists over today's.
    if (subscription.last_checked_at && readAt < Date.parse(subscription.last_checked_at)) return { outcome: 'stale_read' };

    const { data, error } = await supabaseAdmin.from('cherry_checks')
        .select('id, kind, status, error_code, check_date, attempts, series, created_at')
        .eq('subscription_id', subscription.id).order('created_at', { ascending: false }).limit(1);
    assertNoDatabaseError('logged_in_read_check', error);
    const newest = (data?.[0] ?? null) as NewestCheck | null;
    if (newest && (newest.status === 'queued' || newest.status === 'running')) return { outcome: 'busy' };
    if (!newest || newest.status !== 'failed' || newest.error_code !== 'list_incomplete') return { outcome: 'not_waiting' };

    const lists = cherryLoggedInReadLists(input.read);
    if (cherryLoggedInReadShort(profile, lists)) return { outcome: 'too_short' };
    const diff = await diffCherryOperatorLists(newest.kind, subscription, profile, lists);
    const summary: CherryLoggedInReadSummary = {
        kind: newest.kind,
        lists: (['followers', 'following'] as const).map(direction => ({
            direction, read: lists.get(direction)?.length ?? 0, count: direction === 'followers' ? profile.followersCount : profile.followingCount,
        })),
        mutuals: diff.mutuals,
        newMutuals: diff.events.filter(event => event.kind === 'new').length,
        supplements: diff.events.filter(event => event.kind === 'supplement').length,
    };
    if (!input.save) return { outcome: 'preview', summary };

    // Held like a worker's claim: only the failed check still newest, and the running index keeps it alone.
    const lease = randomUUID();
    const { data: claimed, error: claimError } = await supabaseAdmin.from('cherry_checks')
        .update({ status: 'running', attempts: CLAIM_ATTEMPTS, lease_token: lease, lease_expires_at: new Date(nowMs + LEASE_MS).toISOString() })
        .eq('id', newest.id).eq('status', 'failed').eq('error_code', 'list_incomplete').select('id');
    if (claimError?.code === '23505') return { outcome: 'busy' };
    assertNoDatabaseError('logged_in_read_claim', claimError);
    if (!claimed || claimed.length === 0) return { outcome: 'not_waiting' };
    const check: CherryCheck = {
        id: newest.id, subscription_id: subscription.id, kind: newest.kind, check_date: newest.check_date,
        attempts: newest.attempts, series: newest.series, lease_token: lease, created_at: newest.created_at, error_code: newest.error_code,
    };
    try {
        await applyCherryOperatorLists(check, diff, profile, lists);
    } catch (applyError) {
        // Back to failed with its own attempts, as it was; should this fail too, CLAIM_ATTEMPTS still keeps workers off it.
        const { error: revertError } = await supabaseAdmin.from('cherry_checks')
            .update({ status: 'failed', attempts: newest.attempts, lease_token: null, lease_expires_at: null })
            .eq('id', check.id).eq('lease_token', lease);
        if (revertError) console.warn('[cherry] logged-in read: check not put back', { code: revertError.code });
        throw applyError;
    }
    // The lists are saved; a lost audit row must not report the save as failed.
    await recordCherryAudit(input.operatorId, 'logged_in_read_save', subscription.id, {
        check: check.id, read_at: input.read.readAt, ...summary,
    }).catch(auditError => console.warn('[cherry] logged-in read: audit not recorded', auditError instanceof Error ? auditError.message : auditError));
    return { outcome: 'saved', summary };
}
