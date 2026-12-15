import { EARLYBIRD_PLAN_CATALOG, EARLYBIRD_PRICING_VERSION } from '../earlybird/catalog';
import {
    requiredRelationshipCount,
    type RelationshipCoveragePolicy,
} from '@/lib/analysis/relationship-coverage-policy';

export const PLAN_IDS = ['basic', 'standard', 'plus', 'pro'] as const;

export type PlanId = (typeof PLAN_IDS)[number];

/** The only other valid plan snapshot shape: requests created before Pro existed. */
export const LEGACY_PLAN_IDS = ['basic', 'standard', 'plus'] as const;

/** Plans written into new snapshots and shown as cards. Pro is supported but not offered yet. */
export const OFFERED_PLAN_IDS: readonly PlanId[] = LEGACY_PLAN_IDS;

/**
 * Resolves the ordered plan list of a snapshot or catalog from its keys. Only
 * the three-plan (legacy) and four-plan key sets are valid; anything else
 * means the stored snapshot is corrupt and must not be interpreted.
 */
export function snapshotPlanIds(keys: Iterable<string>): readonly PlanId[] {
    const keySet = new Set(keys);
    for (const planIds of [LEGACY_PLAN_IDS, PLAN_IDS] as const) {
        if (keySet.size === planIds.length && planIds.every(planId => keySet.has(planId))) {
            return planIds;
        }
    }
    throw new RangeError('PLAN_SNAPSHOT_SHAPE_INVALID');
}

/**
 * Resolves the plan list that several snapshot columns of one stored row share.
 * Every record must hold a valid key set and all of them the same one;
 * otherwise the row is inconsistent and must not be interpreted.
 */
export function agreedSnapshotPlanIds(...records: readonly object[]): readonly PlanId[] {
    const [first, ...rest] = records;
    const planIds = snapshotPlanIds(Object.keys(first));
    for (const record of rest) {
        if (snapshotPlanIds(Object.keys(record)) !== planIds) {
            throw new RangeError('PLAN_SNAPSHOT_SHAPE_INVALID');
        }
    }
    return planIds;
}

/** A per-plan record that holds either the legacy three plans or all four. */
export type PlanKeyedRecord<T> = Readonly<Partial<Record<PlanId, T>>>;

/** Reads one plan of a snapshot-shaped record; a missing key means a corrupt snapshot. */
export function planKeyedEntry<T>(record: PlanKeyedRecord<T>, planId: PlanId): T {
    const entry = record[planId];
    if (entry === undefined) {
        throw new RangeError('PLAN_SNAPSHOT_SHAPE_INVALID');
    }
    return entry;
}

export function isTopTierPlan(planId: PlanId): boolean {
    return planId === 'plus' || planId === 'pro';
}

export const PLAN_LAUNCH_STATUSES = ['production', 'test_only', 'disabled'] as const;

export type PlanLaunchStatus = (typeof PLAN_LAUNCH_STATUSES)[number];

export const PLAN_ACCESS_MODES = ['production', 'test_entitlement'] as const;

export type PlanAccessMode = (typeof PLAN_ACCESS_MODES)[number];

export type PlanLaunchStatusOverrides = Readonly<Partial<Record<PlanId, PlanLaunchStatus>>>;

export type PlanEligibilityEntry = Readonly<Pick<
    AnalysisPlan,
    'launchStatus' | 'relationshipCapacity' | 'detailedMutualLimit'
>>;

/** Holds either the legacy three plans or all four; see `snapshotPlanIds`. */
export type PlanEligibilityCatalog = Readonly<Partial<Record<PlanId, PlanEligibilityEntry>>>;

export interface PlanEligibilityOptions {
    accessMode?: PlanAccessMode;
    launchStatusOverrides?: PlanLaunchStatusOverrides;
    catalog?: PlanEligibilityCatalog;
}

export const PLAN_PRICING_VERSION = EARLYBIRD_PRICING_VERSION;

export type DeferredKrwPrice = Readonly<{
    currency: 'KRW';
    status: 'deferred';
    amountKrw: null;
}>;

export type QuotedKrwPrice = Readonly<{
    currency: 'KRW';
    status: 'quoted';
    amountKrw: number;
}>;

export type KrwPrice = DeferredKrwPrice | QuotedKrwPrice;

export interface AnalysisPlan {
    id: PlanId;
    launchStatus: PlanLaunchStatus;
    relationshipCapacity: Readonly<{
        followers: number;
        following: number;
    }>;
    detailedMutualLimit: number;
    pricingVersion: typeof PLAN_PRICING_VERSION;
    price: KrwPrice;
}

