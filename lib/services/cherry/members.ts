import { supabaseAdmin } from '@/lib/supabase/admin';
import { decodeCherryAttribution } from '@/public/cherry/attribution.mjs';
export { isCherryPath } from './paths';

/** A sign-in this close to account creation means the account was made through Cherry. */
const SIGNUP_WINDOW_MS = 10 * 60 * 1000;

/** Best effort: the member list is bookkeeping and must never block a sign-in or a page. */
export async function noteCherryMember(user: { id: string; created_at?: string | null }, attributionCookie?: string | null): Promise<void> {
    const created = user.created_at ? Date.parse(user.created_at) : Number.NaN;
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
