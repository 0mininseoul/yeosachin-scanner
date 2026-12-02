import { z } from 'zod';
import type { OrderProviderCosts } from '@/lib/contracts/order-provider-costs';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { supabaseAdmin } from '@/lib/supabase/admin';

const amount = z.number().nonnegative();
const count = z.number().int().nonnegative();
const snapshotSchema = z.object({
    total_known_cost_usd: amount,
    total_conservative_cost_usd: amount,
    directly_attributable_cost_complete: z.boolean(),
    usage_unknown: z.boolean(),
    provider_actual_total_usd: amount,
    preflight_coverage_unknown: z.boolean(),
    preflight_attribution_gap_count: count,
    preflight_usage_unknown_count: count,
    provider_active_count: count,
    provider_usage_unknown_count: count,
    provider_coverage_gap_count: count,
    metered_estimated_cost_usd: amount,
    ai_reserved_count: count,
    ai_usage_unknown_count: count,
    ai_coverage_gap_count: count,
    vertex_budget_unmatched_count: count,
    vertex_budget_usage_unknown_count: count,
    vertex_budget_duplicate_count: count,
    vertex_budget_mismatch_count: count,
    vertex_budget_coverage_gap_count: count,
});

function providerCost(knownUsd: number, partial: boolean) {
    return { knownUsd: partial && knownUsd === 0 ? null : knownUsd, partial };
}

export async function GET(_request: Request, { params }: { params: Promise<{ requestId: string }> }) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const { requestId } = await params;
    if (!z.string().uuid().safeParse(requestId).success) return privateJson({ error: 'Invalid audit request' }, 400);

    try {
        const { data, error } = await supabaseAdmin.from('analysis_v2_cost_rollup_history')
            .select(Object.keys(snapshotSchema.shape).join(','))
            .eq('request_id', requestId)
            .maybeSingle();
        if (error) throw error;
        if (data === null) return privateJson(null);
        const row = snapshotSchema.parse(data);
        const apifyPartial = row.preflight_coverage_unknown || row.preflight_attribution_gap_count > 0
            || row.preflight_usage_unknown_count > 0 || row.provider_active_count > 0
            || row.provider_usage_unknown_count > 0 || row.provider_coverage_gap_count > 0;
        const vertexPartial = row.ai_reserved_count > 0 || row.ai_usage_unknown_count > 0 || row.ai_coverage_gap_count > 0
            || row.vertex_budget_unmatched_count > 0 || row.vertex_budget_usage_unknown_count > 0
            || row.vertex_budget_duplicate_count > 0 || row.vertex_budget_mismatch_count > 0 || row.vertex_budget_coverage_gap_count > 0;
        const costs: OrderProviderCosts = {
            total: {
                ...providerCost(row.total_known_cost_usd, row.usage_unknown || !row.directly_attributable_cost_complete),
                conservativeUsd: row.total_conservative_cost_usd,
            },
            // Both logical providers in the paid run ledgers, Apify and CoderX, bill through Apify.
            apify: providerCost(row.provider_actual_total_usd, apifyPartial),
            vertex: providerCost(row.metered_estimated_cost_usd, vertexPartial),
        };
        return privateJson(costs);
    } catch {
        return privateJson({ error: 'Order costs unavailable' }, 503);
    }
}