function quotedKrwPrice(amountKrw: number): QuotedKrwPrice {
    return Object.freeze({ currency: 'KRW', status: 'quoted', amountKrw });
}

export const ANALYSIS_PLAN_CATALOG = Object.freeze({
    basic: Object.freeze({
        id: 'basic',
        launchStatus: 'production',
        relationshipCapacity: Object.freeze({ followers: 400, following: 400 }),
        detailedMutualLimit: 300,
        pricingVersion: PLAN_PRICING_VERSION,
        price: quotedKrwPrice(EARLYBIRD_PLAN_CATALOG.basic.earlybirdAmountKrw),
    }),
    standard: Object.freeze({
        id: 'standard',
        launchStatus: 'production',
        relationshipCapacity: Object.freeze({ followers: 800, following: 800 }),
        detailedMutualLimit: 600,
        pricingVersion: PLAN_PRICING_VERSION,
        price: quotedKrwPrice(EARLYBIRD_PLAN_CATALOG.standard.earlybirdAmountKrw),
    }),
    plus: Object.freeze({
        id: 'plus',
        launchStatus: 'production',
        relationshipCapacity: Object.freeze({ followers: 1_200, following: 1_200 }),
        detailedMutualLimit: 900,
        pricingVersion: PLAN_PRICING_VERSION,
        price: quotedKrwPrice(EARLYBIRD_PLAN_CATALOG.plus.earlybirdAmountKrw),
    }),
    pro: Object.freeze({
        id: 'pro',
        launchStatus: 'production',
        relationshipCapacity: Object.freeze({ followers: 1_500, following: 1_500 }),
        detailedMutualLimit: 1_200,
        pricingVersion: PLAN_PRICING_VERSION,
        price: quotedKrwPrice(EARLYBIRD_PLAN_CATALOG.pro.earlybirdAmountKrw),
    }),
} satisfies Readonly<Record<PlanId, AnalysisPlan>>);

/**
 * The catalog restricted to the plans a new preflight snapshot may contain.
 * Every writer of new snapshots reads this, never `ANALYSIS_PLAN_CATALOG`, so
 * Pro stays out of stored rows until it is offered.
 */
export const OFFERED_ANALYSIS_PLAN_CATALOG: Readonly<Partial<Record<PlanId, AnalysisPlan>>> =
    Object.freeze(Object.fromEntries(
        OFFERED_PLAN_IDS.map(planId => [planId, ANALYSIS_PLAN_CATALOG[planId]])
    ));

const CATALOG_PLANS = Object.values(ANALYSIS_PLAN_CATALOG);

/** Largest followers/following count any plan accepts. */
export const MAX_RELATIONSHIP_SIDE_COUNT = Math.max(
    ...CATALOG_PLANS.map(plan => Math.max(
        plan.relationshipCapacity.followers,
        plan.relationshipCapacity.following
    ))
);

/** Largest detailed mutual screening limit any plan grants. */
export const MAX_DETAILED_MUTUAL_COUNT = Math.max(
    ...CATALOG_PLANS.map(plan => plan.detailedMutualLimit)
);

/** The detailed mutual limits a request may pin, one per plan. */
export const DETAILED_MUTUAL_LIMITS = [300, 600, 900, 1_200] as const;

export type RelationshipCounts = Readonly<{
    followers: number;
    following: number;
}>;

export type PlanEligibility =
    | Readonly<{
        status: 'eligible';
        capacityRequiredPlanId: PlanId;
        requiredPlanId: PlanId;
        selectablePlanIds: readonly PlanId[];
        counts: RelationshipCounts;
    }>
    | Readonly<{
        status: 'blocked';
        reason: 'over_plus_capacity';
        counts: RelationshipCounts;
        maximumSupported: RelationshipCounts;
    }>
    | Readonly<{
        status: 'blocked';
        reason: 'launch_gate';
        capacityRequiredPlanId: PlanId;
        counts: RelationshipCounts;
    }>;

export type PlanSelectionAssessment =
    | Readonly<{
        allowed: true;
        selectedPlanId: PlanId;
        requiredPlanId: PlanId;
    }>
    | Readonly<{
        allowed: false;
        selectedPlanId: PlanId;
        reason: 'below_required_plan';
        requiredPlanId: PlanId;
    }>
    | Readonly<{
        allowed: false;
        selectedPlanId: PlanId;
        reason: 'over_plus_capacity';
    }>
    | Readonly<{
        allowed: false;
        selectedPlanId: PlanId;
        reason: 'launch_gate';
        requiredPlanId: PlanId | null;
    }>;

export type PlanUnavailableReason = 'below_required_plan' | 'launch_gate';

