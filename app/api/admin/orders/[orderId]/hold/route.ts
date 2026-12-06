import { z } from 'zod';
import { adminOrderHoldRequestSchema, adminOrderHoldResponseSchema } from '@/lib/contracts/admin-order-hold';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { isJsonRequest, isSameOriginMutation } from '@/lib/services/earlybird/contracts';
import { supabaseAdmin } from '@/lib/supabase/admin';

type RouteContext = { params: Promise<{ orderId: string }> };
const orderIdSchema = z.string().uuid();

/**
 * POST /api/admin/orders/:orderId/hold — park a paid order that stopped in manual
 * review ("분석 보류"), or release it. A hold never refunds and never changes the
 * order, its fulfillment or its payment.
 */
export async function POST(request: Request, context: RouteContext) {
    if (!isSameOriginMutation(request) || !isJsonRequest(request)) {
        return privateJson({ error: 'Invalid hold request' }, 403);
    }
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const orderId = orderIdSchema.safeParse((await context.params).orderId);
    const input = adminOrderHoldRequestSchema.safeParse(await request.json().catch(() => null));
    if (!orderId.success || !input.success) return privateJson({ error: 'Invalid hold request' }, 400);

    try {
        const { data, error } = await supabaseAdmin.rpc('set_admin_order_hold_v1', {
            p_order_id: orderId.data,
            p_operator_id: operator.userId,
            p_action: input.data.action,
            p_reason: input.data.action === 'hold' ? input.data.reason : null,
        });
        if (error?.code === '22023') return privateJson({ error: 'Invalid hold request' }, 400);
        if (error?.code === '55000') {
            return privateJson({ error: 'This order cannot be held or released now' }, 409);
        }
        if (error) return privateJson({ error: 'Hold unavailable' }, 503);
        return privateJson(adminOrderHoldResponseSchema.parse(data));
    } catch {
        return privateJson({ error: 'Hold unavailable' }, 503);
    }
}
