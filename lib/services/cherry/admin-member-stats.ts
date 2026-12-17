import { supabaseAdmin } from '@/lib/supabase/admin';
import { kstYear, summarizeCherryMembers, type CherryMemberStats } from './member-demographics';
import { assertNoDatabaseError } from './rpc';

/**
 * Operator-only aggregates over everyone who signed in through Cherry (cherry_members, the 유저 menu's population):
 * their gender and age shares, and the KST days they first signed in for the overview's 가입 유저 chart. Only counts
 * and days leave this module.
 */

const PAGE = 1000;

/** Gender and age shares of every Cherry user. Pages by user_id so a sign-in during the read moves nothing. */
export async function loadCherryMemberStats(now = new Date()): Promise<CherryMemberStats> {
    const people: { gender: string | null; birthyear: string | null }[] = [];
    let after: string | null = null;
    for (;;) {
        let page = supabaseAdmin.from('cherry_members').select('user_id, users!inner(gender, birthyear)').order('user_id').limit(PAGE);
        if (after) page = page.gt('user_id', after);
        const { data, error } = await page;
        assertNoDatabaseError('admin_member_stats', error);
        const rows = (data ?? []) as unknown as { user_id: string; users: { gender: string | null; birthyear: string | null } }[];
        people.push(...rows.map(row => row.users));
        if (rows.length < PAGE) break;
        after = rows[rows.length - 1]!.user_id;
    }
    return summarizeCherryMembers(people, kstYear(now));
}

export interface CherryMemberJoins {
    /** First KST day read; `days` holds every first sign-in from it up to now. */
    since: string;
    /** Cherry users who first signed in before `since`. */
    before: number;
    days: string[];
}

function kstDay(iso: string): string {
    return new Date(new Date(iso).getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
}

/** First Cherry sign-ins by KST day from `since` (a KST day) to `now`, and how many came before it. */
export async function loadCherryMemberJoins(since: string, now: Date): Promise<CherryMemberJoins> {
    const sinceAt = new Date(`${since}T00:00:00+09:00`).toISOString();
    const nowAt = now.toISOString();
    const head = await supabaseAdmin.from('cherry_members').select('user_id', { count: 'exact', head: true }).lt('joined_at', sinceAt);
    assertNoDatabaseError('admin_member_joins', head.error);
    if (head.count === null) throw new Error('ADMIN_MEMBER_JOINS_COUNT_UNAVAILABLE');
    const days: string[] = [];
    // Bounded by now, so a sign-in during the read lands after every page and the offsets hold.
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabaseAdmin.from('cherry_members').select('joined_at')
            .gte('joined_at', sinceAt).lte('joined_at', nowAt)
            .order('joined_at').order('user_id').range(from, from + PAGE - 1);
        assertNoDatabaseError('admin_member_joins', error);
        const rows = (data ?? []) as { joined_at: string }[];
        days.push(...rows.map(row => kstDay(row.joined_at)));
        if (rows.length < PAGE) break;
    }
    return { since, before: head.count, days };
}
