import { z } from 'zod';
import { adminOrderSortSchema, adminOrderStatusFilterSchema } from '@/lib/contracts/admin-order-filters';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { AdminConsoleCursorInvalidError, AdminOrderSortCursorStaleError, loadAdminOrders } from '@/lib/services/admin/console-records';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { loadEarlybirdFinalAnalysisFailures } from '@/lib/services/earlybird/order-status';
import { loadPaidAnalysisFailureCauses } from '@/lib/services/analysis/failure-cause-read';
import type { AdminOrderFailureCause } from '@/lib/contracts/admin-order-failure-cause';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
    cursor: z.string().min(1).max(256).optional(),
    pageSize: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).optional(),
    status: adminOrderStatusFilterSchema.optional(),
    sort: adminOrderSortSchema.optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    orderId: z.string().uuid().optional(),
    requestId: z.string().uuid().optional(),
}).strict();

/** GET /api/admin/orders — every paid order, newest first, with its audit bundle when one exists. */
export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => params.getAll(key).length > 1)) {
        return privateJson({ error: 'Invalid order request' }, 400);
    }
    const parsed = querySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success) return privateJson({ error: 'Invalid order request' }, 400);
    const { cursor, pageSize, status, sort, from, to, orderId, requestId } = parsed.data;
    const detail = Boolean(orderId || requestId);
    if ((from && to && Date.parse(from) >= Date.parse(to)) || (orderId && requestId) || (detail && (cursor || status || sort || from || to))) {
        return privateJson({ error: 'Invalid order request' }, 400);
    }
    try {
        const page = await loadAdminOrders(supabaseAdmin, {
            cursor, status, sort, from, to, orderId, requestId,
            pageSize: detail ? 1 : pageSize ? Number(pageSize) : 25,
        });
        if (status === 'analysis_in_progress' || status === 'analysis_delayed' || status === 'precision_review') {
            return privateJson({ ...page, rows: page.rows.map(row => ({ ...row, appliedAnalysisStatus: status })) });
        }
        const activePaidOrders = page.rows.flatMap(row => (
            row.orderStatus === 'analysis_in_progress' && row.requestId && !row.hold
            && row.paidAmountKrw !== null && row.paidAmountKrw > 0 ? [row.orderId] : []
        ));
        const precisionReviewOrders = await loadEarlybirdFinalAnalysisFailures(activePaidOrders, null, requestId ?? null);
        // One unfinished order's detail also carries its stored failure codes. A completed order's
        // old summary code is history, not a cause. Fail-open: no cause, no card.
        const unfinished = detail ? page.rows.filter(row => row.orderStatus !== 'completed') : [];
        const causes = new Map<string, AdminOrderFailureCause>(unfinished.length
            ? (await loadPaidAnalysisFailureCauses({ orderIds: unfinished.map(row => row.orderId) }))
                .map(cause => [cause.orderId, {
                    fulfillmentErrorCode: cause.fulfillmentErrorCode,
                    failureErrorCode: cause.failureErrorCode,
                    failedJobKey: cause.failedJobKey,
                    failedAt: cause.failedAt,
                }])
            : []);
        return privateJson({
            ...page,
            rows: page.rows.map(row => {
                const withReview = precisionReviewOrders.has(row.orderId) ? { ...row, precisionReviewRequired: true as const } : row;
                const cause = causes.get(row.orderId);
                return cause && (cause.failureErrorCode || cause.fulfillmentErrorCode)
                    ? { ...withReview, failureCause: cause }
                    : withReview;
            }),
        });
    } catch (error) {
        if (error instanceof AdminOrderSortCursorStaleError) return privateJson({ error: 'Order sort changed' }, 409);
        if (error instanceof AdminConsoleCursorInvalidError) return privateJson({ error: 'Invalid order request' }, 400);
        return privateJson({ error: 'Order service unavailable' }, 503);
    }
}
