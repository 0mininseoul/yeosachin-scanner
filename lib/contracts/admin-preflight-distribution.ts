import { z } from 'zod';

const count = z.number().int().nonnegative();

/**
 * Outcome distribution of preflights that actually ran. `count` counts each
 * target account once per result; `inputs` is the raw number of inputs.
 */
export const adminPreflightDistributionSchema = z.object({
    checked: z.array(z.object({
        status: z.enum(['completed', 'failed']),
        code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/).nullable(),
        count,
        inputs: count,
    })).max(64),
    excluded: z.array(z.object({
        reason: z.enum(['notRequested', 'noResult', 'processing', 'requestRejected', 'notStarted']),
        count,
        inputs: count,
    })).max(5),
});

export type AdminPreflightDistribution = z.infer<typeof adminPreflightDistributionSchema>;
