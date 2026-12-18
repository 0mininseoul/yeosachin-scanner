import { z } from 'zod';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { cherryLoggedInReadSchema, runCherryLoggedInRead } from '@/lib/services/cherry/logged-in-read';
import { readCherryMutation } from '@/lib/services/cherry/session';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Two lists of up to 3,000 accounts with their picture links fit well inside this. */
const MAX_BYTES = 4_000_000;
const requestSchema = z.object({ subscriptionId: z.string().uuid(), save: z.boolean(), read: z.unknown() }).strict();

/** 로그인 수집 필요: previews, then saves, an operator's signed-in read of a target's lists (see logged-in-read.ts). */
export async function POST(request: Request) {
    const mutation = await readCherryMutation(request, MAX_BYTES);
    if (!mutation.ok) return mutation.response;
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const parsed = requestSchema.safeParse(mutation.body);
    if (!parsed.success) return privateJson({ error: 'invalid_request' }, 400);
    const read = cherryLoggedInReadSchema.safeParse(parsed.data.read);
    if (!read.success) return privateJson({ outcome: 'invalid_read' }, 400);
    try {
        return privateJson(await runCherryLoggedInRead({
            subscriptionId: parsed.data.subscriptionId, read: read.data, save: parsed.data.save, operatorId: operator.userId,
        }));
    } catch (error) {
        console.error('[cherry] logged-in read failed', error instanceof Error ? error.message : error);
        return privateJson({ error: 'unavailable' }, 503);
    }
}
