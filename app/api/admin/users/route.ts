import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { AdminConsoleCursorInvalidError, loadAdminOrders, loadAdminUsers } from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
    orderId: z.string().uuid().optional(),
    search: z.string().trim().min(1).max(100).optional(),
    cursor: z.string().min(1).max(256).optional(),
    pageSize: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).optional(),
}).strict();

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
            const user = userId ? await loadAdminUsers(supabaseAdmin, { search: userId, pageSize: 1 }) : null;
            return privateJson({ rows: user?.rows.filter(row => row.id === userId) ?? [], nextCursor: null });
        }
        return privateJson(await loadAdminUsers(supabaseAdmin, {
            search,
            cursor,
            pageSize: pageSize ? Number(pageSize) : 25,
        }));
    } catch (error) {
        if (error instanceof AdminConsoleCursorInvalidError) return privateJson({ error: 'Invalid user request' }, 400);
        return privateJson({ error: 'User service unavailable' }, 503);
    }
}
