import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { AdminConsoleCursorInvalidError, loadAdminOrders, loadAdminUsers } from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
    orderId: z.string().uuid().optional(),
    search: z.string().trim().min(1).max(100).optional(),
    withdrawnOnly: z.literal('true').optional(),
    cursor: z.string().min(1).max(256).optional(),
    pageSize: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).optional(),
}).strict();

const exactUserQuerySchema = z.object({
    userId: z.string().trim().uuid().transform(id => id.toLowerCase()),
    withdrawnOnly: z.boolean().optional(),
}).strict();

async function exactUserResponse(userId: string, withdrawnOnly?: boolean) {
    const { rows } = await loadAdminUsers(supabaseAdmin, { userId, withdrawnOnly, pageSize: 1 });
    return privateJson({ rows: rows.filter(row => row.id === userId), nextCursor: null });
}

export async function POST(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const input = exactUserQuerySchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return privateJson({ error: 'Invalid user request' }, 400);
    try {
        return await exactUserResponse(input.data.userId, input.data.withdrawnOnly);
    } catch {
        return privateJson({ error: 'User service unavailable' }, 503);
    }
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
    const { orderId, search, cursor, pageSize, withdrawnOnly } = parsed.data;
    if (orderId && (search || cursor || pageSize || withdrawnOnly)) return privateJson({ error: 'Invalid user request' }, 400);
    try {
        if (orderId) {
            const orders = await loadAdminOrders(supabaseAdmin, { orderId, pageSize: 1 });
            const userId = orders.rows[0]?.userId;
            return userId ? await exactUserResponse(userId) : privateJson({ rows: [], nextCursor: null });
        }
        return privateJson(await loadAdminUsers(supabaseAdmin, {
            search,
            cursor,
            withdrawnOnly: withdrawnOnly === 'true',
            pageSize: pageSize ? Number(pageSize) : 25,
        }));
    } catch (error) {
        if (error instanceof AdminConsoleCursorInvalidError) return privateJson({ error: 'Invalid user request' }, 400);
        return privateJson({ error: 'User service unavailable' }, 503);
    }
}
