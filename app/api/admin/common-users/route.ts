import { z } from 'zod';
import { COMMON_USER_SCOPES } from '@/lib/contracts/admin-common-users';
import { loadCommonUsers } from '@/lib/services/admin/common-users';
import { AdminConsoleCursorInvalidError, loadAdminOrders } from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { supabaseAdmin } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
    scope: z.enum(COMMON_USER_SCOPES).optional(),
    orderId: z.string().uuid().optional(),
    search: z.string().trim().min(1).max(100).optional(),
    withdrawnOnly: z.literal('true').optional(),
    cursor: z.string().min(1).max(256).optional(),
    pageSize: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).optional(),
}).strict();

const exactUserSchema = z.object({
    userId: z.string().trim().uuid().transform(id => id.toLowerCase()),
    scope: z.enum(COMMON_USER_SCOPES).optional(),
    withdrawnOnly: z.boolean().optional(),
}).strict();

async function exactUser(userId: string, scope: z.infer<typeof querySchema>['scope'] = 'all', withdrawnOnly?: boolean) {
    const { rows } = await loadCommonUsers(supabaseAdmin, { scope, userId, withdrawnOnly, pageSize: 1 });
    return privateJson({ rows: rows.filter(row => row.id === userId), nextCursor: null });
}

/** POST /api/admin/common-users — one person by user ID (the search box takes a pasted ID). */
export async function POST(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const input = exactUserSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return privateJson({ error: 'Invalid user request' }, 400);
    try {
        return await exactUser(input.data.userId, input.data.scope, input.data.withdrawnOnly);
    } catch {
        return privateJson({ error: 'User service unavailable' }, 503);
    }
}

/** GET /api/admin/common-users — both services' members, newest join first, or the customer of one order. */
export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => params.getAll(key).length > 1)) return privateJson({ error: 'Invalid user request' }, 400);
    const parsed = querySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success) return privateJson({ error: 'Invalid user request' }, 400);
    const { scope = 'all', orderId, search, cursor, pageSize, withdrawnOnly } = parsed.data;
    if (orderId && (search || cursor || pageSize || withdrawnOnly)) return privateJson({ error: 'Invalid user request' }, 400);
    try {
        if (orderId) {
            const orders = await loadAdminOrders(supabaseAdmin, { orderId, pageSize: 1 });
            const userId = orders.rows[0]?.userId;
            return userId ? await exactUser(userId) : privateJson({ rows: [], nextCursor: null });
        }
        return privateJson(await loadCommonUsers(supabaseAdmin, {
            scope, search, cursor, withdrawnOnly: withdrawnOnly === 'true', pageSize: pageSize ? Number(pageSize) : 25,
        }));
    } catch (error) {
        if (error instanceof AdminConsoleCursorInvalidError) return privateJson({ error: 'Invalid user request' }, 400);
        return privateJson({ error: 'User service unavailable' }, 503);
    }
}
