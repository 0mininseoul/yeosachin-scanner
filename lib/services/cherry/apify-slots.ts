import { createHash } from 'node:crypto';
import {
    createApifyAccountCreditInventoryStore, type ApifyAccountCreditInventoryClient, type ApifyAccountCreditInventoryRow,
} from '@/lib/services/analysis/apify-account-credit-inventory';
import { selectPreflightApifyCredentialSlot } from '@/lib/services/instagram/providers/apify-relationship';
import { APIFY_CREDENTIAL_TOKEN_ENV, type ApifyCredentialSlot } from '@/lib/services/instagram/providers/types';
import { supabaseAdmin } from '@/lib/supabase/admin';

/** A free account with less than this left is passed over. */
const MIN_REMAINING_USD = 0.05;

/** Free accounts a profile read may use: healthy, with credit left and a token on this server. */
export function eligibleFreeSlots(
    inventory: readonly ApifyAccountCreditInventoryRow[], env: Record<string, string | undefined> = process.env,
): ApifyCredentialSlot[] {
    return inventory
        .filter(row => row.workloadRole === 'free' && row.credentialSlot !== 'secondary' && !row.manuallyExcluded
            && row.healthState === 'healthy' && (row.effectiveRemainingUsd ?? 0) > MIN_REMAINING_USD
            && Boolean(env[APIFY_CREDENTIAL_TOKEN_ENV[row.credentialSlot]]?.trim()))
        .map(row => row.credentialSlot)
        .sort();
}

function spread(key: string, count: number): number {
    return createHash('sha256').update(key, 'utf8').digest().readUInt32BE(0) % count;
}

/**
 * Profile reads (the free lookup, the daily count check, report accounts) take turns over the free accounts, the
 * same pool as the analyzer's preflight. 'secondary' is kept for follower and following lists alone. The same key
 * lands on the same account while the eligible set is unchanged.
 */
export async function cherryProfileSlot(key: string, deps: {
    loadInventory?: () => Promise<readonly ApifyAccountCreditInventoryRow[]>;
    env?: Record<string, string | undefined>;
} = {}): Promise<ApifyCredentialSlot> {
    const env = deps.env ?? process.env;
    try {
        const inventory = await (deps.loadInventory
            ?? (() => createApifyAccountCreditInventoryStore(supabaseAdmin as unknown as ApifyAccountCreditInventoryClient).load(900)))();
        const eligible = eligibleFreeSlots(inventory, env);
        if (eligible.length > 0) return eligible[spread(key, eligible.length)];
    } catch {
        // An unreadable balance falls back to the same fixed spread the analyzer uses.
    }
    return selectPreflightApifyCredentialSlot(key, env);
}
