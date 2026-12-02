import { z } from 'zod';

const providerCostSchema = z.object({
    knownUsd: z.number().nonnegative().nullable(),
    partial: z.boolean(),
});

export const orderProviderCostsSchema = z.object({
    total: providerCostSchema.extend({ conservativeUsd: z.number().nonnegative() }),
    apify: providerCostSchema,
    vertex: providerCostSchema,
});

export type OrderProviderCosts = z.infer<typeof orderProviderCostsSchema>;
