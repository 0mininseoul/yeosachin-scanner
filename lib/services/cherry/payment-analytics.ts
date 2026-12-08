import 'server-only';

import { z } from 'zod';
import { isDevUiTelemetryDisabled } from '@/lib/constants/dev-ui';
import { supabaseAdmin } from '@/lib/supabase/admin';

export const CHERRY_PAYMENT_APPROVED_EVENT = 'cherry_payment_approved';

/** A webhook can arrive late or twice; recent payments are resent and Amplitude drops repeats by insert_id. */
const LOOKBACK_MS = 48 * 3_600_000;

const paymentSchema = z.object({
    id: z.string().uuid(),
    user_id: z.string().uuid(),
    cycle: z.number().int().positive(),
    provider: z.enum(['groble', 'toss']),
    offer_code: z.string().max(64),
    amount_krw: z.number().int().positive(),
    paid_at: z.string().refine(value => Number.isFinite(Date.parse(value))),
    variant: z.enum(['bf', 'crush', 'ex']).nullable(),
    source: z.string().max(32).nullable(),
});

type CherryPaidRow = z.infer<typeof paymentSchema>;

/** The payment as one Amplitude event. Ad arm and channel are the ones recorded on the payment at checkout. */
export function cherryPaymentEvent(payment: CherryPaidRow) {
    return {
        user_id: payment.user_id,
        event_type: CHERRY_PAYMENT_APPROVED_EVENT,
        time: Date.parse(payment.paid_at),
        insert_id: `cherry-payment-approved:${payment.id}`,
        event_properties: {
            offer_code: payment.offer_code,
            amount_krw: payment.amount_krw,
            cycle: payment.cycle,
            renewal: payment.cycle > 1,
            payment_provider: payment.provider,
            ...(payment.variant ? { variant: payment.variant } : {}),
            ...(payment.source ? { source: payment.source } : {}),
        },
    };
}

/**
 * Sends Cherry payments approved in the last two days to Amplitude from the server, since the browser
 * leaves for Groble or Toss and may never come back to send it. Best-effort: callers ignore failures.
 */
export async function deliverCherryPaymentAnalytics(options: { now?: number; limit?: number } = {}): Promise<number> {
    const key = process.env.AMPLITUDE_API_KEY?.trim() || process.env.NEXT_PUBLIC_AMPLITUDE_API_KEY?.trim();
    if (process.env.VERCEL_ENV !== 'production' || !key || isDevUiTelemetryDisabled()) return 0;

    const since = new Date((options.now ?? Date.now()) - LOOKBACK_MS).toISOString();
    const { data, error } = await supabaseAdmin.from('cherry_payments')
        .select('id, user_id, cycle, provider, offer_code, amount_krw, paid_at, variant, source')
        .eq('granted', true).eq('status', 'paid').gte('paid_at', since)
        .order('paid_at', { ascending: false }).limit(options.limit ?? 25);
    if (error) throw new Error('CHERRY_PAYMENT_ANALYTICS_READ_FAILED');
    const parsed = z.array(paymentSchema).safeParse(data ?? []);
    if (!parsed.success) throw new Error('CHERRY_PAYMENT_ANALYTICS_INVALID');
    if (parsed.data.length === 0) return 0;

    const events = parsed.data.map(cherryPaymentEvent);
    const response = await fetch('https://api2.amplitude.com/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_key: key, events }),
        signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error('CHERRY_PAYMENT_ANALYTICS_UPLOAD_FAILED');
    return events.length;
}
