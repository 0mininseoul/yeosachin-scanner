import { z } from 'zod';
import { precheckoutBliteV1Schema } from './blite-contract';
import { BLITE_FALLBACK_DEMO_DURATION_MS } from './blite-deadline';
import type { PrecheckoutBliteStatus } from './blite-store';

const timestamp = z.string().datetime({ offset: true });

export const bliteStatusV1Schema = z.discriminatedUnion('state', [
    z.object({
        state: z.literal('pending'),
        submittedAt: timestamp,
        deadlineAt: timestamp,
        fallbackAt: timestamp,
        retryAfterMs: z.number().int().min(500).max(2_000),
    }).strict(),
    z.object({
        state: z.literal('complete'),
        submittedAt: timestamp,
        deadlineAt: timestamp,
        fallbackAt: timestamp,
        completedAt: timestamp,
        dto: precheckoutBliteV1Schema,
    }).strict(),
    z.object({
        state: z.literal('failed'),
        submittedAt: timestamp,
        deadlineAt: timestamp,
        fallbackAt: timestamp,
    }).strict(),
]);

export type BliteStatusV1 = z.infer<typeof bliteStatusV1Schema>;

export const BLITE_PROFILE_RESULT_HEADER = 'x-precheckout-blite-profile-result';
/**
 * Header values a browser sends to say which profile result it can parse. Version 1 browsers
 * strictly parse the counts alone; only version 2 browsers receive `postsCount`.
 */
export const BLITE_PROFILE_RESULT_VERSION = '2';
export const BLITE_PROFILE_RESULT_VERSIONS = ['1', BLITE_PROFILE_RESULT_VERSION] as const;
export const bliteViewedScreenSchema = z.enum(['result', 'profile', 'fallback_plans', 'fallback_retry']);
export type BliteViewedScreen = z.infer<typeof bliteViewedScreenSchema>;

export const bliteProfileResultSchema = z.object({
    followersCount: z.number().int().nonnegative(),
    followingCount: z.number().int().nonnegative(),
    /** Present only when the preflight recorded the target's post total. */
    postsCount: z.number().int().nonnegative().optional(),
}).strict();

export type BliteProfileResult = z.infer<typeof bliteProfileResultSchema>;

const bliteBrowserAdditionalStatusV1Schema = z.discriminatedUnion('state', [
    z.object({
        state: z.literal('parent_pending'),
        parentState: z.enum(['pending', 'processing']),
        retryAfterMs: z.number().int().min(500).max(2_000),
    }).strict(),
    z.object({
        state: z.literal('profile_result'),
        profile: bliteProfileResultSchema,
    }).strict(),
    z.object({ state: z.literal('unavailable') }).strict(),
    z.object({ state: z.literal('terminal') }).strict(),
    z.object({ state: z.literal('expired') }).strict(),
]);

/** Browser-only states that are safe to expose beyond the existing B-lite DTO contract. */
export const bliteBrowserStatusV1Schema = z.union([
    bliteStatusV1Schema,
    bliteBrowserAdditionalStatusV1Schema,
]);

export type BliteBrowserStatusV1 = z.infer<typeof bliteBrowserStatusV1Schema>;

export function parseBliteBrowserStatusV1(value: unknown): BliteBrowserStatusV1 | null {
    const parsed = bliteBrowserStatusV1Schema.safeParse(value);
    return parsed.success ? parsed.data : null;
}

export function toBliteStatusV1(
    status: PrecheckoutBliteStatus,
    retryAfterMs = 1_000,
): BliteStatusV1 | null {
    const submittedAtMs = Date.parse(status.submittedAt);
    const deadlineAtMs = Date.parse(status.deadlineAt);
    const fallbackAtMs = deadlineAtMs - BLITE_FALLBACK_DEMO_DURATION_MS;
    if (
        !Number.isFinite(submittedAtMs)
        || !Number.isFinite(deadlineAtMs)
        || !Number.isFinite(fallbackAtMs)
        || fallbackAtMs < submittedAtMs
        || retryAfterMs < 500
        || retryAfterMs > 2_000
    ) return null;
    const base = {
        submittedAt: status.submittedAt,
        deadlineAt: status.deadlineAt,
        fallbackAt: new Date(fallbackAtMs).toISOString(),
    };
    const value = status.state === 'pending'
        ? { state: 'pending' as const, ...base, retryAfterMs }
        : status.state === 'complete'
            ? { state: 'complete' as const, ...base, completedAt: status.completedAt, dto: status.dto }
            : { state: 'failed' as const, ...base };
    const parsed = bliteStatusV1Schema.safeParse(value);
    return parsed.success ? parsed.data : null;
}
