import type { InstagramFollower } from '@/lib/types/instagram';
import { requiredRelationshipCount, type RelationshipCoveragePolicy } from '@/lib/analysis/relationship-coverage-policy';
import { isInstagramUsername } from './username';

export const RELATIONSHIP_MIN_COVERAGE_RATIO = 0.99;

export class RelationshipCoverageIncompleteError extends Error {
    constructor(collected: number, expected: number, policy?: RelationshipCoveragePolicy) {
        super(
            `SCRAPING_INCOMPLETE_ERROR: collected ${collected} unique of ${expected} relationships; `
            + (policy
                ? `at least ${requiredRelationshipCount(expected, policy)} relationships are required.`
                : `${RELATIONSHIP_MIN_COVERAGE_RATIO * 100}% coverage is required.`)
        );
    }
}

export function expectedRelationshipCount(declaredCount: unknown, limit: number): number {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 500_000) {
        throw new Error('SCRAPING_CONFIG_ERROR: relationship limit is invalid.');
    }
    if (!Number.isSafeInteger(declaredCount) || (declaredCount as number) < 0) {
        throw new Error('SCRAPING_SCHEMA_ERROR: profile relationship count is invalid.');
    }
    return Math.min(declaredCount as number, limit);
}

export function minimumCompleteRelationshipCount(
    expectedCount: number,
    policy?: RelationshipCoveragePolicy
): number {
    if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
        throw new Error('SCRAPING_CONFIG_ERROR: expected relationship count is invalid.');
    }
    return requiredRelationshipCount(expectedCount, policy);
}

export function uniqueRelationshipRows<T extends InstagramFollower>(result: T[]): T[] {
    const unique = new Map<string, T>();
    for (const row of result) {
        const username = typeof row?.username === 'string' ? row.username.trim() : '';
        if (!isInstagramUsername(username)) {
            throw new Error('SCRAPING_SCHEMA_ERROR: relationship row username is invalid.');
        }
        const key = username.toLowerCase();
        if (!unique.has(key)) unique.set(key, row);
    }

    return [...unique.values()];
}

export function validateRelationshipCompleteness<T extends InstagramFollower>(
    result: T[],
    expectedCount: number,
    policy?: RelationshipCoveragePolicy
): T[] {
    const uniqueResult = uniqueRelationshipRows(result);
    const minimumComplete = minimumCompleteRelationshipCount(expectedCount, policy);
    if (uniqueResult.length < minimumComplete) {
        throw new RelationshipCoverageIncompleteError(uniqueResult.length, expectedCount, policy);
    }
    return uniqueResult;
}

/**
 * True when every list holds exactly the same accounts and no two lists give one account different
 * Instagram IDs. A short list is accepted only when every paid Actor read it the same way.
 */
export function relationshipListsAgree(lists: readonly (readonly InstagramFollower[])[]): boolean {
    if (lists.length < 2) return false;
    const ids = new Map<string, string>();
    let reference: ReadonlySet<string> | undefined;
    for (const list of lists) {
        const members = new Set<string>();
        for (const row of list) {
            const username = row.username.trim().toLowerCase();
            members.add(username);
            if (!row.providerUserId) continue;
            const known = ids.get(username);
            if (known && known !== row.providerUserId) return false;
            ids.set(username, row.providerUserId);
        }
        if (members.size === 0) return false;
        if (reference && (reference.size !== members.size || [...members].some(member => !reference?.has(member)))) {
            return false;
        }
        reference ??= members;
    }
    return true;
}

/** A complete replacement must corroborate every usable earlier list for the same side. */
export function assertRelationshipReplacementMembership(
    replacement: readonly InstagramFollower[],
    witnesses: readonly (readonly InstagramFollower[])[],
): void {
    const membership = (rows: readonly InstagramFollower[]) => new Map(
        rows.map(row => [row.username.trim().toLowerCase(), row.providerUserId]),
    );
    const replacementMembers = membership(replacement);
    if (witnesses.length === 0) {
        throw new Error('SCRAPING_RELATIONSHIP_REPLACEMENT_MISMATCH: no earlier list to corroborate.');
    }
    for (const witness of witnesses) {
        const earlierMembers = membership(witness);
        let overlap = 0;
        for (const [username, providerId] of earlierMembers) {
            if (!replacementMembers.has(username)) continue;
            const replacementId = replacementMembers.get(username);
            if (providerId && replacementId && providerId !== replacementId) {
                throw new Error('SCRAPING_RELATIONSHIP_REPLACEMENT_MISMATCH: Instagram account IDs disagree.');
            }
            overlap++;
        }
        // The overlap must cover both lists. A tiny earlier list cannot vouch for a full replacement.
        const comparable = Math.max(earlierMembers.size, replacementMembers.size);
        if (comparable === 0 || overlap * 10 < comparable * 9) {
            throw new Error('SCRAPING_RELATIONSHIP_REPLACEMENT_MISMATCH: overlap covers fewer than 90% of one of the lists.');
        }
    }
}
