import { z } from 'zod';
import { progressReadV1Schema } from './analysis-v2';

const track = z.object({
    state: z.enum(['pending', 'running', 'completed', 'failed']),
    progressBp: z.number().int().min(0).max(10_000),
});

export const adminOrderProgressSchema = z.object({
    status: z.enum(['queued', 'processing', 'publishing', 'completed', 'failed', 'upgrade_required', 'closed']),
    progressBp: z.number().int().min(0).max(10_000).nullable(),
    message: z.string(),
    tracks: z.object({
        relationshipAi: track,
        interactions: track,
        finalization: track,
    }).nullable(),
});

export type AdminOrderProgress = z.infer<typeof adminOrderProgressSchema>;


export const adminOrderProgressScreenSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('progress'),
        progress: progressReadV1Schema,
        expectedAnalysisMaxMinutes: z.number().int().positive().nullable(),
    }),
    z.object({
        kind: z.enum(['waiting', 'completed', 'closed']),
        message: z.string(),
    }),
]);
