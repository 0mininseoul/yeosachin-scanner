import { isAnalysisAuditOperator } from '@/lib/services/analysis/score-audit';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { assertNoDatabaseError } from './rpc';

/**
 * Whose Cherry reports a signed-in user reads. A member reads only their own. A console operator (the admin console's
 * allowlist, ANALYSIS_AUDIT_OPERATOR_USER_IDS) reads every member's, as the member who owns it (owner decision
 * 2026-12-09). Unknown ids stay with the signed-in user, so the usual "not yours" answer follows.
 */
export async function cherryReportReader(userId: string, owned: { subscriptionOrReport: string } | { event: string }): Promise<string> {
    if (!isAnalysisAuditOperator(userId)) return userId;
    if ('event' in owned) return (await ownerThrough('cherry_mutual_events', owned.event)) ?? userId;
    const { data, error } = await supabaseAdmin.from('cherry_subscriptions').select('user_id').eq('id', owned.subscriptionOrReport).maybeSingle();
    assertNoDatabaseError('report_reader', error);
    if (typeof data?.user_id === 'string') return data.user_id;
    return (await ownerThrough('cherry_reports', owned.subscriptionOrReport)) ?? userId;
}

async function ownerThrough(table: 'cherry_reports' | 'cherry_mutual_events', id: string): Promise<string | null> {
    const { data, error } = await supabaseAdmin.from(table).select('cherry_subscriptions!inner(user_id)').eq('id', id).maybeSingle();
    assertNoDatabaseError('report_reader', error);
    const owner = (data as { cherry_subscriptions?: { user_id?: unknown } } | null)?.cherry_subscriptions?.user_id;
    return typeof owner === 'string' ? owner : null;
}
