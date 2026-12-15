import {
    EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION,
    PAID_EARLYBIRD_PLAN_IDS,
    type PaidEarlybirdPlanId,
} from '@/lib/domain/earlybird/catalog';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { loadEarlybirdFinalAnalysisFailures } from './order-status';

// Mirrors the paid/analysis_in_progress window during which an earlybird
// order has no analysis_requests row yet: fulfillment creates that row later,
// so this is the only signal the archive has for "결과 대기 중" cards.
const AWAITING_DELIVERY_STATUSES = ['paid', 'analysis_in_progress'] as const;

const awaitingOrderRowSchema = z.object({
    id: z.string().uuid(),
    user_id: z.string().uuid(),
    target_instagram_id: z.string().min(1).max(30),
    plan_id: z.enum(PAID_EARLYBIRD_PLAN_IDS),
    result_request_id: z.string().uuid().nullable(),
    disclosure_version: z.string(),
    paid_at: z.string().datetime({ offset: true }).nullable(),
    created_at: z.string().datetime({ offset: true }),
});

export interface AwaitingEarlybirdDelivery {
    orderId: string;
    targetInstagramId: string;
    planId: PaidEarlybirdPlanId;
    createdAt: string | null;
    resultRequestId: string | null;
    analysisFailed?: true;
    automaticDelivery?: true;
}

export class AwaitingEarlybirdDeliveryLookupError extends Error {
    constructor() {
        super('AWAITING_EARLYBIRD_DELIVERY_LOOKUP_FAILED');
        this.name = 'AwaitingEarlybirdDeliveryLookupError';
    }
}

const awaitingReturnOrderSchema = awaitingOrderRowSchema.pick({ id: true, user_id: true, plan_id: true })
    .extend({ status: z.enum(AWAITING_DELIVERY_STATUSES) });

export async function hasMultipleAwaitingEarlybirdDeliveries(
    userId: string,
    planId?: PaidEarlybirdPlanId,
): Promise<boolean> {
    let query = supabaseAdmin
        .from('earlybird_orders')
        .select('id, user_id, plan_id, status')
        .eq('user_id', userId)
        .in('status', AWAITING_DELIVERY_STATUSES);
    if (planId) query = query.eq('plan_id', planId);

    const { data, error } = await query.limit(2);
    if (error) throw new AwaitingEarlybirdDeliveryLookupError();

    const orderIds = new Set<string>();
    for (const row of data ?? []) {
        const order = awaitingReturnOrderSchema.safeParse(row);
        if (order.success && order.data.user_id === userId && (!planId || order.data.plan_id === planId)) {
            orderIds.add(order.data.id);
        }
    }
    return orderIds.size > 1;
}

export async function listAwaitingEarlybirdDeliveries(
    userId: string
): Promise<readonly AwaitingEarlybirdDelivery[]> {
    const { data, error } = await supabaseAdmin
        .from('earlybird_orders')
        .select('id, user_id, target_instagram_id, plan_id, result_request_id, disclosure_version, paid_at, created_at')
        .eq('user_id', userId)
        .in('status', AWAITING_DELIVERY_STATUSES);

    if (error) throw new AwaitingEarlybirdDeliveryLookupError();
    if (!data) return [];

    const deliveries: AwaitingEarlybirdDelivery[] = [];
    const boundPaidOrderIds: string[] = [];
    for (const row of data) {
        const parsed = awaitingOrderRowSchema.safeParse(row);
        // supabaseAdmin bypasses RLS, so the .eq('user_id', ...) filter above is
        // only a query hint, not a security boundary. This per-row recheck is
        // the real boundary — mirrors loadLatestEarlybirdOrder in order-status.ts.
        if (!parsed.success || parsed.data.user_id !== userId) continue;

        const order = parsed.data;
        if (order.result_request_id && order.paid_at) boundPaidOrderIds.push(order.id);
        deliveries.push(Object.freeze({
            orderId: order.id,
            targetInstagramId: order.target_instagram_id,
            planId: order.plan_id,
            createdAt: order.paid_at ?? order.created_at,
            resultRequestId: order.result_request_id,
            ...(order.paid_at && order.disclosure_version === EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION
                ? { automaticDelivery: true as const }
                : {}),
        }));
    }
    const failed = new Set<string>();
    for (let index = 0; index < boundPaidOrderIds.length; index += 50) {
        const outcomes = await loadEarlybirdFinalAnalysisFailures(boundPaidOrderIds.slice(index, index + 50), userId);
        outcomes.forEach((_outcome, orderId) => failed.add(orderId));
    }
    return deliveries.map(order => (failed.has(order.orderId) ? { ...order, analysisFailed: true } : order));
}
