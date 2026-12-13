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
 * A list read to its end must hold every account an earlier list for the same side saw.
 * Used before a list below the coverage policy is accepted as the whole served list.
 */
export function assertRelationshipListContainsWitnesses(
    list: readonly InstagramFollower[],
    witnesses: readonly (readonly InstagramFollower[])[],
): void {
    if (witnesses.length === 0) {
        throw new Error('SCRAPING_RELATIONSHIP_REPLACEMENT_MISMATCH: no earlier list to corroborate.');
    }
    const members = new Map(list.map(row => [row.username.trim().toLowerCase(), row.providerUserId]));
    for (const witness of witnesses) {
        for (const row of witness) {
            const username = row.username.trim().toLowerCase();
            if (!members.has(username)) {
                throw new Error('SCRAPING_RELATIONSHIP_REPLACEMENT_MISMATCH: an earlier list has an account the full list lacks.');
            }
            const id = members.get(username);
            if (row.providerUserId && id && row.providerUserId !== id) {
                throw new Error('SCRAPING_RELATIONSHIP_REPLACEMENT_MISMATCH: Instagram account IDs disagree.');
            }
        }
    }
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
