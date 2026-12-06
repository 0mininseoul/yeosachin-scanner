import { z } from 'zod';

export const adminOrderStatusFilterSchema = z.enum([
    'paid', 'recovery_waiting', 'analysis_in_progress', 'analysis_delayed', 'precision_review', 'analysis_on_hold',
    'completed', 'payment_failed', 'overflow_refund_required', 'cancelled', 'refund_pending', 'refunded',
]);

export type AdminOrderStatusFilter = z.infer<typeof adminOrderStatusFilterSchema>;

export const adminOrderSortSchema = z.enum(['paidAt', 'completedAt']);

export type AdminOrderSort = z.infer<typeof adminOrderSortSchema>;
