import { describe, expect, it } from 'vitest';
import { computePrecheckoutBliteCandidateRange } from '../../../lib/services/precheckout/blite-range';

describe('computePrecheckoutBliteCandidateRange', () => {
    it('is deterministic for the same inputs', () => {
        const first = computePrecheckoutBliteCandidateRange(1_200, 900);
        const second = computePrecheckoutBliteCandidateRange(1_200, 900);
        expect(second).toEqual(first);
    });

    it('always returns integers with min < max and min >= 0', () => {
        const cases: Array<[number, number]> = [
            [0, 0], [0, 500], [500, 0], [1, 1], [50, 80], [400, 400],
            [10_000, 8_000], [2_000_000, 1_000], [5_000_000, 5_000_000],
        ];
        for (const [followers, following] of cases) {
            const range = computePrecheckoutBliteCandidateRange(followers, following);
            expect(Number.isInteger(range.min)).toBe(true);
            expect(Number.isInteger(range.max)).toBe(true);
            expect(range.min).toBeGreaterThanOrEqual(0);
            expect(range.max).toBeGreaterThan(range.min);
        }
    });

    it('produces a sane non-degenerate range for a zero-follow account', () => {
        const range = computePrecheckoutBliteCandidateRange(0, 0);
        expect(range).toEqual({ min: 0, max: 1 });
    });

    it('produces a zero-floor range when following is zero but followers exist', () => {
        const range = computePrecheckoutBliteCandidateRange(5_000, 0);
        expect(range.min).toBe(0);
        expect(range.max).toBeGreaterThan(0);
    });

    it('keeps every account with both counts inside 1~5, by the smaller count', () => {
        expect(computePrecheckoutBliteCandidateRange(50, 80)).toEqual({ min: 1, max: 2 });
        expect(computePrecheckoutBliteCandidateRange(99, 5_000)).toEqual({ min: 1, max: 2 });
        expect(computePrecheckoutBliteCandidateRange(100, 100)).toEqual({ min: 1, max: 3 });
        expect(computePrecheckoutBliteCandidateRange(312, 287)).toEqual({ min: 1, max: 3 });
        expect(computePrecheckoutBliteCandidateRange(300, 400)).toEqual({ min: 2, max: 4 });
        expect(computePrecheckoutBliteCandidateRange(1_200, 900)).toEqual({ min: 3, max: 5 });
        expect(computePrecheckoutBliteCandidateRange(10_000_000, 8_000_000)).toEqual({ min: 3, max: 5 });
    });

    it('bounds the range by the smaller of followers/following for a lopsided account', () => {
        expect(computePrecheckoutBliteCandidateRange(2_000_000, 60)).toEqual({ min: 1, max: 2 });
    });

    it('never produces a single-number output (only a min/max band)', () => {
        const range = computePrecheckoutBliteCandidateRange(300, 400);
        expect(Object.keys(range).sort()).toEqual(['max', 'min']);
    });

    it('rejects negative or non-integer inputs', () => {
        expect(() => computePrecheckoutBliteCandidateRange(-1, 10)).toThrow();
        expect(() => computePrecheckoutBliteCandidateRange(10, -1)).toThrow();
        expect(() => computePrecheckoutBliteCandidateRange(1.5, 10)).toThrow();
        expect(() => computePrecheckoutBliteCandidateRange(10, Number.NaN)).toThrow();
    });
});
