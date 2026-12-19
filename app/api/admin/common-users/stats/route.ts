import { loadCommonUserStats } from '@/lib/services/admin/common-users';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { supabaseAdmin } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

/** GET /api/admin/common-users/stats — both services' totals, 30-day trends and gender × age. */
export async function GET() {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    try {
        return privateJson(await loadCommonUserStats(supabaseAdmin));
    } catch {
        return privateJson({ error: 'User stats unavailable' }, 503);
    }
}
