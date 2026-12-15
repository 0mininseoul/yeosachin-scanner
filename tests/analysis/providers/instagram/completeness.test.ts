import { describe, expect, it } from 'vitest';
import {
    PAID_RELATIONSHIP_COVERAGE_POLICY,
    RELATIONSHIP_COVERAGE_POLICIES,
    RELATIONSHIP_COVERAGE_POLICY,
    relationshipCoveragePasses,
    requiredRelationshipCount,
} from '@/lib/analysis/relationship-coverage-policy';
import {
    expectedRelationshipCount,
    minimumCompleteRelationshipCount,
    validateRelationshipCompleteness,
} from '../../../../lib/services/instagram/completeness';
import type { InstagramFollower } from '@/lib/types/instagram';

const rows = (count: number): InstagramFollower[] => Array.from(
    { length: count },
    (_, index) => ({
        username: `user_${index}`,
        isPrivate: false,
        isVerified: false,
    })
);

describe('relationship completeness', () => {
    it('caps declared counts at the requested plan limit', () => {
        expect(expectedRelationshipCount(474, 500)).toBe(474);
        expect(expectedRelationshipCount(642, 500)).toBe(500);
        expect(expectedRelationshipCount(642, 1_000)).toBe(642);
    });

    it('rejects malformed profile counts before a paid relationship call', () => {
        expect(() => expectedRelationshipCount(undefined, 500)).toThrow('SCHEMA');
        expect(() => expectedRelationshipCount(-1, 500)).toThrow('SCHEMA');
        expect(() => expectedRelationshipCount(1.5, 500)).toThrow('SCHEMA');
    });

    it('uses a 99% floor while allowing small live graph changes', () => {
        expect(minimumCompleteRelationshipCount(474)).toBe(470);
        expect(minimumCompleteRelationshipCount(642)).toBe(636);
        expect(() => validateRelationshipCompleteness(rows(469), 474)).toThrow('INCOMPLETE');
        expect(validateRelationshipCompleteness(rows(470), 474)).toHaveLength(470);
    });

    it.each([[9, 9], [10, 9], [98, 89], [100, 90], [1_200, 1_190]])(
        'applies the marked side threshold to %i declared and %i required',
        (declared, required) => {
            expect(minimumCompleteRelationshipCount(declared, RELATIONSHIP_COVERAGE_POLICY)).toBe(required);
            expect(validateRelationshipCompleteness(rows(required), declared, RELATIONSHIP_COVERAGE_POLICY))
                .toHaveLength(required);
            expect(() => validateRelationshipCompleteness(rows(required - 1), declared, RELATIONSHIP_COVERAGE_POLICY))
                .toThrow(`at least ${required} relationships are required`);
        }
    );

    it('names the paid 95 percent policy next to the legacy one', () => {
        expect(RELATIONSHIP_COVERAGE_POLICIES).toEqual(['allow_missing_10_v1', 'allow_missing_10_or_5pct_v1']);
        expect(RELATIONSHIP_COVERAGE_POLICY).toBe('allow_missing_10_v1');
        expect(PAID_RELATIONSHIP_COVERAGE_POLICY).toBe('allow_missing_10_or_5pct_v1');
    });

    it.each([[1_500, 1_425], [1_000, 950], [250, 238], [150, 140], [100, 90], [9, 9], [0, 0]])(
        'allows the larger of the old limit and 5 percent missing under the paid policy (%i declared, %i required)',
        (declared, required) => {
            expect(requiredRelationshipCount(declared, PAID_RELATIONSHIP_COVERAGE_POLICY)).toBe(required);
            expect(relationshipCoveragePasses(required, declared, PAID_RELATIONSHIP_COVERAGE_POLICY)).toBe(true);
            if (declared > 0) {
                expect(relationshipCoveragePasses(required - 1, declared, PAID_RELATIONSHIP_COVERAGE_POLICY)).toBe(false);
            }
        }
    );

    it('keeps the old policy and the unversioned 1 percent rule unchanged', () => {
        expect(requiredRelationshipCount(250, RELATIONSHIP_COVERAGE_POLICY)).toBe(240);
        expect(requiredRelationshipCount(1_500, RELATIONSHIP_COVERAGE_POLICY)).toBe(1_490);
        expect(requiredRelationshipCount(250)).toBe(248);
        expect(requiredRelationshipCount(250, null)).toBe(248);
    });

    it('applies the paid policy to a Basic side of 400 declared', () => {
        expect(minimumCompleteRelationshipCount(400, PAID_RELATIONSHIP_COVERAGE_POLICY)).toBe(380);
        expect(validateRelationshipCompleteness(rows(380), 400, PAID_RELATIONSHIP_COVERAGE_POLICY)).toHaveLength(380);
        expect(() => validateRelationshipCompleteness(rows(379), 400, PAID_RELATIONSHIP_COVERAGE_POLICY))
            .toThrow('at least 380 relationships are required');
        expect(minimumCompleteRelationshipCount(400, RELATIONSHIP_COVERAGE_POLICY)).toBe(390);
    });

    it('rejects the observed truncated FlashAPI result for both relationships', () => {
        expect(() => validateRelationshipCompleteness(rows(320), 474)).toThrow('INCOMPLETE');
        expect(() => validateRelationshipCompleteness(rows(425), 642)).toThrow('INCOMPLETE');
    });

    it('counts normalized unique usernames instead of duplicate rows', () => {
        const duplicateHeavy = [
            ...rows(98),
            { username: 'USER_0', isPrivate: false, isVerified: false },
            { username: 'user_1', isPrivate: true, isVerified: false },
        ];

        expect(() => validateRelationshipCompleteness(duplicateHeavy, 100)).toThrow('INCOMPLETE');
        expect(validateRelationshipCompleteness([
            ...rows(99),
            { username: 'USER_0', isPrivate: false, isVerified: false },
        ], 100)).toHaveLength(99);
    });

    it('rejects malformed relationship usernames', () => {
        expect(() => validateRelationshipCompleteness([{
            username: 'invalid user',
            isPrivate: false,
            isVerified: false,
        }], 1)).toThrow('SCHEMA');
    });

    it('accepts an explicitly empty relationship list only when zero is expected', () => {
        expect(validateRelationshipCompleteness([], 0)).toEqual([]);
        expect(() => validateRelationshipCompleteness([], 1)).toThrow('INCOMPLETE');
    });
});
