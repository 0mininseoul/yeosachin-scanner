import { z } from 'zod';

export const adminOrderTimelineSchema = z.array(z.object({
    kind: z.enum([
        'order_created', 'payment_completed', 'analysis_requested', 'analysis_completed',
        'order_completed', 'cancellation_requested', 'partial_refund', 'refund_completed',
    ]),
    at: z.string().datetime({ offset: true }),
})).max(25);
