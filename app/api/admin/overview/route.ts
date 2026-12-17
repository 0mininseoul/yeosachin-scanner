import { supabaseAdmin } from '@/lib/supabase/admin';
import { loadConsoleOverview } from '@/lib/services/admin/console-overview';
import { loadCherryMemberJoins } from '@/lib/services/cherry/admin-member-stats';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';

export const dynamic = 'force-dynamic';

/** GET /api/admin/overview — KPI cards and daily/weekly chart series. */
export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const product = new URL(request.url).searchParams.get('product') ?? 'analyzer';
    if (product !== 'analyzer' && product !== 'cherry') return privateJson({ error: 'Invalid product' }, 400);
    try {
        return privateJson(await loadConsoleOverview({ client: supabaseAdmin, product, loadMemberJoins: loadCherryMemberJoins }));
    } catch {
        return privateJson({ error: 'Overview unavailable' }, 503);
    }
}
