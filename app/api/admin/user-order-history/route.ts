import { adminUserOrderHistoryQuerySchema } from '@/lib/contracts/admin-user-order-history';
import { AdminConsoleCursorInvalidError, loadAdminUserOrderHistory } from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { supabaseAdmin } from '@/lib/supabase/admin';

export async function POST(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;

    const input = adminUserOrderHistoryQuerySchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return privateJson({ error: 'Invalid user order history request' }, 400);

    try {
        return privateJson(await loadAdminUserOrderHistory(supabaseAdmin, input.data));
    } catch (error) {
        if (error instanceof AdminConsoleCursorInvalidError) {
            return privateJson({ error: 'Invalid user order history request' }, 400);
        }
        return privateJson({ error: 'User order history unavailable' }, 503);
    }
}
