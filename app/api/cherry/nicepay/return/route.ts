import { NextResponse } from 'next/server';
import { appRedirectUrlForRequest } from '@/lib/constants/app-url';
import { completeNicepay } from '@/lib/services/cherry/nicepay-billing';

export const maxDuration = 60;

export async function POST(request: Request) {
    const finish = (pay: string) => NextResponse.redirect(appRedirectUrlForRequest(request.url, '/cherry/home?pay=' + pay), {
        status: 303, headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' },
    });
    if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')
        || Number(request.headers.get('content-length')) > 16384) return finish('failed');
    try {
        const body = await request.text();
        if (body.length > 16384) return finish('failed');
        return finish(await completeNicepay(new URLSearchParams(body)));
    } catch {
        return finish('checking');
    }
}
