import { NextResponse } from 'next/server';
import { deliverEarlybirdPaymentAnalytics } from '@/lib/services/earlybird/payment-analytics';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(request: Request): Promise<NextResponse> {
    const expected = process.env.CRON_SECRET;
    if (!expected || request.headers.get('authorization') !== `Bearer ${expected}`) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const sent = await deliverEarlybirdPaymentAnalytics({ limit: 100 });
        return NextResponse.json({ sent });
    } catch {
        return NextResponse.json({ code: 'PAYMENT_ANALYTICS_DELIVERY_FAILED' }, { status: 502 });
    }
}
