import { z } from 'zod';
import {
    EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION,
    PAID_EARLYBIRD_PLAN_IDS,
} from '@/lib/domain/earlybird/catalog';
import { supabaseAdmin } from '@/lib/supabase/admin';

const candidateSchema = z.object({
    order_id: z.string().uuid(),
    purchase: z.object({
        user_id: z.string().uuid(),
        plan_id: z.enum(PAID_EARLYBIRD_PLAN_IDS),
    }),
});
const waitingCapacitySchema = z.object({ waiting: z.literal(true) });

export async function loadWaitingEarlybirdOrder(userId: string) {
    const { data, error } = await supabaseAdmin
        .from('earlybird_fulfillments')
        .select('order_id, purchase:earlybird_orders!inner(user_id, plan_id)')
        .eq('purchase.user_id', userId)
        .eq('purchase.status', 'paid')
        .eq('purchase.disclosure_version', EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION)
        .in('status', ['awaiting_operator', 'admission_pending', 'retryable_failure'])
        .is('capacity_acquired_at', null)
        .not('capacity_queued_at', 'is', null)
        .lte('next_attempt_at', new Date().toISOString())
        .order('capacity_queued_at')
        .order('order_id');

    if (error) throw new Error('WAITING_EARLYBIRD_ORDER_LOOKUP_FAILED');

    for (const row of data ?? []) {
        const candidate = candidateSchema.safeParse(row);
        if (!candidate.success || candidate.data.purchase.user_id !== userId) continue;
        const { order_id: orderId, purchase: { plan_id: planId } } = candidate.data;
        const capacity = await supabaseAdmin.rpc('load_paid_analysis_capacity_v1', {
            p_order_id: orderId,
            p_user_id: userId,
        });
        if (capacity.error) throw new Error('WAITING_EARLYBIRD_CAPACITY_LOOKUP_FAILED');
        if (waitingCapacitySchema.safeParse(capacity.data).success) return { orderId, planId };
    }
    return null;
}
