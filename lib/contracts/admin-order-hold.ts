import { z } from 'zod';

// An operator hold parks a paid order that stopped in manual review without
// refunding it. The order keeps its status (and stays in revenue); the console
// shows it as "분석 보류" until the hold is released.

export const adminOrderHoldReasonSchema = z.enum(['buyer_withdrawn', 'awaiting_customer', 'other']);

export type AdminOrderHoldReason = z.infer<typeof adminOrderHoldReasonSchema>;

export const ADMIN_ORDER_HOLD_REASON_LABEL: Readonly<Record<AdminOrderHoldReason, string>> = {
    buyer_withdrawn: '구매자 탈퇴',
    awaiting_customer: '고객 응답 대기',
    other: '기타',
};

export const adminOrderHoldSchema = z.object({
    reason: adminOrderHoldReasonSchema,
    heldAt: z.string().datetime({ offset: true }),
}).strict();

export type AdminOrderHold = z.infer<typeof adminOrderHoldSchema>;

export const adminOrderHoldRequestSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('hold'), reason: adminOrderHoldReasonSchema }).strict(),
    z.object({ action: z.literal('release') }).strict(),
]);

export type AdminOrderHoldRequest = z.infer<typeof adminOrderHoldRequestSchema>;

export const adminOrderHoldResponseSchema = z.object({ hold: adminOrderHoldSchema.nullable() }).strict();
