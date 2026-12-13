import { z } from 'zod';
import { loadTargetCheck, recordTargetGenderAnswer, targetView } from '@/lib/services/cherry/target-checks';
import { cherryJson, cherryUser, readCherryMutation } from '@/lib/services/cherry/session';

export async function GET(_request: Request, context: { params: Promise<{ checkId: string }> }) {
    const { checkId } = await context.params;
    if (!z.string().uuid().safeParse(checkId).success) return cherryJson({ code: 'NOT_FOUND' }, 404);
    try {
        const row = await loadTargetCheck(checkId, (await cherryUser())?.id ?? null);
        return row ? cherryJson(targetView(row)) : cherryJson({ code: 'NOT_FOUND' }, 404);
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}

const genderAnswerSchema = z.object({ genderAnswer: z.enum(['confirmed', 'rejected']) }).strict();

/** The visitor's answer to "남친이 맞나요?" on a lookup that asked it, for the console. */
export async function POST(request: Request, context: { params: Promise<{ checkId: string }> }) {
    const mutation = await readCherryMutation(request);
    if (!mutation.ok) return mutation.response;
    const { checkId } = await context.params;
    const parsed = genderAnswerSchema.safeParse(mutation.body);
    if (!z.string().uuid().safeParse(checkId).success || !parsed.success) return cherryJson({ code: 'INVALID' }, 400);
    try {
        const outcome = await recordTargetGenderAnswer(checkId, (await cherryUser())?.id ?? null, parsed.data.genderAnswer);
        return outcome === 'recorded' ? cherryJson({ recorded: true }) : cherryJson({ code: 'NOT_FOUND' }, 404);
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
