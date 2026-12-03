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
    const positionNumber = queuePosition.toLocaleString('ko-KR');
    const waitMinutes = estimatedWaitMinutes === 0 ? null : estimatedWaitMinutes.toLocaleString('ko-KR');
    return {
        position: `${positionNumber}번`,
        time: waitMinutes === null ? '곧 시작' : `약 ${waitMinutes}분`,
        positionNumber,
        waitMinutes,
    };
}
