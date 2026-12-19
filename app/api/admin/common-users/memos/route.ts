import { z } from 'zod';
import { ADMIN_MEMO_MAX_LENGTH } from '@/lib/contracts/admin-common-users';
import { addUserMemo, deleteUserMemo, listUserMemos } from '@/lib/services/admin/common-users';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { isJsonRequest, isSameOriginMutation } from '@/lib/services/earlybird/contracts';

export const dynamic = 'force-dynamic';

const listSchema = z.object({ userId: z.string().uuid() }).strict();
const addSchema = z.object({
    userId: z.string().uuid(),
    body: z.string().trim().min(1).max(ADMIN_MEMO_MAX_LENGTH),
}).strict();
const deleteSchema = z.object({ memoId: z.string().uuid() }).strict();

/** GET /api/admin/common-users/memos?userId= — operator memos on one person, newest first. */
export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const params = new URL(request.url).searchParams;
    const parsed = listSchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || params.getAll('userId').length !== 1) return privateJson({ error: 'Invalid request' }, 400);
    try {
        return privateJson({ memos: await listUserMemos(parsed.data.userId, operator.userId) });
    } catch {
        return privateJson({ error: 'Memos unavailable' }, 503);
    }
}

type Mutation = { ok: false; response: Response } | { ok: true; operatorId: string; body: unknown };

async function mutation(request: Request): Promise<Mutation> {
    if (!isSameOriginMutation(request) || !isJsonRequest(request)) return { ok: false, response: privateJson({ error: 'Invalid memo request' }, 403) };
    const operator = await requireConsoleOperator();
    if (!operator.ok) return { ok: false, response: operator.response };
    return { ok: true, operatorId: operator.userId, body: await request.json().catch(() => null) as unknown };
}

/** POST /api/admin/common-users/memos — add a memo, then return the person's memos. */
export async function POST(request: Request) {
    const ready = await mutation(request);
    if (!ready.ok) return ready.response;
    const input = addSchema.safeParse(ready.body);
    if (!input.success) return privateJson({ error: 'Invalid memo request' }, 400);
    try {
        await addUserMemo(input.data.userId, ready.operatorId, input.data.body);
        return privateJson({ memos: await listUserMemos(input.data.userId, ready.operatorId) });
    } catch (error) {
        if (error instanceof Error && error.message === 'ADMIN_USER_MEMO_USER_MISSING') return privateJson({ error: 'User not found' }, 404);
        return privateJson({ error: 'Memo unavailable' }, 503);
    }
}

/** DELETE /api/admin/common-users/memos — remove one of the caller's own memos. */
export async function DELETE(request: Request) {
    const ready = await mutation(request);
    if (!ready.ok) return ready.response;
    const input = deleteSchema.safeParse(ready.body);
    if (!input.success) return privateJson({ error: 'Invalid memo request' }, 400);
    try {
        return await deleteUserMemo(input.data.memoId, ready.operatorId)
            ? privateJson({ removed: true })
            : privateJson({ error: 'Memo not found' }, 404);
    } catch {
        return privateJson({ error: 'Memo unavailable' }, 503);
    }
}
