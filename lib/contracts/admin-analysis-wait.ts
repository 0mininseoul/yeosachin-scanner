import { z } from 'zod';

const nonNegativeInt = z.number().int().nonnegative();

export const adminAnalysisWaitSchema = z.object({
    orderCount: nonNegativeInt,
    longestWaitSeconds: nonNegativeInt.nullable(),
    averageWaitSeconds: nonNegativeInt.nullable(),
});

export type AdminAnalysisWait = z.infer<typeof adminAnalysisWaitSchema>;
