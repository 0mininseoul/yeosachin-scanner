import type { InstagramFollower } from '@/lib/types/instagram';
import { relationshipCoveragePasses, type RelationshipCoveragePolicy } from '@/lib/analysis/relationship-coverage-policy';
import { RelationshipCoverageIncompleteError } from './completeness';

export const FOLLOWER_SUPPLEMENT_MAX_START_GAP_MS = 6 * 60_000;

export function assertConsistentFollowerIdentities(rows: readonly InstagramFollower[]): void {
    const byId = new Map<string, string>();
    const byName = new Map<string, string>();
    for (const row of rows) {
        const name = row.username.toLowerCase();
        const id = row.providerUserId;
        if (!id || !/^[1-9]\d*$/.test(id)
            || (byId.has(id) && byId.get(id) !== name)
            || (byName.has(name) && byName.get(name) !== id)) {
            throw new Error('SCRAPING_INCOMPLETE_ERROR: follower snapshot identities conflict.');
        }
        byId.set(id, name);
        byName.set(name, id);
    }
}

export function mergeFollowerSnapshots(
    primary: readonly InstagramFollower[],
    supplement: readonly InstagramFollower[],
    expected: number,
    policy?: RelationshipCoveragePolicy
): InstagramFollower[] {
    assertConsistentFollowerIdentities([...primary, ...supplement]);
    const byId = new Map<string, InstagramFollower>();
    const primaryIds = new Set<string>();
    const supplementIds = new Set<string>();
    for (const [rows, sourceIds] of [
        [primary, primaryIds], [supplement, supplementIds],
    ] as const) {
        for (const row of rows) {
            const id = row.providerUserId!;
            const previous = byId.get(id);
            if (!previous) byId.set(id, row);
            else if (row.isPrivate && !previous.isPrivate) {
                byId.set(id, { ...previous, isPrivate: true });
            }
            sourceIds.add(id);
        }
    }
    const overlap = [...supplementIds].filter(id => primaryIds.has(id)).length;
    const smallerSource = Math.min(primaryIds.size, supplementIds.size);
    if (!smallerSource || overlap * 10 < smallerSource * 9 || byId.size > expected) {
        throw new Error('SCRAPING_INCOMPLETE_ERROR: follower snapshots cannot be attributed to the same list.');
    }
    if (!relationshipCoveragePasses(byId.size, expected, policy)) {
        throw new RelationshipCoverageIncompleteError(byId.size, expected, policy);
    }
    return [...byId.values()];
}
