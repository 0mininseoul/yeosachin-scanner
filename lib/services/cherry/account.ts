import { forgetCherryBillingKey } from './billing';
import { cherryRpc } from './rpc';

/**
 * The Cherry part of an account deletion: every subscription ends without a refund, notices stop, and the member's
 * contacts are kept aside only when an operator still has something to finish (migration 20261219100000). What Cherry
 * observed and the member's records stay for the operator (owner, 2026-12-19); ended subscriptions still lose their
 * lists and reports 30 days later like any other. Runs before the account loses its contacts, and safely again.
 */
export async function withdrawCherryAccount(userId: string): Promise<void> {
    await forgetCherryBillingKey(userId);
    await cherryRpc('cherry_withdraw_account', { p_user: userId });
}
