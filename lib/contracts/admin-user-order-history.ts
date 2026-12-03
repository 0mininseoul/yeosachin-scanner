import { z } from 'zod';

export const adminPaidOrderStatusSchema = z.enum([
    'payment_pending', 'payment_failed', 'paid', 'analysis_in_progress', 'completed',
    'overflow_refund_required', 'cancelled', 'refund_pending', 'refunded',
]);

export const ADMIN_USER_ORDER_PAGE_SIZE = 10;

export const adminUserOrderHistoryQuerySchema = z.object({
    userId: z.string().uuid(),
    cursor: z.string().min(1).max(256).optional(),
}).strict();

export const adminUserOrderHistoryRowSchema = z.object({
    orderId: z.string().uuid(),
    orderStatus: adminPaidOrderStatusSchema,
    planId: z.string().max(16),
    targetInstagramId: z.string().max(30),
    paidAt: z.string().datetime({ offset: true }),
    paidAmountKrw: z.number().int().nonnegative().nullable(),
    partiallyRefunded: z.boolean(),
});

export const adminUserOrderHistorySchema = z.object({
    rows: z.array(adminUserOrderHistoryRowSchema).max(ADMIN_USER_ORDER_PAGE_SIZE),
    nextCursor: z.string().nullable(),
});

export type AdminUserOrderHistory = z.infer<typeof adminUserOrderHistorySchema>;
