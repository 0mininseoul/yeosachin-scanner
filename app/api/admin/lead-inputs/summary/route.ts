import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import {
    leadMappingStatusSchema,
    loadAdminPreflightDistribution,
    type AdminPreflightDistributionQuery,
} from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';

export const dynamic = 'force-dynamic';

const ALLOWED_KEYS = new Set(['mappingStatus', 'from', 'to']);
const dateTime = z.string().datetime({ offset: true });

function parseQuery(url: string): AdminPreflightDistributionQuery {
    const params = new URL(url).searchParams;
    for (const key of params.keys()) {
        if (!ALLOWED_KEYS.has(key) || params.getAll(key).length > 1) throw new Error('INVALID_QUERY');
    }
    const mappingStatus = params.get('mappingStatus');
    const from = params.get('from') === null ? undefined : dateTime.parse(params.get('from'));
    const to = params.get('to') === null ? undefined : dateTime.parse(params.get('to'));
    if (from && to && Date.parse(from) >= Date.parse(to)) throw new Error('INVALID_QUERY');
    return {
        mappingStatus: mappingStatus === null ? undefined : leadMappingStatusSchema.parse(mappingStatus),
        from,
        to,
    };
}

/** GET /api/admin/lead-inputs/summary — preflight outcome distribution for the Preflight view. */
export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    let query: AdminPreflightDistributionQuery;
    try {
        query = parseQuery(request.url);
    } catch {
        return privateJson({ error: 'Invalid distribution request' }, 400);
    }
    try {
        return privateJson(await loadAdminPreflightDistribution(supabaseAdmin, query));
    } catch {
        return privateJson({ error: 'Distribution service unavailable' }, 503);
    }
}
