import { z } from 'zod';
import type { AdminOrderProgress } from '@/lib/contracts/admin-order-progress';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { analysisV2ProgressCopy } from '@/lib/services/analysis/owner-view-presentation';
import { analysisV2ProgressStore } from '@/lib/services/analysis/v2-progress-store';
import { loadOwnerProgressScreen, loadPaidFailureOrder } from '@/lib/services/analysis/owner-progress-read';
import { supabaseAdmin } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

const orderIdSchema = z.string().uuid();

function progressJson(status: AdminOrderProgress['status'], message: string, progressBp: number | null = null) {
    return privateJson({ status, message, progressBp, tracks: null } satisfies AdminOrderProgress);
}

async function customerScreen(request: Request, orderId: string, ownerId: string, requestId: string) {
    const url = new URL(request.url);
    const sameRequest = url.searchParams.get('currentRequest') === requestId;
    const cursor = (key: string, fallback: number) => {
        const value = Number(url.searchParams.get(key) ?? fallback);
        return sameRequest && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
    };
    const reviewStamp = cursor('reviewAfterDone', -1);
    const progress = await loadOwnerProgressScreen({
        requestId, userId: ownerId, afterSequence: cursor('afterSeq', 0), eventLimit: 200,
        reviewStamp, allowFailedRequest: true,
    });
    if (!progress) return privateJson({ kind: 'waiting', message: '서버의 진행 기록을 기다리고 있습니다.' });
    if (progress.snapshot.status === 'completed') {
        return privateJson({ kind: 'completed', message: '분석이 완료됐습니다.' });
    }
    let expectedAnalysisMaxMinutes: number | null = null;
    if (progress.snapshot.status === 'processing') {
        // The same order-linked duration estimate displayed to the customer.
        const { data } = await supabaseAdmin.rpc('load_paid_analysis_capacity_by_request_v1', {
            p_request_id: requestId,
            p_user_id: ownerId,
        });
        const timing = z.object({
            waiting: z.boolean(), startedAt: z.string().datetime({ offset: true }).nullable(),
            expectedMaxMinutes: z.number().int().positive().nullable(),
        }).safeParse(data);
        if (timing.success && !timing.data.waiting && timing.data.startedAt) {
            expectedAnalysisMaxMinutes = timing.data.expectedMaxMinutes;
        }
    }
    const paidFailureOrder = progress.snapshot.status === 'failed' ? await loadPaidFailureOrder(ownerId, requestId, orderId) : undefined;
    return privateJson({ kind: 'progress', progress: { ...progress, ...(paidFailureOrder ? { paidFailureOrder } : {}) }, expectedAnalysisMaxMinutes });
}

export async function GET(request: Request, context: { params: Promise<{ orderId: string }> }) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;

    const orderId = orderIdSchema.safeParse((await context.params).orderId);
    if (!orderId.success) return privateJson({ error: 'Invalid order request' }, 400);
    try {
        const { data: order, error } = await supabaseAdmin.from('earlybird_orders')
            .select('user_id, result_request_id, status, paid_at, disclosure_text, actual_amount_krw, expected_amount_krw, preflight_id')
            .eq('id', orderId.data)
            .maybeSingle();
        if (error) throw error;
        if (!order?.paid_at || order.disclosure_text === 'retained_order_ledger'
            || (order.actual_amount_krw ?? order.expected_amount_krw ?? 0) <= 0) {
            return privateJson({ error: 'Order not found' }, 404);
        }
        const { data: isRealOrder, error: orderCheckError } = await supabaseAdmin.rpc('admin_console_is_real_order', {
            p_actual_amount_krw: order.actual_amount_krw,
            p_expected_amount_krw: order.expected_amount_krw,
            p_preflight_id: order.preflight_id,
        });
        if (orderCheckError) throw orderCheckError;
        if (isRealOrder !== true) return privateJson({ error: 'Order not found' }, 404);

        if (new URL(request.url).searchParams.get('view') === 'customer') {
            if (order.status === 'completed') return privateJson({ kind: 'completed', message: '분석이 완료됐습니다.' });
            if (order.status !== 'paid' && order.status !== 'analysis_in_progress') {
                return privateJson({ kind: 'closed', message: '이 주문의 분석 진행 조회가 종료됐습니다.' });
            }
            return order.result_request_id
                ? await customerScreen(request, orderId.data, order.user_id, order.result_request_id)
                : privateJson({ kind: 'waiting', message: '분석 요청 생성을 기다리고 있습니다.' });
        }

        if (order.status === 'completed') return progressJson('completed', '주문이 완료됐습니다.', 10_000);
        if (order.status !== 'paid' && order.status !== 'analysis_in_progress') {
            return progressJson('closed', '이 주문의 분석 진행 조회가 종료됐습니다.');
        }
        if (!order.result_request_id) return progressJson('queued', '분석 요청 생성을 기다리고 있습니다.');

        // Re-resolve the order's linked request on every read so recovery can replace it.
        // The owner-scoped store checks that the current request belongs to this order's user.
        const progress = await analysisV2ProgressStore.loadForOwner({
            requestId: order.result_request_id, userId: order.user_id, eventLimit: 50,
        });
        if (!progress) return progressJson('queued', '서버의 진행 기록을 기다리고 있습니다.');

        const { snapshot, events } = progress;
        if (snapshot.status === 'completed') {
            return progressJson('publishing', '분석이 끝났으며 주문 완료 처리를 기다리고 있습니다.');
        }
        const { relationshipAi, interactions, finalization } = snapshot.tracks;
        return privateJson({
            status: snapshot.status,
            message: snapshot.status === 'queued' ? '분석 시작을 기다리고 있습니다.' : analysisV2ProgressCopy({
                status: snapshot.status,
                tracks: snapshot.tracks,
                events: events.at(-1)?.seq === snapshot.lastEventSeq ? events : [],
                activeProfile: null,
            }),
            progressBp: snapshot.progressBp,
            tracks: {
                relationshipAi: { state: relationshipAi.state, progressBp: relationshipAi.progressBp },
                interactions: { state: interactions.state, progressBp: interactions.progressBp },
                finalization: { state: finalization.state, progressBp: finalization.progressBp },
            },
        } satisfies AdminOrderProgress);
    } catch {
        return privateJson({ error: 'Order progress unavailable' }, 503);
    }
}
