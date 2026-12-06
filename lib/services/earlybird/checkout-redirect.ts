import 'server-only';

import { loadCurrentEarlybirdCheckoutPhone, recoverEarlybirdCheckout } from './checkout';
import { earlybirdStore } from './store';
import type { EarlybirdCheckoutPlanId } from './checkout-continuation';
import { getGrobleCheckoutUrl, readGrobleConfig } from '@/lib/services/groble/config';

/** Revalidate the exact pending order immediately before an external redirect. */
export async function resolveGrobleCheckoutRedirect(
    userId: string,
    { orderId, planId }: { orderId: string; planId: EarlybirdCheckoutPlanId },
): Promise<string | null> {
    const order = await earlybirdStore.findCheckoutForRedirect(userId, orderId, planId);
    if (!order || order.planId !== planId) return null;

    const currentPhone = await loadCurrentEarlybirdCheckoutPhone(userId);
    const recovered = await recoverEarlybirdCheckout({
        userId, preflightId: order.preflightId, planId,
        targetInstagramId: order.targetInstagramId, currentPhone,
    });
    if (recovered.orderId !== order.orderId || !order.sellerReference) return null;
    return getGrobleCheckoutUrl(planId, order.sellerReference, readGrobleConfig());
}
