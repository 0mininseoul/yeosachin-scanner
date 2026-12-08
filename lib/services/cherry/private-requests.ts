import { z } from 'zod';
import { CherryDatabaseError, cherryRpc } from './rpc';

/** A private or too-large account cannot be monitored yet; a member may ask to hear when it can. */
export const privateRequestSchema = z.object({ targetCheckId: z.string().uuid() }).strict();

export async function requestCherryPrivateSupport(userId: string, targetCheckId: string): Promise<'requested' | 'not_found'> {
    const result = await cherryRpc<{ outcome: string }>('cherry_request_private_support', { p_user: userId, p_target_check: targetCheckId });
    return result.outcome === 'requested' ? 'requested' : 'not_found';
}

/** PostgREST's answer while the request table is not deployed; there is nothing to forget then. */
const FUNCTION_NOT_FOUND = 'PGRST202';

export async function forgetCherryPrivateRequests(userId: string): Promise<void> {
    try {
        await cherryRpc('cherry_forget_private_requests', { p_user: userId });
    } catch (error) {
        // Leaving the whole app must not fail on a Cherry feature that is not deployed yet.
        if (error instanceof CherryDatabaseError && error.databaseCode === FUNCTION_NOT_FOUND) return;
        throw error;
    }
}
