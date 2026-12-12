import 'server-only';

import { z } from 'zod';
import { isDevUiTelemetryDisabled } from '@/lib/constants/dev-ui';
import { supabaseAdmin } from '@/lib/supabase/admin';

export const CHERRY_PAYMENT_APPROVED_EVENT = 'cherry_payment_approved';

/**
 * A webhook can arrive late or twice and an upload can fail, so recently paid or approved payments are sent
 * again; Amplitude drops a repeated insert_id for seven days, which is why nothing paid earlier is resent.
 */
const RESEND_MS = 48 * 3_600_000;
const DEDUP_SAFE_MS = 6 * 86_400_000;

const paymentSchema = z.object({
    id: z.string().uuid(),
    user_id: z.string().uuid(),
    cycle: z.number().int().positive(),
    provider: z.enum(['groble', 'toss', 'nicepay']),
    offer_code: z.string().max(64),
    amount_krw: z.number().int().positive(),
    paid_at: z.string().refine(value => Number.isFinite(Date.parse(value))),
    provider_payment_id: z.string().max(256).nullable(),
    variant: z.enum(['bf', 'crush', 'ex']).nullable(),
    source: z.string().max(32).nullable(),
});

type CherryPaidRow = z.infer<typeof paymentSchema>;

/**
 * The payment as one Amplitude event. Ad arm and channel are the ones recorded on the payment at checkout;
 * the channel is `attribution_source`, not the landing's per-visit `source`.
 */
export function cherryPaymentEvent(payment: Omit<CherryPaidRow, 'provider_payment_id'>) {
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
            ...(payment.source ? { attribution_source: payment.source } : {}),
        },
    };
}

/** The provider's payment events that carry what was actually charged; cancel and end events share the payment ID with 0원. */
const CHARGE_EVENT_TYPES = ['payment.completed', 'subscription_payment.completed'] as const;

/**
 * Only real revenue counts, as for the analyzer's payments: an external member who is not a Cherry tester,
 * charged more than 0원. The payment keeps its list price even when a coupon (or an operator-approved partial
 * charge) changed it, so the amount comes from the provider's completed event when there is one.
 */
export function cherryReportablePayments<Row extends Pick<CherryPaidRow, 'user_id' | 'provider_payment_id' | 'amount_krw'>>(
    rows: readonly Row[],
    known: { externalUsers: ReadonlySet<string>; testers: ReadonlySet<string>; charged: ReadonlyMap<string, number> },
): Row[] {
    return rows.flatMap(row => {
        if (!known.externalUsers.has(row.user_id) || known.testers.has(row.user_id)) return [];
        const charged = row.provider_payment_id ? known.charged.get(row.provider_payment_id) : undefined;
        if (charged === undefined) return [row];
        return charged > 0 ? [{ ...row, amount_krw: charged }] : [];
    });
}

async function loadKnown(rows: readonly CherryPaidRow[], receivedSince: string) {
    const users = [...new Set(rows.map(row => row.user_id))];
    const paymentIds = rows.flatMap(row => row.provider_payment_id ? [row.provider_payment_id] : []);
    const [external, settings, completed] = await Promise.all([
        supabaseAdmin.from('users').select('id').in('id', users).eq('traffic_class', 'external'),
        supabaseAdmin.from('cherry_settings').select('tester_user_ids').eq('id', true).single(),
        paymentIds.length === 0 ? { data: [], error: null }
            : supabaseAdmin.from('cherry_payment_events').select('provider_payment_id, amount_krw').in('provider_payment_id', paymentIds)
                .in('event_type', [...CHARGE_EVENT_TYPES]).gte('received_at', receivedSince),
    ]);
    if (external.error || settings.error || completed.error) throw new Error('CHERRY_PAYMENT_ANALYTICS_READ_FAILED');
    const testers = (settings.data as { tester_user_ids?: unknown } | null)?.tester_user_ids;
    const charged = new Map<string, number>();
    for (const event of (completed.data ?? []) as { provider_payment_id: unknown; amount_krw: unknown }[]) {
        const amount = Number(event.amount_krw);
        if (typeof event.provider_payment_id !== 'string' || !Number.isInteger(amount) || amount < 0) continue;
        // A repeated delivery carries the same amount; the smaller one is never an overstatement.
        charged.set(event.provider_payment_id, Math.min(amount, charged.get(event.provider_payment_id) ?? amount));
    }
    return {
        externalUsers: new Set((external.data ?? []).map(row => String((row as { id: unknown }).id))),
        testers: new Set(Array.isArray(testers) ? testers.map(String) : []),
        charged,
    };
}

/**
 * Sends Cherry payments paid or approved in the last two days to Amplitude from the server, since the browser
 * leaves for Groble or Toss and may never come back to send it. The payment paths call it right away and a
 * daily cron catches the rest (failed uploads, Toss renewals, reconciled and operator-approved payments).
 * Best-effort: callers ignore failures.
 */
export async function deliverCherryPaymentAnalytics(options: { now?: number; limit?: number } = {}): Promise<number> {
    const key = process.env.AMPLITUDE_API_KEY?.trim() || process.env.NEXT_PUBLIC_AMPLITUDE_API_KEY?.trim();
    if (process.env.VERCEL_ENV !== 'production' || !key || isDevUiTelemetryDisabled()) return 0;

    const now = options.now ?? Date.now();
    const since = new Date(now - RESEND_MS).toISOString();
    const dedupSafe = new Date(now - DEDUP_SAFE_MS).toISOString();
    const { data, error } = await supabaseAdmin.from('cherry_payments')
        .select('id, user_id, cycle, provider, offer_code, amount_krw, paid_at, provider_payment_id, variant, source')
        .eq('granted', true).in('status', ['paid', 'partially_refunded', 'refunded'])
        .gte('paid_at', dedupSafe).or(`paid_at.gte."${since}",updated_at.gte."${since}"`)
        .order('paid_at', { ascending: false }).limit(options.limit ?? 25);
    if (error) throw new Error('CHERRY_PAYMENT_ANALYTICS_READ_FAILED');
    const parsed = z.array(paymentSchema).safeParse(data ?? []);
    if (!parsed.success) throw new Error('CHERRY_PAYMENT_ANALYTICS_INVALID');
    if (parsed.data.length === 0) return 0;

    // A completed event arrives after its paid_at; a day of slack covers clock differences.
    const receivedSince = new Date(now - DEDUP_SAFE_MS - 86_400_000).toISOString();
    const reportable = cherryReportablePayments(parsed.data, await loadKnown(parsed.data, receivedSince));
    if (reportable.length === 0) return 0;
    const events = reportable.map(cherryPaymentEvent);
    const response = await fetch('https://api2.amplitude.com/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_key: key, events }),
        signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error('CHERRY_PAYMENT_ANALYTICS_UPLOAD_FAILED');
    return events.length;
}
