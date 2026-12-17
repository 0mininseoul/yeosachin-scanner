import { supabaseAdmin } from '@/lib/supabase/admin';
import { assertNoDatabaseError } from './rpc';

/**
 * 로그인 수집 필요 (owner, 2026-12-18): live subscriptions whose last finished check failed because every logged-out
 * reader came back with a cut list. Instagram cuts some accounts' lists for anyone not signed in, whichever Actor
 * reads them, so the operator reads those while signed in. A later check that succeeds resets the failure streak and
 * takes the row off.
 */
export const CHERRY_LOGIN_READ_CODES: readonly string[] = ['list_incomplete', 'list_schema'];

type Direction = 'followers' | 'following';

export interface CherryLoginRead {
    subscriptionId: string; checkId: string; target: string; memberName: string | null; status: string;
    kind: string; failedAt: string | null; failureStreak: number; firstPaidAt: string | null;
    /** Each list's public count and the most rows a single read returned for the failed check. */
    lists: { direction: Direction; declared: number | null; bestRead: number | null }[];
}

export interface CherryLoginReadSubscription {
    id: string; status: string; target_username: string; member_name: string | null; failure_streak: number;
    followers_count: number | null; following_count: number | null; first_paid_at: string | null;
}
interface FailedCheck { id: string; subscription_id: string; kind: string; error_code: string | null; created_at: string; finished_at: string | null }
interface ProviderRun { owner_key: string; operation: string; items_returned: number | null }

function directionOf(operation: string): Direction | null {
    if (operation.startsWith('followers')) return 'followers';
    if (operation.startsWith('following')) return 'following';
    return null;
}

/** The newest failed check of each subscription, newest first in `failed`. */
function newestFailed(failed: readonly FailedCheck[]): Map<string, FailedCheck> {
    const newest = new Map<string, FailedCheck>();
    for (const check of failed) if (!newest.has(check.subscription_id)) newest.set(check.subscription_id, check);
    return newest;
}

/**
 * Subscriptions still checked (첫 목록 대기, 이용 중) whose streak of failures ended on a cut list. First lists come
 * first, since the member has nothing yet, then the oldest failure.
 */
export function pickCherryLoginReads(
    subscriptions: readonly CherryLoginReadSubscription[], failed: readonly FailedCheck[], runs: readonly ProviderRun[],
): CherryLoginRead[] {
    const newest = newestFailed(failed);
    const best = new Map<string, number>();
    for (const run of runs) {
        const direction = directionOf(run.operation);
        if (!direction || run.items_returned === null || run.items_returned === undefined) continue;
        const key = `${run.owner_key.replace(/^check:/, '')}:${direction}`;
        best.set(key, Math.max(best.get(key) ?? 0, Number(run.items_returned)));
    }
    const reads = subscriptions.flatMap((subscription): CherryLoginRead[] => {
        if (subscription.failure_streak <= 0 || !['preparing', 'active'].includes(subscription.status)) return [];
        const check = newest.get(subscription.id);
        if (!check || !CHERRY_LOGIN_READ_CODES.includes(check.error_code ?? '')) return [];
        const list = (direction: Direction, declared: number | null) => {
            const read = best.get(`${check.id}:${direction}`);
            // A read can carry a row more than the list (coregent's), so it is shown against the public count.
            return { direction, declared, bestRead: read === undefined ? null : declared === null ? read : Math.min(read, declared) };
        };
        return [{
            subscriptionId: subscription.id, checkId: check.id, target: subscription.target_username,
            memberName: subscription.member_name, status: subscription.status, kind: check.kind,
            failedAt: check.finished_at ?? check.created_at, failureStreak: subscription.failure_streak,
            firstPaidAt: subscription.first_paid_at,
            lists: [list('followers', subscription.followers_count), list('following', subscription.following_count)],
        }];
    });
    const time = (value: string | null) => value === null ? 0 : Date.parse(value);
    return reads.sort((a, b) => Number(b.kind === 'baseline') - Number(a.kind === 'baseline') || time(a.failedAt) - time(b.failedAt));
}

export async function loadCherryLoginReads(subscriptions: readonly CherryLoginReadSubscription[]): Promise<CherryLoginRead[]> {
    const streaked = subscriptions.filter(subscription => subscription.failure_streak > 0);
    if (streaked.length === 0) return [];
    const { data: checks, error } = await supabaseAdmin.from('cherry_checks')
        .select('id, subscription_id, kind, error_code, created_at, finished_at')
        .in('subscription_id', streaked.map(subscription => subscription.id)).eq('status', 'failed')
        .order('created_at', { ascending: false }).limit(500);
    assertNoDatabaseError('admin_cherry_login_read_checks', error);
    const failed = (checks ?? []) as FailedCheck[];
    const owners = [...newestFailed(failed).values()]
        .filter(check => CHERRY_LOGIN_READ_CODES.includes(check.error_code ?? '')).map(check => `check:${check.id}`);
    if (owners.length === 0) return [];
    const { data: runs, error: runError } = await supabaseAdmin.from('cherry_provider_runs')
        .select('owner_key, operation, items_returned').in('owner_key', owners).limit(1000);
    assertNoDatabaseError('admin_cherry_login_read_runs', runError);
    return pickCherryLoginReads(streaked, failed, (runs ?? []) as ProviderRun[]);
}
