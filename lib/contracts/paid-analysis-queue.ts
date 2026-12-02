import { z } from 'zod';

export const paidAnalysisQueueEstimateSchema = z.discriminatedUnion('waiting', [
    z.object({ waiting: z.literal(false) }),
    z.object({
        waiting: z.literal(true),
        queuePosition: z.number().int().positive(),
        peopleAhead: z.number().int().nonnegative(),
    }),
]);

export type PaidAnalysisQueueEstimate = z.infer<typeof paidAnalysisQueueEstimateSchema>;

export function paidAnalysisQueueLabels(queuePosition?: number, peopleAhead?: number) {
    if (queuePosition === undefined || peopleAhead === undefined) return null;
    const estimatedWaitMinutes = peopleAhead * 30;
    return {
        position: `${queuePosition.toLocaleString('ko-KR')}번`,
        time: estimatedWaitMinutes === 0 ? '곧 시작' : `약 ${estimatedWaitMinutes.toLocaleString('ko-KR')}분`,
    };
}
