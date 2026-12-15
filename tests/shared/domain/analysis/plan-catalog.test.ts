import { describe, expect, it } from 'vitest';
import {
    ANALYSIS_PLAN_CATALOG,
    DETAILED_MUTUAL_LIMITS,
    LEGACY_PLAN_IDS,
    MAX_DETAILED_MUTUAL_COUNT,
    MAX_RELATIONSHIP_SIDE_COUNT,
    OFFERED_ANALYSIS_PLAN_CATALOG,
    PLAN_IDS,
    PLAN_PRICING_VERSION,
    assessPlanSelection,
    assessRelationshipCoverage,
    buildPlanSelectionCards,
    calculateDetailedScreeningScope,
    determinePlanEligibility,
    isTopTierPlan,
    minimumCompleteRelationshipCount,
    snapshotPlanIds,
    type PlanEligibilityCatalog,
} from '../../../../lib/domain/analysis/plan-catalog';

const TEST_ENTITLEMENT = { accessMode: 'test_entitlement' } as const;

// The three-plan snapshot shape (basic/standard/plus) that older requests and
// the PR 1 offer still use.
const LEGACY_CATALOG: PlanEligibilityCatalog = Object.freeze(
    Object.fromEntries(LEGACY_PLAN_IDS.map(planId => [planId, ANALYSIS_PLAN_CATALOG[planId]]))
);
const LEGACY_TEST_ENTITLEMENT = { ...TEST_ENTITLEMENT, catalog: LEGACY_CATALOG } as const;

