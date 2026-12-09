import { supabaseAdmin } from '@/lib/supabase/admin';
import { lookupRelationships } from './admin';
import { assertNoDatabaseError } from './rpc';
import { localKoreanNumber } from './solapi';
import { loadCherrySettings } from './store';

/**
 * Members who asked to hear when Cherry supports an account it turned away: a private one, or one over the
 * followers + following limit (cherry_private_requests, written by cherry_request_private_support). Read-only here;
 * sending the notice is a separate step.
 */
export type CherryWaitlistReason = 'private' | 'too_large';

export interface CherryWaitlistRow {
    id: string;
    createdAt: string;
    username: string;
    notifiedAt: string | null;
    /** The same contact details the 회원 view shows; phone as local digits for an sms: link. */
    member: { email: string; name: string | null; phone: string | null } | null;
    /** The public counts the lookup found when the member asked; null once that lookup is gone. */
    followers: number | null;
    following: number | null;
    total: number | null;
    /** The registration limit that lookup was judged against: for a too-large account, the limit it hit. */
    limit: number | null;
    /** A too-large account whose total at the time fits under today's limit: it can be registered now. */
    fitsNow: boolean;
}

export interface CherryWaitlist { count: number; waiting: number; rows: CherryWaitlistRow[] }

export const CHERRY_WAITLIST_LIMIT = 200;

export interface CherryWaitlistRequest {
    id: string; username: string; target_check_id: string | null; created_at: string; notified_at: string | null;
    users: { email: string; name: string | null; phone_number_normalized: string | null } | null;
}
export interface CherryWaitlistCheck {
    id: string; followers_count: number | null; following_count: number | null; relationship_limit: number | null;
}

export function cherryWaitlistRows(
    reason: CherryWaitlistReason, requests: readonly CherryWaitlistRequest[], checks: readonly CherryWaitlistCheck[],
    maxRelationships: number,
): CherryWaitlistRow[] {
    const byId = new Map(checks.map(check => [check.id, check]));
    return requests.map(request => {
        const check = request.target_check_id ? byId.get(request.target_check_id) : undefined;
        const relationships = check ? lookupRelationships(check, maxRelationships) : null;
        return {
            id: request.id, createdAt: request.created_at, username: request.username, notifiedAt: request.notified_at,
            member: request.users ? {
                email: request.users.email, name: request.users.name,
                phone: request.users.phone_number_normalized ? localKoreanNumber(request.users.phone_number_normalized) : null,
            } : null,
            followers: check?.followers_count ?? null, following: check?.following_count ?? null,
            total: relationships?.total ?? null, limit: relationships?.limit ?? null,
            fitsNow: reason === 'too_large' && relationships !== null && relationships.total <= maxRelationships,
        };
    });
}

async function loadWaitlist(reason: CherryWaitlistReason, maxRelationships: number): Promise<CherryWaitlist> {
    const [listed, waiting] = await Promise.all([
        supabaseAdmin.from('cherry_private_requests').select('id, username, target_check_id, created_at, notified_at, users(email, name, phone_number_normalized)', { count: 'exact' })
            .eq('reason', reason).order('created_at', { ascending: false }).order('id', { ascending: false }).limit(CHERRY_WAITLIST_LIMIT),
        supabaseAdmin.from('cherry_private_requests').select('id', { count: 'exact', head: true }).eq('reason', reason).is('notified_at', null),
    ]);
    assertNoDatabaseError('admin_waitlist', listed.error);
    assertNoDatabaseError('admin_waitlist_waiting', waiting.error);
    const rows = (listed.data ?? []) as unknown as CherryWaitlistRequest[];
    // The request keeps the lookup's ID without a foreign key, so the counts are read in a second query.
    const ids = [...new Set(rows.flatMap(row => row.target_check_id ? [row.target_check_id] : []))];
    let checks: CherryWaitlistCheck[] = [];
    if (ids.length > 0) {
        const { data, error } = await supabaseAdmin.from('cherry_target_checks')
            .select('id, followers_count, following_count, relationship_limit').in('id', ids);
        assertNoDatabaseError('admin_waitlist_checks', error);
        checks = (data ?? []) as CherryWaitlistCheck[];
    }
    return { count: listed.count ?? rows.length, waiting: waiting.count ?? 0, rows: cherryWaitlistRows(reason, rows, checks, maxRelationships) };
}

/** Both waitlists, newest first, the latest CHERRY_WAITLIST_LIMIT of each with their full counts. */
export async function loadCherrySupportWaitlists() {
    const { max_relationships: maxRelationships } = await loadCherrySettings();
    const [privateList, tooLarge] = await Promise.all([
        loadWaitlist('private', maxRelationships), loadWaitlist('too_large', maxRelationships),
    ]);
    return { maxRelationships, private: privateList, tooLarge, limit: CHERRY_WAITLIST_LIMIT };
}
