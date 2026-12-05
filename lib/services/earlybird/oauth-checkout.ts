import 'server-only';

import { after } from 'next/server';
import { createEarlybirdCheckout } from './checkout';
import type { EarlybirdCheckoutRequest } from './contracts';
import { resolveGrobleCheckoutRedirect } from './checkout-redirect';
import { classifyClientDevice } from '@/lib/services/admin/client-signals';
import { EARLYBIRD_PLAN_CATALOG } from '@/lib/domain/earlybird/catalog';
import type { OperationalRequestContext } from '@/lib/observability/request';
import { operationalLogger } from '@/lib/observability/server';
import { supabaseAdmin } from '@/lib/supabase/admin';

function emitCheckoutEvent(event: Parameters<typeof operationalLogger.emit>[0]): void {
    try {
        operationalLogger.emit(event);
    } catch {
        // Telemetry is independent of checkout.
    }
}

/** The caller has verified the exchanged session and claimed this exact preflight. */
export async function continuePaidCheckoutAfterOAuth(input: {
    request: Request;
    intent: EarlybirdCheckoutRequest;
    userId: string;
    context: OperationalRequestContext;
}) {
    const { preflightId, planId, disclosureVersion } = input.intent;
    const fields = {
        ...input.context,
        user_id: input.userId,
        preflight_id: preflightId,
        plan_id: planId,
        amount_krw: EARLYBIRD_PLAN_CATALOG[planId].earlybirdAmountKrw,
        operation: 'checkout' as const,
    };
    try {
        const order = await createEarlybirdCheckout({ userId: input.userId, preflightId, planId, disclosureVersion });
        emitCheckoutEvent({
            event: 'earlybird.checkout_created',
            severity: 'info',
            fields: { ...fields, order_id: order.orderId, disposition: order.created ? 'accepted' : 'exists' },
        });
        const continuation = { orderId: order.orderId, planId };
        const url = await resolveGrobleCheckoutRedirect(input.userId, continuation).catch(() => null);
        if (!url) {
            // The order status page can resume this exact order and record the user's retry.
            const query = new URLSearchParams({ plan: planId, orderId: order.orderId });
            return { kind: 'retry' as const, url: `/earlybird?${query}` };
        }
        emitCheckoutEvent({
            event: 'earlybird.checkout_redirected', severity: 'info',
            fields: { ...input.context, plan_id: planId, operation: 'checkout', disposition: 'redirected' },
        });
        const deviceLabel = classifyClientDevice(input.request.headers.get('user-agent'));
        try {
            if (deviceLabel) after(async () => {
                try {
                    await supabaseAdmin.rpc('set_earlybird_order_client_device', {
                        p_user_id: input.userId, p_order_id: order.orderId, p_label: deviceLabel,
                    });
                } catch {
                    // Device reporting is optional.
                }
            });
        } catch {
            // A failed background schedule must not change the checkout response.
        }
        return { kind: 'external' as const, url, planId, preflightId, amountKrw: fields.amount_krw };
    } catch {
        emitCheckoutEvent({
            event: 'earlybird.checkout_failed', severity: 'warn',
            fields: { ...fields, disposition: 'rejected', error_code: 'VALIDATION_ERROR' },
        });
        return null;
    }
}
