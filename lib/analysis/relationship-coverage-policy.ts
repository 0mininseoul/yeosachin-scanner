export const RELATIONSHIP_COVERAGE_POLICY = 'allow_missing_10_v1' as const;

export type RelationshipCoveragePolicy = typeof RELATIONSHIP_COVERAGE_POLICY;

export function requiredRelationshipCount(
    declaredCount: number,
    policy?: RelationshipCoveragePolicy | null,
): number {
    const permittedMissing = policy === RELATIONSHIP_COVERAGE_POLICY
        ? Math.min(Math.floor(declaredCount / 10), 10)
        : Math.floor(declaredCount / 100);
    return declaredCount - permittedMissing;
}

export function relationshipCoveragePasses(
    collectedCount: number,
    declaredCount: number,
    policy?: RelationshipCoveragePolicy | null,
): boolean {
    return collectedCount >= requiredRelationshipCount(declaredCount, policy);
}

/**
 * The collector read the whole list Instagram serves, yet it is shorter than the declared count:
 * the counter also counts deactivated or restricted accounts that are never listed.
 */
export const PROVIDER_FULL_AVAILABLE_SET_WAIVER = 'provider_full_available_set' as const;

/** A provider-attested complete list may miss the policy, but never by more than 20% of the declared count. */
export function fullAvailableSetCoverageMet(collectedCount: number, declaredCount: number): boolean {
    return Number.isSafeInteger(collectedCount) && Number.isSafeInteger(declaredCount)
        && declaredCount > 0 && collectedCount >= 0 && collectedCount <= declaredCount
        && collectedCount * 5 >= declaredCount * 4;
}
