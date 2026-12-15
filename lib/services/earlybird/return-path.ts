import { z } from 'zod';
import { isPaidEarlybirdPlanId, type PaidEarlybirdPlanId } from '@/lib/domain/earlybird/catalog';

const orderIdSchema = z.string().uuid();

type EarlybirdReturnSelection = {
    planId?: PaidEarlybirdPlanId;
    orderId?: string;
};

export function earlybirdReturnSelection(plan: unknown, order: unknown): EarlybirdReturnSelection {
    if (typeof plan !== 'string' || !isPaidEarlybirdPlanId(plan)) return {};
    const orderId = orderIdSchema.safeParse(order);
    return { planId: plan, orderId: orderId.success ? orderId.data.toLowerCase() : undefined };
}

export function earlybirdReturnQuerySelection(query: URLSearchParams): EarlybirdReturnSelection {
    const plans = query.getAll('plan');
    const orderIds = query.getAll('orderId');
    return earlybirdReturnSelection(plans.length === 1 ? plans[0] : undefined, orderIds.length === 1 ? orderIds[0] : undefined);
}

export function earlybirdReturnPath({ planId, orderId }: EarlybirdReturnSelection): string {
    if (!planId) return '/earlybird';

    const query = new URLSearchParams({ plan: planId });
    if (orderId) query.set('orderId', orderId);
    return `/earlybird?${query}`;
}
