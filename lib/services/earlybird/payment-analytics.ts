import 'server-only';

import { z } from 'zod';
import { PAID_EARLYBIRD_PLAN_IDS } from '@/lib/domain/earlybird/catalog';
import { isDevUiTelemetryDisabled } from '@/lib/constants/dev-ui';
import { supabaseAdmin } from '@/lib/supabase/admin';

const paymentSchema = z.object({
    order_id: z.string().uuid(),
    user_id: z.string().uuid(),
    plan_id: z.enum(PAID_EARLYBIRD_PLAN_IDS),
    amount_krw: z.number().int().positive(),
    paid_at: z.string().refine(value => Number.isFinite(Date.parse(value))),
    lease_until: z.string(),
});

export async function deliverEarlybirdPaymentAnalytics(
    options: { orderId?: string; limit?: number } = {},
): Promise<number> {
    const key = process.env.AMPLITUDE_API_KEY?.trim()
        || process.env.NEXT_PUBLIC_AMPLITUDE_API_KEY?.trim();
    if (process.env.VERCEL_ENV !== 'production' || !key || isDevUiTelemetryDisabled()) return 0;

    const result = await supabaseAdmin.rpc('claim_earlybird_payment_analytics', {
        p_order_id: options.orderId ?? null,
        p_limit: options.limit ?? 25,
    });
    if (result.error) throw new Error('PAYMENT_ANALYTICS_CLAIM_FAILED');
    const parsed = z.array(paymentSchema).safeParse(result.data);
    if (!parsed.success) throw new Error('PAYMENT_ANALYTICS_CLAIM_INVALID');
    if (parsed.data.length === 0) return 0;

    const events = parsed.data.map(payment => ({
        user_id: payment.user_id,
        event_type: 'earlybird_payment_approved',
        time: Date.parse(payment.paid_at),
        insert_id: `groble-payment-approved:${payment.order_id}`,
        event_properties: {
            plan_id: payment.plan_id,
            amount_krw: payment.amount_krw,
            traffic_class: 'external',
        },
    }));

    const response = await fetch('https://api2.amplitude.com/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_key: key, events }),
        signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error('PAYMENT_ANALYTICS_UPLOAD_FAILED');
    const acknowledgement = z.object({ events_ingested: z.number() }).safeParse(await response.json());
    if (!acknowledgement.success || acknowledgement.data.events_ingested !== events.length) {
        throw new Error('PAYMENT_ANALYTICS_UPLOAD_INCOMPLETE');
    }

    const results = await Promise.all(parsed.data.map(payment => supabaseAdmin.rpc(
        'mark_earlybird_payment_analytics_sent',
        { p_order_id: payment.order_id, p_lease_until: payment.lease_until },
    )));
    if (results.some(result => result.error || result.data !== true)) {
        throw new Error('PAYMENT_ANALYTICS_ACK_FAILED');
    }
    return results.length;
}
