import { z } from 'zod';
import { cherryRpc } from '@/lib/services/cherry/rpc';
import { cherryJson, readCherryMutation, requireCherryMember } from '@/lib/services/cherry/session';

const schema = z.object({
    end: z.string().datetime({ offset: true }), base: z.number().int().positive(), cap: z.number().int().positive(),
}).strict();

export async function POST(request: Request) {
    const mutation = await readCherryMutation(request);
    if (!mutation.ok) return mutation.response;
    const parsed = schema.safeParse(mutation.body);
    if (!parsed.success) return cherryJson({ code: 'INVALID' }, 400);
    const member = await requireCherryMember();
    if (!member.ok) return member.response;
    try {
        const done = await cherryRpc<boolean>('cherry_confirm_nicepay', {
            p_user: member.userId, p_end: parsed.data.end, p_base: parsed.data.base, p_cap: parsed.data.cap,
        });
        return cherryJson({ done }, done ? 200 : 409);
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
