import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { AdminConsoleCursorInvalidError, loadAdminOrders, loadAdminUsers, type AdminUserRow } from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
    orderId: z.string().uuid().optional(),
    search: z.string().trim().min(1).max(100).optional(),
    cursor: z.string().min(1).max(256).optional(),
    pageSize: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).optional(),
}).strict();

const withdrawalJobSchema = z.object({
    account_id: z.string().uuid(),
    state: z.enum(['requested', 'objects_purged', 'database_purged', 'completed']),
    completed_at: z.string().datetime({ offset: true }).nullable(),
});

async function addWithdrawalState(rows: AdminUserRow[]): Promise<AdminUserRow[]> {
    const retired = rows.filter(row => row.lifecycle === 'retired').map(row => row.id);
    if (retired.length === 0) return rows;

    const { data, error } = await supabaseAdmin.from('account_deletion_jobs')
        .select('account_id, state, completed_at').in('account_id', retired);
    const parsed = z.array(withdrawalJobSchema).safeParse(data);
    if (error || !parsed.success) {
        return rows.map(row => row.lifecycle === 'retired' ? { ...row, withdrawal_state: 'unknown' } : row);
    }

    const jobs = new Map(parsed.data.map(job => [job.account_id, job]));
    return rows.map(row => {
        const job = jobs.get(row.id);
        if (!job) return row;
        return {
            ...row,
            withdrawal_state: job.state === 'completed' ? 'completed' : 'in_progress',
            withdrawn_at: job.completed_at,
        };
    });
}

/** GET /api/admin/users — every users column plus order/lead totals, newest signup first. */
export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => params.getAll(key).length > 1)) {
        return privateJson({ error: 'Invalid user request' }, 400);
    }
    const parsed = querySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success) return privateJson({ error: 'Invalid user request' }, 400);
    const { orderId, search, cursor, pageSize } = parsed.data;
    if (orderId && (search || cursor || pageSize)) return privateJson({ error: 'Invalid user request' }, 400);
    try {
        if (orderId) {
            const orders = await loadAdminOrders(supabaseAdmin, { orderId, pageSize: 1 });
            const userId = orders.rows[0]?.userId;
            const user = userId ? await loadAdminUsers(supabaseAdmin, { userId, pageSize: 1 }) : null;
            const rows = user?.rows.filter(row => row.id === userId) ?? [];
            return privateJson({ rows: await addWithdrawalState(rows), nextCursor: null });
        }
        const page = await loadAdminUsers(supabaseAdmin, {
            search,
            cursor,
            pageSize: pageSize ? Number(pageSize) : 25,
        });
        return privateJson({ ...page, rows: await addWithdrawalState(page.rows) });
    } catch (error) {
        if (error instanceof AdminConsoleCursorInvalidError) return privateJson({ error: 'Invalid user request' }, 400);
        return privateJson({ error: 'User service unavailable' }, 503);
    }
}
