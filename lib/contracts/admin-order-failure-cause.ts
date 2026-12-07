import { z } from 'zod';

const storedCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/).nullable();

/** Stored codes of a stopped paid order. The console maps them to a category when it reads them. */
export const adminOrderFailureCauseSchema = z.object({
    fulfillmentErrorCode: storedCode,
    failureErrorCode: storedCode,
    failedJobKey: z.string().regex(/^[a-z0-9][a-z0-9:._-]{0,159}$/).nullable(),
    failedAt: z.string().datetime({ offset: true }).nullable(),
}).strict();

export type AdminOrderFailureCause = z.infer<typeof adminOrderFailureCauseSchema>;
