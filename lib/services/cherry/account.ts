import { forgetCherryBillingKey } from './billing';
import { deleteCherryImages } from './images';
import { forgetCherryPrivateRequests } from './private-requests';
import { CherryDatabaseError, cherryRpc } from './rpc';

/** PostgREST's answer before the Cherry schema exists; there is nothing to remove then. */
const FUNCTION_NOT_FOUND = 'PGRST202';

/**
 * Removes a leaving member's Cherry data. Images go first so no key outlives its record. The report pictures' records go
 * last, after cherry_purge_account has ended every subscription so no check or copy can add one again; a picture stored
 * while this ran comes back with them and is deleted too (a copy that settles later is deleted by the worker).
 */
export async function purgeCherryAccount(userId: string): Promise<void> {
    let keys: string[];
    try {
        keys = await cherryRpc<string[]>('cherry_account_image_keys', { p_user: userId });
    } catch (error) {
        if (error instanceof CherryDatabaseError && error.databaseCode === FUNCTION_NOT_FOUND) return;
        throw error;
    }
    await deleteCherryImages(keys);
    await forgetCherryBillingKey(userId);
    await forgetCherryPrivateRequests(userId);
    await cherryRpc('cherry_purge_account', { p_user: userId });
    // Report pictures stay after a subscription ends; they go only here (owner decision 2026-12-09).
    const pictures = await cherryRpc<string[]>('cherry_forget_account_avatars', { p_user: userId }).catch((error: unknown) => {
        // Before migration 20261209090000 there are no pictures to forget.
        if (error instanceof CherryDatabaseError && error.databaseCode === FUNCTION_NOT_FOUND) return [];
        throw error;
    });
    await deleteCherryImages(pictures);
}
