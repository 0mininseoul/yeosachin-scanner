import { privateRequestSchema, requestCherryPrivateSupport } from '@/lib/services/cherry/private-requests';
import { cherryJson, readCherryMutation, requireCherryMember } from '@/lib/services/cherry/session';

export async function POST(request: Request) {
    const mutation = await readCherryMutation(request);
    if (!mutation.ok) return mutation.response;
    const parsed = privateRequestSchema.safeParse(mutation.body);
    if (!parsed.success) return cherryJson({ code: 'INVALID' }, 400);
    const member = await requireCherryMember();
    if (!member.ok) return member.response;
    try {
        const outcome = await requestCherryPrivateSupport(member.userId, parsed.data.targetCheckId);
        return outcome === 'requested' ? cherryJson({ requested: true }) : cherryJson({ code: 'NOT_FOUND' }, 404);
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