describe('analysis plan catalog', () => {
    it('keeps server-owned capacities and the earlybird pricing snapshot', () => {
        expect(ANALYSIS_PLAN_CATALOG.basic).toMatchObject({
            relationshipCapacity: { followers: 400, following: 400 },
            detailedMutualLimit: 300,
        });
        expect(ANALYSIS_PLAN_CATALOG.standard).toMatchObject({
            relationshipCapacity: { followers: 800, following: 800 },
            detailedMutualLimit: 600,
        });
        expect(ANALYSIS_PLAN_CATALOG.plus).toMatchObject({
            relationshipCapacity: { followers: 1_200, following: 1_200 },
            detailedMutualLimit: 900,
        });

        expect(ANALYSIS_PLAN_CATALOG.pro).toMatchObject({
            relationshipCapacity: { followers: 1_500, following: 1_500 },
            detailedMutualLimit: 1_200,
        });

        for (const plan of Object.values(ANALYSIS_PLAN_CATALOG)) {
            expect(plan.launchStatus).toBe('production');
            expect(plan.pricingVersion).toBe(PLAN_PRICING_VERSION);
        }
        expect(ANALYSIS_PLAN_CATALOG.basic.price).toEqual({
            currency: 'KRW', status: 'quoted', amountKrw: 3_900,
        });
        expect(ANALYSIS_PLAN_CATALOG.standard.price).toEqual({
            currency: 'KRW', status: 'quoted', amountKrw: 6_900,
        });
        expect(ANALYSIS_PLAN_CATALOG.plus.price).toEqual({
            currency: 'KRW', status: 'quoted', amountKrw: 10_900,
        });
        expect(ANALYSIS_PLAN_CATALOG.pro.price).toEqual({
            currency: 'KRW', status: 'quoted', amountKrw: 14_900,
        });
    });

    it('allows production preflight against the active earlybird catalog', () => {
        expect(determinePlanEligibility({ followers: 100, following: 100 })).toMatchObject({
            status: 'eligible',
            capacityRequiredPlanId: 'basic',
            requiredPlanId: 'basic',
        });
    });

    it('automatically selects the smallest plan that covers both relationship sides', () => {
        expect(determinePlanEligibility(
            { followers: 400, following: 400 },
            LEGACY_TEST_ENTITLEMENT
        )).toMatchObject({
            status: 'eligible',
            capacityRequiredPlanId: 'basic',
            requiredPlanId: 'basic',
            selectablePlanIds: ['basic', 'standard', 'plus'],
        });
        expect(determinePlanEligibility(
            { followers: 401, following: 200 },
            LEGACY_TEST_ENTITLEMENT
        )).toMatchObject({
            status: 'eligible',
            capacityRequiredPlanId: 'standard',
            requiredPlanId: 'standard',
            selectablePlanIds: ['standard', 'plus'],
        });
        expect(determinePlanEligibility(
            { followers: 700, following: 801 },
            LEGACY_TEST_ENTITLEMENT
        )).toMatchObject({
            status: 'eligible',
            capacityRequiredPlanId: 'plus',
            requiredPlanId: 'plus',
            selectablePlanIds: ['plus'],
        });
    });

    it('lists every plan from the required one upward in the four-plan catalog', () => {
        expect(determinePlanEligibility({ followers: 1_201, following: 1_500 })).toEqual({
            status: 'eligible',
            capacityRequiredPlanId: 'pro',
            requiredPlanId: 'pro',
            selectablePlanIds: ['pro'],
            counts: { followers: 1_201, following: 1_500 },
        });
        expect(determinePlanEligibility({ followers: 1_200, following: 1_200 })).toMatchObject({
            status: 'eligible',
            capacityRequiredPlanId: 'plus',
            requiredPlanId: 'plus',
            selectablePlanIds: ['plus', 'pro'],
        });
        expect(determinePlanEligibility({ followers: 100, following: 100 })).toMatchObject({
            requiredPlanId: 'basic',
            selectablePlanIds: ['basic', 'standard', 'plus', 'pro'],
        });
    });

    it('promotes the required plan to the next active upper plan', () => {
        const options = {
            accessMode: 'test_entitlement',
            launchStatusOverrides: {
                basic: 'disabled',
                standard: 'disabled',
                plus: 'test_only',
            },
            catalog: LEGACY_CATALOG,
        } as const;

        expect(determinePlanEligibility({ followers: 650, following: 500 }, options)).toEqual({
            status: 'eligible',
            capacityRequiredPlanId: 'standard',
            requiredPlanId: 'plus',
            selectablePlanIds: ['plus'],
            counts: { followers: 650, following: 500 },
        });
        expect(buildPlanSelectionCards({ followers: 650, following: 500 }, options)).toEqual([
            {
                planId: 'basic',
                launchStatus: 'disabled',
                selectionState: 'unavailable',
                unavailableReason: 'below_required_plan',
            },
            {
                planId: 'standard',
                launchStatus: 'disabled',
                selectionState: 'unavailable',
                unavailableReason: 'launch_gate',
            },
            {
                planId: 'plus',
                launchStatus: 'test_only',
                selectionState: 'required',
                unavailableReason: null,
            },
        ]);
    });

    it('allows only restrictive runtime launch overrides', () => {
        expect(determinePlanEligibility(
            { followers: 100, following: 100 },
            { launchStatusOverrides: { basic: 'disabled' } }
        )).toMatchObject({ requiredPlanId: 'standard' });
    });

    it('keeps every card of the three-plan catalog visible and disables a gated upper plan', () => {
        const options = {
            ...LEGACY_TEST_ENTITLEMENT,
            launchStatusOverrides: { plus: 'disabled' },
        } as const;

        expect(buildPlanSelectionCards({ followers: 650, following: 500 }, options)).toEqual([
            expect.objectContaining({
                planId: 'basic',
                selectionState: 'unavailable',
                unavailableReason: 'below_required_plan',
            }),
            expect.objectContaining({
                planId: 'standard',
                selectionState: 'required',
                unavailableReason: null,
            }),
            expect.objectContaining({
                planId: 'plus',
                launchStatus: 'disabled',
                selectionState: 'unavailable',
                unavailableReason: 'launch_gate',
            }),
        ]);
    });

    it('blocks when no capacity-compatible plan passes the active launch gate', () => {
        expect(determinePlanEligibility(
            { followers: 900, following: 900 },
            {
                ...LEGACY_TEST_ENTITLEMENT,
                launchStatusOverrides: { plus: 'disabled' },
            }
        )).toEqual({
            status: 'blocked',
            reason: 'launch_gate',
            capacityRequiredPlanId: 'plus',
            counts: { followers: 900, following: 900 },
        });
    });

    it('moves a plus-gated four-plan request up to pro', () => {
        expect(determinePlanEligibility(
            { followers: 900, following: 900 },
            { ...TEST_ENTITLEMENT, launchStatusOverrides: { plus: 'disabled' } }
        )).toMatchObject({
            status: 'eligible',
            capacityRequiredPlanId: 'plus',
            requiredPlanId: 'pro',
            selectablePlanIds: ['pro'],
        });
    });

    it('blocks accounts beyond the top plan instead of silently truncating either side', () => {
        expect(determinePlanEligibility({ followers: 1_501, following: 10 })).toEqual({
            status: 'blocked',
            reason: 'over_plus_capacity',
            counts: { followers: 1_501, following: 10 },
            maximumSupported: { followers: 1_500, following: 1_500 },
        });
        expect(determinePlanEligibility({ followers: 3, following: 1_501 }).status)
            .toBe('blocked');
    });

    it('blocks beyond Plus with the Plus maximum when the catalog has three plans', () => {
        expect(determinePlanEligibility(
            { followers: 1_201, following: 0 },
            { catalog: LEGACY_CATALOG }
        )).toEqual({
            status: 'blocked',
            reason: 'over_plus_capacity',
            counts: { followers: 1_201, following: 0 },
            maximumSupported: { followers: 1_200, following: 1_200 },
        });
        expect(buildPlanSelectionCards(
            { followers: 100, following: 100 },
            { catalog: LEGACY_CATALOG }
        )).toHaveLength(3);
        expect(buildPlanSelectionCards({ followers: 100, following: 100 })).toHaveLength(4);
    });

    it('rejects a lower plan while allowing the required plan or an upgrade', () => {
        const counts = { followers: 650, following: 500 };

        expect(assessPlanSelection('basic', counts, TEST_ENTITLEMENT)).toEqual({
            allowed: false,
            selectedPlanId: 'basic',
            reason: 'below_required_plan',
            requiredPlanId: 'standard',
        });
        expect(assessPlanSelection('standard', counts, TEST_ENTITLEMENT).allowed).toBe(true);
        expect(assessPlanSelection('plus', counts, TEST_ENTITLEMENT).allowed).toBe(true);
        expect(assessPlanSelection('plus', { followers: 1_201, following: 1 })).toEqual({
            allowed: false,
            selectedPlanId: 'plus',
            reason: 'below_required_plan',
            requiredPlanId: 'pro',
        });
        expect(assessPlanSelection('pro', { followers: 1_201, following: 1 }).allowed).toBe(true);
        expect(assessPlanSelection('pro', { followers: 1_501, following: 1 })).toEqual({
            allowed: false,
            selectedPlanId: 'pro',
            reason: 'over_plus_capacity',
        });
        expect(assessPlanSelection('plus', counts, {
            ...TEST_ENTITLEMENT,
            launchStatusOverrides: { plus: 'disabled' },
        })).toEqual({
            allowed: false,
            selectedPlanId: 'plus',
            reason: 'launch_gate',
            requiredPlanId: 'standard',
        });
    });

    it('fails closed on malformed detected relationship counts', () => {
        expect(() => determinePlanEligibility({ followers: -1, following: 0 })).toThrow(RangeError);
        expect(() => determinePlanEligibility({ followers: 1.5, following: 0 })).toThrow(RangeError);
        expect(() => determinePlanEligibility({ followers: Number.MAX_SAFE_INTEGER + 1, following: 0 }))
            .toThrow(RangeError);
    });
});

