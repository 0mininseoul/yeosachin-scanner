import { z } from 'zod';
import { loadCommonUserCherry } from '@/lib/services/admin/common-users';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';

export const dynamic = 'force-dynamic';

const querySchema = z.object({ userId: z.string().uuid() }).strict();

/** GET /api/admin/common-users/cherry?userId= — the person's Cherry subscriptions with payments and refunds. */
export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const params = new URL(request.url).searchParams;
    const parsed = querySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || params.getAll('userId').length !== 1) return privateJson({ error: 'Invalid request' }, 400);
    try {
        return privateJson(await loadCommonUserCherry(parsed.data.userId));
    } catch {
        return privateJson({ error: 'Cherry records unavailable' }, 503);
    }
}
