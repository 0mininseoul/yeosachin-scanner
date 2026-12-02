import { z } from 'zod';
import {
    EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION,
    EARLYBIRD_DISCLOSURE_VERSION,
} from '@/lib/domain/earlybird/catalog';

const uuidSchema = z.string().uuid();

export const earlybirdCheckoutRequestSchema = z.object({
    preflightId: uuidSchema,
    planId: z.enum(['basic', 'standard', 'plus']),
    disclosureAccepted: z.literal(true),
    disclosureVersion: z.enum([
        EARLYBIRD_DISCLOSURE_VERSION,
        EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION,
    ]).optional(),
});

export const earlybirdCheckoutRecoveryRequestSchema = z.object({
    preflightId: uuidSchema,
    planId: z.enum(['basic', 'standard', 'plus']),
}).strict();

export const earlybirdWaitlistRequestSchema = z.object({
    preflightId: uuidSchema,
    planId: z.literal('plus'),
});

export type EarlybirdCheckoutRequest = z.infer<typeof earlybirdCheckoutRequestSchema>;
export type EarlybirdCheckoutRecoveryRequest =
    z.infer<typeof earlybirdCheckoutRecoveryRequestSchema>;
export type EarlybirdWaitlistRequest = z.infer<typeof earlybirdWaitlistRequestSchema>;

export function isSameOriginMutation(request: Request): boolean {
    const origin = request.headers.get('origin');
    if (!origin) return false;
    try {
        return new URL(origin).origin === new URL(request.url).origin;
    } catch {
        return false;
    }
}

export function isJsonRequest(request: Request): boolean {
    return request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
        === 'application/json';
}
