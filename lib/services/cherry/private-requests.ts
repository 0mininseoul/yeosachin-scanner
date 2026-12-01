import { z } from 'zod';
import { cherryRpc } from './rpc';

/** A private account cannot be monitored yet; a member may ask to hear when it can. */
export const privateRequestSchema = z.object({ targetCheckId: z.string().uuid() }).strict();

export async function requestCherryPrivateSupport(userId: string, targetCheckId: string): Promise<'requested' | 'not_found'> {
    const result = await cherryRpc<{ outcome: string }>('cherry_request_private_support', { p_user: userId, p_target_check: targetCheckId });
    return result.outcome === 'requested' ? 'requested' : 'not_found';
}

export async function forgetCherryPrivateRequests(userId: string): Promise<void> {
    await cherryRpc('cherry_forget_private_requests', { p_user: userId });
}