describe('relationship coverage', () => {
    it('uses a 99% minimum with ceiling semantics', () => {
        expect(minimumCompleteRelationshipCount(400)).toBe(396);
        expect(minimumCompleteRelationshipCount(474)).toBe(470);
        expect(minimumCompleteRelationshipCount(642)).toBe(636);

        expect(assessRelationshipCoverage(474, 469)).toMatchObject({
            minimumRequired: 470,
            meetsCoverageGate: false,
            exactCountMatch: false,
        });
        expect(assessRelationshipCoverage(474, 470)).toMatchObject({
            minimumRequired: 470,
            meetsCoverageGate: true,
            exactCountMatch: false,
        });
    });

    it('handles empty and graph-growth observations without invalid ratios', () => {
        expect(assessRelationshipCoverage(0, 0)).toEqual({
            detected: 0,
            collected: 0,
            minimumRequired: 0,
            coverageRatio: 1,
            meetsCoverageGate: true,
            exactCountMatch: true,
        });
        expect(assessRelationshipCoverage(10, 11)).toMatchObject({
            coverageRatio: 1,
            meetsCoverageGate: true,
            exactCountMatch: false,
        });
    });
});

describe('detailed mutual screening scope', () => {
    it('reports detected, screened, and not-screened counts per plan', () => {
        expect(calculateDetailedScreeningScope('basic', 350)).toEqual({
            detected: 350,
            screened: 300,
            notScreened: 50,
            isFullyScreened: false,
        });
        expect(calculateDetailedScreeningScope('standard', 550)).toEqual({
            detected: 550,
            screened: 550,
            notScreened: 0,
            isFullyScreened: true,
        });
        expect(calculateDetailedScreeningScope('plus', 1_000)).toEqual({
            detected: 1_000,
            screened: 900,
            notScreened: 100,
            isFullyScreened: false,
        });
        expect(calculateDetailedScreeningScope('pro', 1_300)).toEqual({
            detected: 1_300,
            screened: 1_200,
            notScreened: 100,
            isFullyScreened: false,
        });
    });

    it('preserves the scope total invariant at zero and every plan boundary', () => {
        for (const [planId, detected] of [
            ['basic', 0],
            ['basic', 300],
            ['standard', 601],
            ['plus', 900],
            ['pro', 1_200],
        ] as const) {
            const scope = calculateDetailedScreeningScope(planId, detected);
            expect(scope.screened + scope.notScreened).toBe(scope.detected);
        }
    });
});

