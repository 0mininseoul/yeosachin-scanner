import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { normalizeTargetUsername } from './instagram';
import { assertNoDatabaseError, cherryRpc } from './rpc';

/** Per visitor and in total, per day. A report stops service at once, so intake stays small. */
export const CHERRY_TARGET_REPORT_IP_DAILY_LIMIT = 5;
export const CHERRY_TARGET_REPORT_TOTAL_DAILY_LIMIT = 300;

/**
 * True while an account is stopped: an open report (before anyone checks who sent it) or a permanent
 * block, matched by handle or by account id. Every place that collects, sends or shows results asks again.
 */
export async function isCherryTargetSuspended(input: { instagramId: string | null; username: string }): Promise<boolean> {
    return cherryRpc<boolean>('cherry_target_suspended', { p_instagram_id: input.instagramId, p_username: input.username });
}

export async function isCherrySubscriptionSuspended(subscriptionId: string): Promise<boolean> {
    return cherryRpc<boolean>('cherry_subscription_suspended', { p_subscription: subscriptionId });
}

export const cherryTargetReportSchema = z.object({
    username: z.string().trim().min(1).max(200),
    contact: z.string().trim().min(3).max(120),
    relation: z.enum(['self', 'proxy']),
    body: z.string().max(2000).default(''),
}).strict();
export type CherryTargetReportInput = z.infer<typeof cherryTargetReportSchema>;

export async function submitCherryTargetReport(
    input: CherryTargetReportInput, ipHash: string,
): Promise<'accepted' | 'limited' | 'invalid_username'> {
    const username = normalizeTargetUsername(input.username);
    if (!username) return 'invalid_username';
    const result = await cherryRpc<{ outcome: 'accepted' | 'limited' }>('cherry_submit_target_report', {
        p_username: username, p_contact: input.contact, p_relation: input.relation, p_body: input.body.trim(),
        p_ip_hash: ipHash, p_ip_daily_limit: CHERRY_TARGET_REPORT_IP_DAILY_LIMIT,
        p_total_daily_limit: CHERRY_TARGET_REPORT_TOTAL_DAILY_LIMIT,
    });
    return result.outcome;
}

export interface CherryTargetReportRow {
    id: string;
    username: string;
    instagramId: string | null;
    contact: string;
    relation: 'self' | 'proxy';
    body: string;
    status: 'suspended' | 'confirmed' | 'released';
    heldCount: number;
    receivedAt: string;
    suspendedAt: string | null;
    confirmedAt: string | null;
    confirmedBy: string | null;
    releasedAt: string | null;
    releasedBy: string | null;
    note: string | null;
}

/** Operator view: open reports first, then the latest resolved ones. Operators appear by email. */
export async function listCherryTargetReports(): Promise<CherryTargetReportRow[]> {
    const { data, error } = await supabaseAdmin.from('cherry_target_reports')
        .select('id, username, instagram_id, reporter_contact, reporter_relation, body, status, held_count, received_at, suspended_at, confirmed_at, confirmed_by, released_at, released_by, resolution_note')
        .order('received_at', { ascending: false }).limit(200);
    assertNoDatabaseError('target_reports', error);
    const rows = data ?? [];
    const operatorIds = [...new Set(rows.flatMap(row => [row.confirmed_by, row.released_by]).filter((id): id is string => Boolean(id)))];
    const emails = new Map<string, string>();
    if (operatorIds.length > 0) {
        const { data: users, error: userError } = await supabaseAdmin.from('users').select('id, email').in('id', operatorIds);
        assertNoDatabaseError('target_report_operators', userError);
        for (const user of users ?? []) if (user.email) emails.set(user.id, user.email);
    }
    const operator = (id: string | null) => (id ? emails.get(id) ?? '운영자' : null);
    return rows.map(row => ({
        id: row.id, username: row.username, instagramId: row.instagram_id, contact: row.reporter_contact,
        relation: row.reporter_relation, body: row.body, status: row.status, heldCount: row.held_count,
        receivedAt: row.received_at, suspendedAt: row.suspended_at, confirmedAt: row.confirmed_at,
        confirmedBy: operator(row.confirmed_by), releasedAt: row.released_at, releasedBy: operator(row.released_by),
        note: row.resolution_note,
    })).sort((a, b) => Number(b.status === 'suspended') - Number(a.status === 'suspended'));
}

export const cherryTargetReportActionSchema = z.object({
    action: z.enum(['confirm', 'release']),
    reportId: z.string().uuid(),
    note: z.string().trim().max(500).default(''),
}).strict();
export type CherryTargetReportAction = z.infer<typeof cherryTargetReportActionSchema>;

/** Confirm: permanent block and prorated refund for every subscription of the account. Release: resume. */
export async function resolveCherryTargetReport(
    action: CherryTargetReportAction, operatorId: string,
): Promise<{ outcome: 'done' | 'not_allowed'; ended?: number; refundKrw?: number; resumed?: number }> {
    return cherryRpc(action.action === 'confirm' ? 'cherry_confirm_target_report' : 'cherry_release_target_report', {
        p_report: action.reportId, p_operator: operatorId, p_note: action.note || null,
    });
}
