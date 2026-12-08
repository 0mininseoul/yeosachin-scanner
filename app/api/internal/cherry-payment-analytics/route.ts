import { NextResponse } from 'next/server';
import { deliverCherryPaymentAnalytics } from '@/lib/services/cherry/payment-analytics';

export const runtime = 'nodejs';
export const maxDuration = 60;

/** Daily backstop for Cherry payment events the payment paths did not get to send; resends are dropped by insert_id. */
export async function GET(request: Request): Promise<NextResponse> {
    const expected = process.env.CRON_SECRET;
    if (!expected || request.headers.get('authorization') !== `Bearer ${expected}`) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const sent = await deliverCherryPaymentAnalytics({ limit: 200 });
        return NextResponse.json({ sent });
    } catch {
        return NextResponse.json({ code: 'CHERRY_PAYMENT_ANALYTICS_DELIVERY_FAILED' }, { status: 502 });
    }
}
