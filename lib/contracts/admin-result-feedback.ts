import { z } from 'zod';

export const adminResultFeedbackRowSchema = z.object({
    id: z.string().uuid(),
    request_id: z.string().uuid(),
    body: z.string(),
    created_at: z.string().datetime({ offset: true }),
});

export const adminResultFeedbackSchema = z.object({
    rows: z.array(adminResultFeedbackRowSchema),
    nextCursor: z.string().nullable(),
});
