import { z } from 'zod';
import { adminResultFeedbackRowSchema } from '@/lib/contracts/admin-result-feedback';
import { decodeLeadCursor, encodeLeadCursor } from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { supabaseAdmin } from '@/lib/supabase/admin';

const PAGE_SIZE = 25;

export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;

    let cursor: ReturnType<typeof decodeLeadCursor> | undefined;
    try {
        const cursors = new URL(request.url).searchParams.getAll('cursor');
        if (cursors.length > 1 || (cursors[0]?.length ?? 0) > 256) throw new Error('Invalid feedback cursor');
        if (cursors.length === 1) cursor = decodeLeadCursor(cursors[0]!);
    } catch {
        return privateJson({ error: 'Invalid feedback cursor' }, 400);
    }

    try {
        let query = supabaseAdmin.from('result_feedback').select('id,request_id,body,created_at')
            .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(PAGE_SIZE + 1);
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