export interface PlanSelectionCardState {
    planId: PlanId;
    launchStatus: PlanLaunchStatus;
    selectionState: 'required' | 'available_upgrade' | 'unavailable';
    unavailableReason: PlanUnavailableReason | null;
}

export const RELATIONSHIP_MIN_COVERAGE_RATIO = 0.99;

export interface RelationshipCoverageAssessment {
    detected: number;
    collected: number;
    minimumRequired: number;
    coverageRatio: number;
    meetsCoverageGate: boolean;
    exactCountMatch: boolean;
}

export interface DetailedScreeningScope {
    detected: number;
    screened: number;
    notScreened: number;
    isFullyScreened: boolean;
}

function assertCount(value: number, field: string): void {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`${field} must be a non-negative safe integer.`);
    }
}

function validatedCounts(counts: RelationshipCounts): RelationshipCounts {
    assertCount(counts.followers, 'followers');
    assertCount(counts.following, 'following');
    return Object.freeze({ ...counts });
}

function catalogEntry(catalog: PlanEligibilityCatalog, planId: PlanId): PlanEligibilityEntry {
    const entry = catalog[planId];
    if (entry === undefined) {
        throw new RangeError(`${planId} is not part of the plan catalog.`);
    }
    return entry;
}

function supportsCounts(
    plan: Pick<AnalysisPlan, 'relationshipCapacity'>,
    counts: RelationshipCounts
): boolean {
    return counts.followers <= plan.relationshipCapacity.followers
        && counts.following <= plan.relationshipCapacity.following;
}

function planSupportsAccessMode(
    launchStatus: PlanLaunchStatus,
    accessMode: PlanAccessMode
): boolean {
    if (launchStatus === 'disabled') {
        return false;
    }
    return accessMode === 'test_entitlement' || launchStatus === 'production';
}

function resolvedOptions(options: PlanEligibilityOptions): Required<PlanEligibilityOptions> {
    return {
        accessMode: options.accessMode ?? 'production',
        launchStatusOverrides: options.launchStatusOverrides ?? {},
        catalog: options.catalog ?? ANALYSIS_PLAN_CATALOG,
    };
}

export function getAnalysisPlan(planId: PlanId): AnalysisPlan {
    return ANALYSIS_PLAN_CATALOG[planId];
}

export function getEffectivePlanLaunchStatus(
    planId: PlanId,
    overrides: PlanLaunchStatusOverrides = {},
    catalog: PlanEligibilityCatalog = ANALYSIS_PLAN_CATALOG
): PlanLaunchStatus {
    const override = overrides[planId];
    if (override === undefined) {
        return catalogEntry(catalog, planId).launchStatus;
    }
    if (!isPlanLaunchStatusOverrideAllowed(planId, override, catalog)) {
        throw new RangeError(
            `${planId} launch status cannot be promoted beyond the server catalog.`
        );
    }
    return override;
}

export function isPlanLaunchStatusOverrideAllowed(
    planId: PlanId,
    effectiveStatus: PlanLaunchStatus,
    catalog: PlanEligibilityCatalog = ANALYSIS_PLAN_CATALOG
): boolean {
    const configuredStatus = catalogEntry(catalog, planId).launchStatus;
    const restrictiveness: Record<PlanLaunchStatus, number> = {
        disabled: 0,
        test_only: 1,
        production: 2,
    };
    return restrictiveness[effectiveStatus] <= restrictiveness[configuredStatus];
}

export function determinePlanEligibility(
    input: RelationshipCounts,
    options: PlanEligibilityOptions = {}
): PlanEligibility {
    const counts = validatedCounts(input);
    const resolved = resolvedOptions(options);
    const planIds = snapshotPlanIds(Object.keys(resolved.catalog));
    const capacityRequiredPlanIndex = planIds.findIndex(planId => (
        supportsCounts(catalogEntry(resolved.catalog, planId), counts)
    ));

    if (capacityRequiredPlanIndex === -1) {
        const topPlan = catalogEntry(resolved.catalog, planIds[planIds.length - 1]);
        return Object.freeze({
            status: 'blocked',
            reason: 'over_plus_capacity',
            counts,
            maximumSupported: Object.freeze({
                followers: topPlan.relationshipCapacity.followers,
                following: topPlan.relationshipCapacity.following,
            }),
        });
    }

    const capacityRequiredPlanId = planIds[capacityRequiredPlanIndex];
    const selectablePlanIds = planIds.slice(capacityRequiredPlanIndex).filter(planId => (
        planSupportsAccessMode(
            getEffectivePlanLaunchStatus(
                planId,
                resolved.launchStatusOverrides,
                resolved.catalog
            ),
            resolved.accessMode
        )
    ));

    if (selectablePlanIds.length === 0) {
        return Object.freeze({
            status: 'blocked',
            reason: 'launch_gate',
            capacityRequiredPlanId,
            counts,
        });
    }

    const requiredPlanId = selectablePlanIds[0];
    return Object.freeze({
        status: 'eligible',
        capacityRequiredPlanId,
        requiredPlanId,
        selectablePlanIds: Object.freeze(selectablePlanIds),
        counts,
    });
}

