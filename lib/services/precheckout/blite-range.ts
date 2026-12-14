/**
 * Deterministic candidate-count range for the precheckout B-lite teaser.
 *
 * The real candidate count only exists after the paid pipeline collects followers/following,
 * extracts mutual follows, and runs the AI gender step. The teaser must never do (or imply) that
 * work, so this module derives a small, non-committal range (1~5) from `followersCount`
 * and `followingCount` alone, in plain TypeScript. The model never sees or produces this value,
 * and this module never renders a single "N명" figure — only a `{ min, max }` band.
 */

export interface PrecheckoutBliteCandidateRangeInput {
    readonly followersCount: number;
    readonly followingCount: number;
}

export interface PrecheckoutBliteCandidateRangeResult {
    readonly min: number;
    readonly max: number;
}

/**
 * The band by the smaller follow count, always inside 1~5 (owner, 2026-12-15): members read the figure as the number
 * of likely 위장여사친, so the old "12% of the circle" band (e.g. 64~152명) looked implausible.
 */
const CANDIDATE_BANDS: readonly { below: number; min: number; max: number }[] = [
    { below: 100, min: 1, max: 2 },
    { below: 300, min: 1, max: 3 },
    { below: 700, min: 2, max: 4 },
    { below: Number.POSITIVE_INFINITY, min: 3, max: 5 },
];

function assertNonNegativeInteger(value: number, label: string): void {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
        throw new Error(`PRECHECKOUT_BLITE_RANGE_ERROR: ${label} must be a non-negative integer.`);
    }
}

/**
 * Pure, deterministic candidate-count range. Same inputs always produce the same output.
 */
export function computePrecheckoutBliteCandidateRange(
    followersCount: number,
    followingCount: number,
): PrecheckoutBliteCandidateRangeResult {
    assertNonNegativeInteger(followersCount, 'followersCount');
    assertNonNegativeInteger(followingCount, 'followingCount');

    // A reciprocal circle cannot exceed the smaller of the two counts; an account that follows no one, or that
    // no one follows, can never produce a candidate.
    const circleCeiling = Math.min(followersCount, followingCount);
    if (circleCeiling === 0) return Object.freeze({ min: 0, max: 1 });
    const { min, max } = CANDIDATE_BANDS.find(band => circleCeiling < band.below) as (typeof CANDIDATE_BANDS)[number];
    return Object.freeze({ min, max });
}
