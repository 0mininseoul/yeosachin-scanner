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
