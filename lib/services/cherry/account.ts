import { forgetCherryBillingKey } from './billing';
import { deleteCherryImages } from './images';
import { cherryRpc } from './rpc';

/**
 * The Cherry part of an account deletion: every subscription ends without a refund, notices stop, and the member's
 * contacts are kept aside only when an operator still has something to finish (migration 20261219100000). The mutual
 * report's profile pictures go, as the consent text promises; the other records stay for the operator (owner,
 * 2026-12-19), and ended subscriptions still lose their lists and reports 30 days later like any other. Runs before the
 * account loses its contacts, and safely again.
 */
export async function withdrawCherryAccount(userId: string): Promise<void> {
    await forgetCherryBillingKey(userId);
    await cherryRpc('cherry_withdraw_account', { p_user: userId });
    // The files go before their records, so a failed delete still knows its keys. A picture stored meanwhile comes back
    // with the records and is deleted too; one settled later finds no record and the worker deletes it.
    await deleteCherryImages(await cherryRpc<string[]>('cherry_account_avatar_keys', { p_user: userId }));
    await deleteCherryImages(await cherryRpc<string[]>('cherry_forget_account_avatars', { p_user: userId }));
}
