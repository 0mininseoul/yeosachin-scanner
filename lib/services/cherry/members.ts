import { supabaseAdmin } from '@/lib/supabase/admin';
import { decodeCherryAttribution } from '@/public/cherry/attribution.mjs';
export { isCherryPath } from './paths';

/** A sign-in this close to account creation means the account was made through Cherry. */
const SIGNUP_WINDOW_MS = 10 * 60 * 1000;

/**
 * Best effort: the member list is bookkeeping and must never block a sign-in or a page.
 * Only a sign-in that started on a Cherry screen may mark the account as made through Cherry; a page
 * visit just records membership, so an analyzer member who opens Cherry soon after signing up is not relabeled.
 */
export async function noteCherryMember(
    user: { id: string; created_at?: string | null }, attributionCookie?: string | null, options: { signedUpHere?: boolean } = {},
): Promise<void> {
    const created = user.created_at && options.signedUpHere ? Date.parse(user.created_at) : Number.NaN;
    const attribution = decodeCherryAttribution(attributionCookie) ?? {};
    try {
        await supabaseAdmin.rpc('cherry_note_member', {
            p_user: user.id, p_signed_up: Number.isFinite(created) && Date.now() - created < SIGNUP_WINDOW_MS,
            p_variant: attribution.variant ?? null, p_source: attribution.source ?? null,
        });
    } catch {
        // Bookkeeping only.
    }
}

/**
 * The landing the member last came through (남친 bf / 짝남 crush / 전남친 ex), read on the start screen. Unlike the
 * first-visit ad arm it also counts organic /ex and ?concept= visits, and it only words the member's texts.
 * Without `overwrite` (a page known only from the cookie) it fills a blank and leaves an earlier record alone.
 * Best effort like the member list: runs after noteCherryMember, which makes the row.
 */
export async function noteCherryMemberPage(
    userId: string, record: { page: 'bf' | 'crush' | 'ex'; overwrite: boolean } | null,
): Promise<void> {
    if (!record) return;
    try {
        const update = supabaseAdmin.from('cherry_members').update({ page_variant: record.page }).eq('user_id', userId);
        await (record.overwrite ? update : update.is('page_variant', null));
    } catch {
        // Bookkeeping only.
    }
}
