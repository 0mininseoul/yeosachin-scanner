import { z } from 'zod';
import {
    COMMON_AGE_KEYS, COMMON_GENDERS, COMMON_USER_SERVICES, commonCherryDetailSchema, commonUserRowSchema,
    commonUserStatsRpcSchema, type AdminMemo, type CommonAgeGender, type CommonCherryDetail, type CommonUserRow,
    type CommonUserScope, type CommonUserStats,
} from '@/lib/contracts/admin-common-users';
import { cherryAgeGroup, kstYear } from '@/lib/services/cherry/member-demographics';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { decodeUserCursor, encodeUserCursor, type RpcClient } from './console-records';

function emptyAgeGender(): CommonAgeGender {
    return Object.fromEntries(COMMON_AGE_KEYS.map(age => [age, Object.fromEntries(COMMON_GENDERS.map(gender => [gender, 0]))])) as CommonAgeGender;
}

/** Both services' totals, 30 KST days of signups/first payers/revenue, and gender × Cherry age groups. */
export async function loadCommonUserStats(client: RpcClient, now = new Date()): Promise<CommonUserStats> {
    const { data, error } = await client.rpc('load_admin_common_user_stats', { p_now: now.toISOString(), p_days: 30 });
    if (error) throw new Error('ADMIN_COMMON_USER_STATS_UNAVAILABLE');
    const parsed = commonUserStatsRpcSchema.parse(data);
    const year = kstYear(now);
    const services = Object.fromEntries(COMMON_USER_SERVICES.map(service => [service, { signups: emptyAgeGender(), payers: emptyAgeGender() }])) as CommonUserStats['services'];
    for (const row of parsed.distribution) {
        const age = cherryAgeGroup(row.birthyear, year);
        services[row.service].signups[age][row.gender] += row.signups;
        services[row.service].payers[age][row.gender] += row.payers;
    }
    return { year, totals: parsed.totals, daily: parsed.daily, services };
}

const rpcRowSchema = commonUserRowSchema.omit({ withdrawal_reason: true }).extend({ cursor_at: z.string().min(1).max(64) });

/** Cherry's answer to "why are you leaving", for the accounts that left. */
async function loadWithdrawalReasons(accountIds: string[]): Promise<Map<string, string>> {
    if (accountIds.length === 0) return new Map();
    const { data, error } = await supabaseAdmin.from('cherry_withdrawal_reasons').select('account_id, reason').in('account_id', accountIds);
    if (error) throw new Error('ADMIN_COMMON_USERS_UNAVAILABLE');
    return new Map((data ?? []).map(row => [String(row.account_id), String(row.reason)]));
}

export async function loadCommonUsers(client: RpcClient, query: {
    scope: CommonUserScope; search?: string; userId?: string; cursor?: string; pageSize: number; withdrawnOnly?: boolean;
}): Promise<{ rows: CommonUserRow[]; nextCursor: string | null }> {
    const cursor = query.cursor ? decodeUserCursor(query.cursor) : null;
    const { data, error } = await client.rpc('load_admin_common_users', {
        p_scope: query.scope,
        p_user_id: query.userId ?? null,
        p_search: query.search ?? null,
        p_withdrawn_only: query.withdrawnOnly === true,
        p_cursor_at: cursor?.createdAt ?? null,
        p_cursor_id: cursor?.id ?? null,
        p_page_size: query.pageSize + 1,
    });
    if (error) throw new Error('ADMIN_COMMON_USERS_UNAVAILABLE');
    const rows = z.object({ rows: z.array(rpcRowSchema).max(51) }).parse(data).rows;
    const page = rows.slice(0, query.pageSize);
    const last = page[page.length - 1];
    const reasons = await loadWithdrawalReasons(page.filter(row => row.withdrawal_state).map(row => row.id));
    return {
        rows: page.map(({ cursor_at: cursorAt, ...row }) => { void cursorAt; return { ...row, withdrawal_reason: reasons.get(row.id) ?? null }; }),
        nextCursor: rows.length > query.pageSize && last ? encodeUserCursor(last.cursor_at, last.id) : null,
    };
}

