import { supabaseAdmin } from '@/lib/supabase/admin';
import { forgetCherryBillingKey } from './billing';
import { deleteCherryImages } from './images';
import { assertNoDatabaseError, cherryRpc } from './rpc';

/**
 * The Cherry part of an account deletion: every subscription ends without a refund, notices stop, and the member's
 * contacts are kept aside only when an operator still has something to finish (migration 20261219100000). The other
 * records stay for the operator (owner, 2026-12-19), and ended subscriptions still lose their lists and reports 30 days
 * later like any other. Runs before the account loses its contacts, and safely again.
 */
export async function withdrawCherryAccount(userId: string): Promise<void> {
    await forgetCherryBillingKey(userId);
    await cherryRpc('cherry_withdraw_account', { p_user: userId });
}

/**
 * The mutual report's profile pictures, which the consent text promises to delete on withdrawal. Runs once the member
 * can no longer sign in, so a storage outage never leaves them half withdrawn; safe to run again.
 */
export async function forgetCherryReportPictures(userId: string): Promise<void> {
    // The files go before their records, so a failed delete still knows its keys. A picture stored meanwhile comes back
    // with the records and is deleted too; one settled later finds no record and the worker deletes it.
    await deleteCherryImages(await cherryRpc<string[]>('cherry_account_avatar_keys', { p_user: userId }));
    await deleteCherryImages(await cherryRpc<string[]>('cherry_forget_account_avatars', { p_user: userId }));
}

/** Why the member left, kept for the console's user detail. The first answer stands if the request is sent again. */
export async function saveCherryWithdrawalReason(userId: string, reason: string): Promise<void> {
    const { error } = await supabaseAdmin.from('cherry_withdrawal_reasons').insert({ account_id: userId, reason });
    if (error?.code !== '23505') assertNoDatabaseError('cherry_withdrawal_reasons', error);
}
