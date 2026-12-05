import 'server-only';

import { after } from 'next/server';
import { createEarlybirdCheckout } from './checkout';
import { earlybirdCheckoutRequestSchema } from './contracts';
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

function purchaseIntent(destination: URL, browserIntent: string) {
    const browser = new URL(browserIntent, destination.origin);
    if (browser.origin !== destination.origin || browser.pathname !== '/analyze'
        || destination.pathname !== '/analyze') return null;
    const fields = ['checkout', 'preflight', 'claim', 'plan', 'checkoutDisclosure'] as const;
    if (fields.some(field => destination.searchParams.getAll(field).length !== 1
        || browser.searchParams.getAll(field).length !== 1
        || destination.searchParams.get(field) !== browser.searchParams.get(field))) return null;
    if (browser.searchParams.get('checkout') !== '1' || !browser.searchParams.get('claim')) return null;
    const parsed = earlybirdCheckoutRequestSchema.safeParse({
        preflightId: browser.searchParams.get('preflight'),
        planId: browser.searchParams.get('plan'),
        disclosureAccepted: true,
        disclosureVersion: browser.searchParams.get('checkoutDisclosure'),
    });
    return parsed.success ? parsed.data : null;
}

/** The caller has verified the exchanged session and claimed this exact preflight. */
export async function continuePaidCheckoutAfterOAuth(input: {
    request: Request;
    destination: URL;
    browserIntent: string;
    userId: string;
    context: OperationalRequestContext;
}) {
    const intent = purchaseIntent(input.destination, input.browserIntent);
    if (!intent) return null;
    const { preflightId, planId, disclosureVersion } = intent;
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
        const url = await resolveGrobleCheckoutRedirect(input.userId, { orderId: order.orderId, planId });
        if (!url) return null;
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
        return { url, orderId: order.orderId, planId, preflightId, amountKrw: fields.amount_krw };
    } catch {
        emitCheckoutEvent({
            event: 'earlybird.checkout_failed', severity: 'warn',
            fields: { ...fields, disposition: 'rejected', error_code: 'VALIDATION_ERROR' },
        });
        return null;
    }
}
