import { z } from 'zod';
import { adminResultFeedbackRowSchema } from '@/lib/contracts/admin-result-feedback';
import { decodeLeadCursor, encodeLeadCursor } from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { supabaseAdmin } from '@/lib/supabase/admin';

const PAGE_SIZE = 25;
const userFeedbackQuery = z.object({
    userId: z.string().uuid(),
    cursor: z.string().min(1).max(256).optional(),
}).strict();

export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;

    const cursors = new URL(request.url).searchParams.getAll('cursor');
    if (cursors.length > 1 || (cursors[0]?.length ?? 0) > 256) return privateJson({ error: 'Invalid feedback cursor' }, 400);
    return loadFeedback(cursors[0]);
}

export async function POST(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;

    const input = userFeedbackQuery.safeParse(await request.json().catch(() => null));
    if (!input.success) return privateJson({ error: 'Invalid feedback request' }, 400);
    return loadFeedback(input.data.cursor, input.data.userId);
}

async function loadFeedback(cursorValue?: string, userId?: string) {
    let cursor: ReturnType<typeof decodeLeadCursor> | undefined;
    try {
        if (cursorValue !== undefined) cursor = decodeLeadCursor(cursorValue);
    } catch {
        return privateJson({ error: 'Invalid feedback cursor' }, 400);
    }

    try {
        let query = supabaseAdmin.from('result_feedback').select('id,request_id,body,created_at')
            .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(PAGE_SIZE + 1);
        if (userId) query = query.eq('user_id', userId);
        if (cursor) {
            const { createdAt, id } = cursor;
            query = query.or(`created_at.lt.${createdAt},and(created_at.eq.${createdAt},id.lt.${id})`);
        }
        const { data, error } = await query;
        if (error) throw error;
        const fetched = z.array(adminResultFeedbackRowSchema).max(PAGE_SIZE + 1).parse(data);
        const rows = fetched.slice(0, PAGE_SIZE);
        const last = rows.at(-1);
        const nextCursor = last && fetched.length > PAGE_SIZE ? encodeLeadCursor(last.created_at, last.id) : null;
        return privateJson({ rows, nextCursor });
    } catch {
        return privateJson({ error: 'Result feedback unavailable' }, 503);
    }
}
