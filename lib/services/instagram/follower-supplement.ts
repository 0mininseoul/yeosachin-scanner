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
    return mergeSnapshots(primary, supplement, expected, policy, 9, 'follower');
}

/**
 * Union of two lists of one side that Instagram served on separate reads. Instagram truncates
 * each read differently (order d4c2de66: the same Actor returned 99, 28 and then 111 of 116
 * following), so a later read can add accounts an earlier one missed. Both reads must share at
 * least 80% of the smaller list, agree on every account ID, and stay within the declared count.
 * The declared count is read before collection and the list keeps changing, so when the union
 * exceeds it but the later read alone meets the policy, the later read is kept on its own.
 */
export function mergeRelationshipSnapshots(
    earlier: readonly InstagramFollower[],
    later: readonly InstagramFollower[],
    expected: number,
    policy?: RelationshipCoveragePolicy
): InstagramFollower[] {
    return mergeSnapshots(earlier, later, expected, policy, 8, 'relationship');
}

function mergeSnapshots(
    primary: readonly InstagramFollower[],
    supplement: readonly InstagramFollower[],
    expected: number,
    policy: RelationshipCoveragePolicy | undefined,
    minimumOverlapTenths: 8 | 9,
    label: 'follower' | 'relationship'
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
    const attributed = smallerSource > 0 && overlap * 10 >= smallerSource * minimumOverlapTenths;
    if (attributed && byId.size > expected && label === 'relationship' && supplementIds.size <= expected
        && relationshipCoveragePasses(supplementIds.size, expected, policy)) {
        const kept = new Map<string, InstagramFollower>();
        for (const row of supplement) if (!kept.has(row.providerUserId!)) kept.set(row.providerUserId!, row);
        return [...kept.values()];
    }
    if (!attributed || byId.size > expected) {
        throw new Error(`SCRAPING_INCOMPLETE_ERROR: ${label} snapshots cannot be attributed to the same list.`);
    }
    if (!relationshipCoveragePasses(byId.size, expected, policy)) {
        throw new RelationshipCoverageIncompleteError(byId.size, expected, policy);
    }
    return [...byId.values()];
}
