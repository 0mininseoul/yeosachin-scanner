import {
    createApifyAccountCreditInventoryStore, type ApifyAccountCreditInventoryClient, type ApifyAccountCreditInventoryRow,
} from '@/lib/services/analysis/apify-account-credit-inventory';
import { APIFY_CREDENTIAL_TOKEN_ENV, type ApifyCredentialSlot } from '@/lib/services/instagram/providers/types';
import { supabaseAdmin } from '@/lib/supabase/admin';

/** A free account with less than this left is passed over. */
const MIN_REMAINING_USD = 0.05;

/** Free accounts a profile read may use: healthy, with credit left and a token on this server; most credit first. */
export function eligibleFreeSlots(
    inventory: readonly ApifyAccountCreditInventoryRow[], env: Record<string, string | undefined> = process.env,
): ApifyCredentialSlot[] {
    return inventory
        .filter(row => row.workloadRole === 'free' && row.credentialSlot !== 'secondary' && !row.manuallyExcluded
            && row.healthState === 'healthy' && (row.effectiveRemainingUsd ?? 0) > MIN_REMAINING_USD
            && Boolean(env[APIFY_CREDENTIAL_TOKEN_ENV[row.credentialSlot]]?.trim()))
        .sort((a, b) => (b.effectiveRemainingUsd ?? 0) - (a.effectiveRemainingUsd ?? 0))
        .map(row => row.credentialSlot);
}

/**
 * Every read other than a follower or following list (the free lookup, the daily count check, report accounts) uses
 * the free accounts, the same pool as the analyzer's preflight, in a random order: the first for the read, the next for
 * a read the first one refused. An empty list means 'secondary': no usable free account, or no readable balance.
 *
 * Picking at random spreads the reads. Sending every read to the account with the most credit left put a whole surge
 * on one account, which then refused most starts with 402 for running too much at once (2026-12-17: 404 of 616 runs in
 * five minutes, refusals and successes mixed on every account).
 */
export async function cherryProfileSlots(deps: {
    loadInventory?: () => Promise<readonly ApifyAccountCreditInventoryRow[]>;
    env?: Record<string, string | undefined>;
    random?: () => number;
} = {}): Promise<ApifyCredentialSlot[]> {
    const env = deps.env ?? process.env;
    try {
        const inventory = await (deps.loadInventory
            ?? (() => createApifyAccountCreditInventoryStore(supabaseAdmin as unknown as ApifyAccountCreditInventoryClient).load(900)))();
        const eligible = eligibleFreeSlots(inventory, env);
        if (eligible.length > 0) {
            const random = deps.random ?? Math.random;
            const order: ApifyCredentialSlot[] = [];
            for (const left = [...eligible]; left.length > 0;) {
                order.push(left.splice(Math.min(left.length - 1, Math.floor(random() * left.length)), 1)[0]);
            }
            return order;
        }
        console.warn('[cherry] profile read on secondary', { reason: 'no_free_account' });
    } catch {
        console.warn('[cherry] profile read on secondary', { reason: 'balance_unreadable' });
    }
    return [];
}
