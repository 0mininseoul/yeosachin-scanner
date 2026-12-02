import { z } from 'zod';

export const adminOrderStatusFilterSchema = z.enum([
    'paid', 'recovery_waiting', 'analysis_in_progress', 'analysis_delayed', 'precision_review',
    'completed', 'overflow_refund_required', 'cancelled', 'refund_pending', 'refunded',
]);

export type AdminOrderStatusFilter = z.infer<typeof adminOrderStatusFilterSchema>;