/** Every subscription the person started (first payment or grant), newest first, with its payments and refunds. */
export async function loadCommonUserCherry(userId: string): Promise<CommonCherryDetail> {
    const { data, error } = await supabaseAdmin.from('cherry_subscriptions')
        .select('id, status, status_reason, target_username, price_krw, payment_provider, cancel_at_period_end, current_period_end, ended_at, first_paid_at, created_at, cherry_payments(cycle, provider, status, amount_krw, refunded_krw, paid_at, granted)')
        .eq('user_id', userId)
        .not('first_paid_at', 'is', null)
        .order('created_at', { ascending: false })
        .limit(50);
    if (error) throw new Error('ADMIN_COMMON_USER_CHERRY_UNAVAILABLE');
    const rows = (data ?? []) as unknown as (Record<string, unknown> & { id: string; cherry_payments?: { cycle: number }[] })[];
    const refunds = new Map<string, { requested_at: string }[]>();
    if (rows.length > 0) {
        const found = await supabaseAdmin.from('cherry_refunds')
            .select('subscription_id, amount_krw, reason, status, requested_at, done_at')
            .in('subscription_id', rows.map(row => row.id))
            .order('requested_at', { ascending: true });
        if (found.error) throw new Error('ADMIN_COMMON_USER_CHERRY_UNAVAILABLE');
        for (const { subscription_id: subscriptionId, ...refund } of (found.data ?? []) as { subscription_id: string; requested_at: string }[]) {
            refunds.set(subscriptionId, [...refunds.get(subscriptionId) ?? [], refund]);
        }
    }
    return commonCherryDetailSchema.parse({
        subscriptions: rows.map(({ cherry_payments: payments, ...subscription }) => ({
            ...subscription,
            payments: [...payments ?? []].sort((a, b) => a.cycle - b.cycle),
            refunds: refunds.get(subscription.id) ?? [],
        })),
    });
}

/* ---------- operator memos ---------- */

const memoRowSchema = z.object({
    id: z.string().uuid(), body: z.string(), created_at: z.string(), author_id: z.string().uuid().nullable(),
});

async function authorNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const { data, error } = await supabaseAdmin.from('users').select('id, name, nickname').in('id', ids);
    if (error) return new Map();
    return new Map((data ?? []).map(row => [String(row.id), String(row.name || row.nickname || '운영자')]));
}

export async function listUserMemos(userId: string, operatorId: string): Promise<AdminMemo[]> {
    const { data, error } = await supabaseAdmin.from('admin_user_memos')
        .select('id, body, created_at, author_id').eq('user_id', userId)
        .order('created_at', { ascending: false }).limit(200);
    if (error) throw new Error('ADMIN_USER_MEMOS_UNAVAILABLE');
    const memos = z.array(memoRowSchema).parse(data ?? []);
    const names = await authorNames([...new Set(memos.map(memo => memo.author_id).filter((id): id is string => !!id))]);
    return memos.map(memo => ({
        id: memo.id, body: memo.body, createdAt: memo.created_at,
        author: memo.author_id ? names.get(memo.author_id) ?? '운영자' : null,
        mine: memo.author_id === operatorId,
    }));
}

export async function addUserMemo(userId: string, operatorId: string, body: string): Promise<void> {
    const { error } = await supabaseAdmin.from('admin_user_memos').insert({ user_id: userId, author_id: operatorId, body });
    if (error) throw new Error(error.code === '23503' ? 'ADMIN_USER_MEMO_USER_MISSING' : 'ADMIN_USER_MEMO_UNAVAILABLE');
}

/** Only the operator who wrote a memo can take it back. False when there was no such memo of theirs. */
export async function deleteUserMemo(memoId: string, operatorId: string): Promise<boolean> {
    const { data, error } = await supabaseAdmin.from('admin_user_memos')
        .delete().eq('id', memoId).eq('author_id', operatorId).select('id');
    if (error) throw new Error('ADMIN_USER_MEMO_UNAVAILABLE');
    return (data ?? []).length > 0;
}