export function assessPlanSelection(
    selectedPlanId: PlanId,
    counts: RelationshipCounts,
    options: PlanEligibilityOptions = {}
): PlanSelectionAssessment {
    const eligibility = determinePlanEligibility(counts, options);
    if (eligibility.status === 'blocked') {
        if (eligibility.reason === 'launch_gate') {
            return Object.freeze({
                allowed: false,
                selectedPlanId,
                reason: 'launch_gate',
                requiredPlanId: null,
            });
        }
        return Object.freeze({
            allowed: false,
            selectedPlanId,
            reason: 'over_plus_capacity',
        });
    }

    if (!eligibility.selectablePlanIds.includes(selectedPlanId)) {
        const selectedPlanIndex = PLAN_IDS.indexOf(selectedPlanId);
        const capacityRequiredPlanIndex = PLAN_IDS.indexOf(eligibility.capacityRequiredPlanId);
        if (selectedPlanIndex >= capacityRequiredPlanIndex) {
            return Object.freeze({
                allowed: false,
                selectedPlanId,
                reason: 'launch_gate',
                requiredPlanId: eligibility.requiredPlanId,
            });
        }
        return Object.freeze({
            allowed: false,
            selectedPlanId,
            reason: 'below_required_plan',
            requiredPlanId: eligibility.requiredPlanId,
        });
    }

    return Object.freeze({
        allowed: true,
        selectedPlanId,
        requiredPlanId: eligibility.requiredPlanId,
    });
}

export function buildPlanSelectionCards(
    input: RelationshipCounts,
    options: PlanEligibilityOptions = {}
): readonly PlanSelectionCardState[] {
    const counts = validatedCounts(input);
    const resolved = resolvedOptions(options);
    const eligibility = determinePlanEligibility(counts, resolved);
    const planIds = snapshotPlanIds(Object.keys(resolved.catalog));
    const capacityRequiredPlanIndex = planIds.findIndex(planId => (
        supportsCounts(catalogEntry(resolved.catalog, planId), counts)
    ));

    return Object.freeze(planIds.map((planId, index): PlanSelectionCardState => {
        const launchStatus = getEffectivePlanLaunchStatus(
            planId,
            resolved.launchStatusOverrides,
            resolved.catalog
        );
        if (capacityRequiredPlanIndex === -1 || index < capacityRequiredPlanIndex) {
            return Object.freeze({
                planId,
                launchStatus,
                selectionState: 'unavailable',
                unavailableReason: 'below_required_plan',
            });
        }

        const selectable = planSupportsAccessMode(launchStatus, resolved.accessMode);
        if (!selectable || eligibility.status === 'blocked') {
            return Object.freeze({
                planId,
                launchStatus,
                selectionState: 'unavailable',
                unavailableReason: 'launch_gate',
            });
        }

        return Object.freeze({
            planId,
            launchStatus,
            selectionState: planId === eligibility.requiredPlanId
                ? 'required'
                : 'available_upgrade',
            unavailableReason: null,
        });
    }));
}

export function minimumCompleteRelationshipCount(
    detected: number,
    policy?: RelationshipCoveragePolicy,
): number {
    assertCount(detected, 'detected');
    return requiredRelationshipCount(detected, policy);
}

export function assessRelationshipCoverage(
    detected: number,
    collected: number,
    policy?: RelationshipCoveragePolicy,
): RelationshipCoverageAssessment {
    assertCount(detected, 'detected');
    assertCount(collected, 'collected');

    const minimumRequired = minimumCompleteRelationshipCount(detected, policy);
    return Object.freeze({
        detected,
        collected,
        minimumRequired,
        coverageRatio: detected === 0 ? 1 : Math.min(collected / detected, 1),
        meetsCoverageGate: collected >= minimumRequired,
        exactCountMatch: collected === detected,
    });
}

export function calculateDetailedScreeningScope(
    planId: PlanId,
    detected: number
): DetailedScreeningScope {
    assertCount(detected, 'detected');
    const screened = Math.min(detected, getAnalysisPlan(planId).detailedMutualLimit);
    return Object.freeze({
        detected,
        screened,
        notScreened: detected - screened,
        isFullyScreened: screened === detected,
    });
}
