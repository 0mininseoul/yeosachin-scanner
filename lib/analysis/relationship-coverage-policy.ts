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
 * Every paid Actor returned the same accounts for a side, yet fewer than the policy needs: the
 * profile counter also counts accounts Instagram does not list (order 43d0d51a, 2026-12-15).
 */
export const AGREED_PROVIDER_LIST_WAIVER = 'agreed_provider_list' as const;

/** An agreed list may miss the policy, but never by more than 5% of the declared count. */
export function agreedProviderListCoverageMet(collectedCount: number, declaredCount: number): boolean {
    return Number.isSafeInteger(collectedCount) && Number.isSafeInteger(declaredCount)
        && declaredCount > 0 && collectedCount >= 0 && collectedCount <= declaredCount
        && collectedCount * 20 >= declaredCount * 19;
}
