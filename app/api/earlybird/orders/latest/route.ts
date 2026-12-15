import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isPaidEarlybirdPlanId } from '@/lib/domain/earlybird/catalog';
import { createClient } from '@/lib/supabase/server';
import { loadWaitingEarlybirdOrder } from '@/lib/services/earlybird/waiting-order';
import {
    EarlybirdOrderLookupError,
    loadLatestEarlybirdOrder,
} from '@/lib/services/earlybird/order-status';
import {
    AccountPrincipalAdmissionError,
    requireActiveAccountClassification,
} from '@/lib/services/identity/account-principal-store';

function response(status: number, body: Record<string, unknown>): NextResponse {
    return NextResponse.json(body, {
        status,
        headers: {
            'Cache-Control': 'private, no-store, max-age=0',
            Vary: 'Cookie',
        },
    });
}

export async function GET(request: Request): Promise<NextResponse> {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
        return response(401, { code: 'UNAUTHORIZED', error: '로그인이 필요합니다.' });
    }

    try {
        await requireActiveAccountClassification(user.id);
    } catch (error) {
        if (error instanceof AccountPrincipalAdmissionError) {
            return response(403, {
                code: error.code,
                error: '이 계정은 현재 사용할 수 없습니다.',
            });
        }
        return response(503, {
            code: 'ORDER_LOOKUP_FAILED',
            error: '구매 상태를 불러오지 못했습니다.',
        });
    }

    const params = new URL(request.url).searchParams;
    if (params.get('view') === 'waiting') {
        try {
            return response(200, { order: await loadWaitingEarlybirdOrder(user.id) });
        } catch {
            return response(503, {
                code: 'ORDER_LOOKUP_FAILED',
                error: '구매 상태를 불러오지 못했습니다.',
            });
        }
    }

    const requestedPlan = params.get('plan');
    const selectedOrder = params.get('orderId');
    if (selectedOrder !== null && !z.string().uuid().safeParse(selectedOrder).success) {
        return response(400, { code: 'INVALID_ORDER', error: '주문을 확인해주세요.' });
    }
    if (requestedPlan !== null && !isPaidEarlybirdPlanId(requestedPlan)) {
        return response(400, { code: 'INVALID_PLAN', error: '플랜을 확인해주세요.' });
    }

    try {
        const order = await loadLatestEarlybirdOrder(user.id, requestedPlan ?? undefined, selectedOrder ?? undefined);
        if (!order) {
            return response(404, { code: 'ORDER_NOT_FOUND', error: '사전 구매 내역이 없습니다.' });
        }
        return response(200, { order });
    } catch (error) {
        if (error instanceof EarlybirdOrderLookupError) {
            return response(500, { code: error.message, error: '구매 상태를 불러오지 못했습니다.' });
        }
        return response(500, { code: 'ORDER_LOOKUP_FAILED', error: '구매 상태를 불러오지 못했습니다.' });
    }
}