describe('plan snapshot shapes', () => {
    it('accepts exactly the three-plan or four-plan key sets in any order', () => {
        expect(snapshotPlanIds(['plus', 'basic', 'standard'])).toEqual(LEGACY_PLAN_IDS);
        expect(snapshotPlanIds(['pro', 'plus', 'standard', 'basic'])).toEqual(PLAN_IDS);
        expect(snapshotPlanIds(new Set(['basic', 'standard', 'plus']))).toEqual(LEGACY_PLAN_IDS);
    });

    it('limits the catalog written into new snapshots to the legacy plans in PR 1', () => {
        expect(Object.keys(OFFERED_ANALYSIS_PLAN_CATALOG)).toEqual([...LEGACY_PLAN_IDS]);
        expect(OFFERED_ANALYSIS_PLAN_CATALOG.plus).toBe(ANALYSIS_PLAN_CATALOG.plus);
        expect(Object.isFrozen(OFFERED_ANALYSIS_PLAN_CATALOG)).toBe(true);
    });

    it('rejects every other key set', () => {
        for (const keys of [
            ['basic', 'pro'],
            ['basic', 'standard', 'pro'],
            ['basic', 'standard', 'plus', 'pro', 'x'],
            ['basic', 'standard', 'x'],
            [],
        ]) {
            expect(() => snapshotPlanIds(keys)).toThrow(
                expect.objectContaining({
                    name: 'RangeError',
                    message: 'PLAN_SNAPSHOT_SHAPE_INVALID',
                })
            );
        }
    });
});

describe('shared plan limits', () => {
    it('derives the maximums from the catalog', () => {
        expect(MAX_RELATIONSHIP_SIDE_COUNT).toBe(1_500);
        expect(MAX_DETAILED_MUTUAL_COUNT).toBe(1_200);
        expect(DETAILED_MUTUAL_LIMITS).toEqual([300, 600, 900, 1_200]);
        expect(Object.values(ANALYSIS_PLAN_CATALOG).map(plan => plan.detailedMutualLimit))
            .toEqual(DETAILED_MUTUAL_LIMITS);
    });

    it('treats plus and pro as the top tier', () => {
        expect(PLAN_IDS.filter(isTopTierPlan)).toEqual(['plus', 'pro']);
    });
});
