import { after } from 'next/server';
import { cherrySalesOpenFor } from '@/lib/services/cherry/checkout';
import { cherryIpHash } from '@/lib/services/cherry/ip-hash';
import { requestTargetCheck } from '@/lib/services/cherry/target-checks';
import { targetRequestSchema } from '@/lib/services/cherry/contracts';
import { normalizeTargetUsername } from '@/lib/services/cherry/instagram';
import { cherryJson, cherryUser, readCherryMutation } from '@/lib/services/cherry/session';
import { kickCherryWorker } from '@/lib/services/cherry/worker-kick';

export async function POST(request: Request) {
    const mutation = await readCherryMutation(request);
    if (!mutation.ok) return mutation.response;
    const parsed = targetRequestSchema.safeParse(mutation.body);
    const username = parsed.success ? normalizeTargetUsername(parsed.data.username) : null;
    if (!username) return cherryJson({ code: 'INVALID_USERNAME' }, 400);
    try {
        const user = await cherryUser();
        // Lookups spend free credit shared with the analyzer, so a closed shop makes none.
        if (!await cherrySalesOpenFor(user?.id ?? null)) return cherryJson({ code: 'SALES_CLOSED' }, 403);
        const result = await requestTargetCheck(username, user?.id ?? null, cherryIpHash(request));
        if (result === 'limited') return cherryJson({ code: 'LIMITED' }, 429);
        if (result.created) after(() => kickCherryWorker({ kind: 'target_check', id: result.id }));
        return cherryJson({ id: result.id });
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
