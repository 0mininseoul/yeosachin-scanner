import { z } from 'zod';
import {
    EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION,
    PAID_EARLYBIRD_PLAN_IDS,
} from '@/lib/domain/earlybird/catalog';
import { supabaseAdmin } from '@/lib/supabase/admin';

const candidateSchema = z.object({
    id: z.string().uuid(),
    user_id: z.string().uuid(),
    plan_id: z.enum(PAID_EARLYBIRD_PLAN_IDS),
});
// The owner status RPC supplies a position only when the order is due.
// This excludes held orders even when their stored waiting flag is true.
const waitingCapacitySchema = z.object({
    waiting: z.literal(true),
    queuePosition: z.number().int().positive(),
});

export async function loadWaitingEarlybirdOrder(userId: string) {
    const { data, error } = await supabaseAdmin
        .from('earlybird_orders')
        .select('id, user_id, plan_id')
        .eq('user_id', userId)
        .eq('status', 'paid')
        .eq('disclosure_version', EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION)
        .order('paid_at')
        .order('id');

    if (error) throw new Error('WAITING_EARLYBIRD_ORDER_LOOKUP_FAILED');

    for (const row of data ?? []) {
        const candidate = candidateSchema.safeParse(row);
        if (!candidate.success || candidate.data.user_id !== userId) continue;
        const { id: orderId, plan_id: planId } = candidate.data;
        const capacity = await supabaseAdmin.rpc('load_paid_analysis_capacity_v1', {
            p_order_id: orderId,
            p_user_id: userId,
        });
        if (capacity.error) throw new Error('WAITING_EARLYBIRD_CAPACITY_LOOKUP_FAILED');
        if (waitingCapacitySchema.safeParse(capacity.data).success) return { orderId, planId };
    }
    return null;
}
