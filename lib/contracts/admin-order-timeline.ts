import { z } from 'zod';

const timelineKinds = [
    'order_created', 'payment_completed', 'analysis_requested', 'analysis_completed',
    'order_completed', 'cancellation_requested', 'partial_refund', 'refund_completed',
] as const;
const at = z.string().datetime({ offset: true });

export const adminOrderTimelineSchema = z.array(z.object({ kind: z.enum(timelineKinds), at })).max(25);
export const adminExtendedOrderTimelineSchema = z.array(z.object({
    kind: z.enum([...timelineKinds, 'preflight_created', 'analysis_waiting', 'precision_review']),
    at,
})).max(28);

export const adminPrecisionReviewHistorySchema = z.array(at);
