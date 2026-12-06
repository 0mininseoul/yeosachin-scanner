import { createHash } from 'node:crypto';
import { ApifyClient } from 'apify-client';
import { assertConsistentFollowerIdentities } from '@/lib/services/instagram/follower-supplement';
import { APIFY_RELATIONSHIP_ACTOR_ID, parseApifyRelationshipDataset } from '@/lib/services/instagram/providers/apify';
import { selectApifyApiToken } from '@/lib/services/instagram/providers/apify-relationship';
import { CODERX_RELATIONSHIP_ACTOR_ID, parseCoderXRelationshipDataset } from '@/lib/services/instagram/providers/coderx';
import type { InstagramFollower } from '@/lib/types/instagram';
import { readRetainedApifyRelationshipDataset, type RetainedRelationshipReadClient } from './v2-paid-basic-retained-relationships';

const TARGET_SHA = '46e49f6212f11286db19ce8efb77962eb80c0a34973629e7f84a06ce9be5bef5';
const DECLARED = 694;
const PRIMARY = {
    actor: APIFY_RELATIONSHIP_ACTOR_ID, build: '0.0.98',
    run: '159ac24870bfdbda82fc40afa511c96c0ee28c1950ab4102df43aef947719807',
    dataset: '4120472c7b692fa30b1213d3f3cdb4aa1255cf3841e8bd5eb8d13e36ca6d2da6',
    start: '2026-12-03T11:22:24.123Z', rows: 602, actualUsd: 0.3913,
};
const CODERX = {
    actor: CODERX_RELATIONSHIP_ACTOR_ID, build: '0.0.64',
    run: '53125d197c0ca3bb16b28b02223b23cceb2a9b4ea97adc79052512273a1cb4e6',
    dataset: '7615a0adfe7800210e2246770c8b082907aac8621ef0bf1c2f04de270f6109ac',
    start: '2026-12-04T20:53:42.114Z', rows: 663, actualUsd: 0.7976,
};

function sha(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

export const STANDARD_1053_FOLLOWER_UNION_RECEIPT = sha([PRIMARY.run, CODERX.run].join('\n'));

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
}

function membership(rows: readonly InstagramFollower[]): string {
    return sha(rows.map(row => [
        row.username.toLowerCase(), row.providerUserId, Number(row.isPrivate), Number(row.isVerified),
    ].join('\t')).sort().join('\n'));
}

export async function loadPaidStandard1053FollowerUnion(
    target: string,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    }),
): Promise<InstagramFollower[]> {
    if (sha(target) !== TARGET_SHA) throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    try {
        const client = createClient();
        const [primaryItems, coderxItems] = await Promise.all([
            readRetainedApifyRelationshipDataset(client, PRIMARY, 1, value => {
                const input = record(value);
                return Array.isArray(input.Account) && input.Account.length === 1
                    && typeof input.Account[0] === 'string' && input.Account[0].toLowerCase() === target
                    && input.dataToScrape === 'Followers' && input.resultsLimit === DECLARED;
            }, { historySearchLimit: 2_000, expectedChargeCapUsd: 0.5899 }),
            readRetainedApifyRelationshipDataset(client, CODERX, 1, value => {
                const input = record(value);
                return Object.keys(input).length === 3 && typeof input.username === 'string'
                    && input.username.toLowerCase() === target && input.scrape_type === 'followers'
                    && input.max_items === DECLARED;
            }, { historySearchLimit: 2_000, requireDatasetRunBinding: true, expectedChargeCapUsd: 0.9042 }),
        ]);
        const primary = parseApifyRelationshipDataset(primaryItems, target, 'followers', DECLARED, true);
        const coderx = parseCoderXRelationshipDataset(coderxItems, target, 'followers', DECLARED, true);
        assertConsistentFollowerIdentities([...primary, ...coderx]);
        const primaryById = new Map(primary.map(row => [row.providerUserId, row]));
        const coderxById = new Map(coderx.map(row => [row.providerUserId, row]));
        const overlap = [...coderxById.keys()].filter(key => primaryById.has(key)).length;
        const followers = [...new Map([...coderxById, ...primaryById]).values()];
        if (coderx.length !== 663 || primaryById.size !== 602 || coderxById.size !== 471
            || membership([...primaryById.values()]) !== 'bad61982393b4f747a6d1f71fd190a998b941f1764d2c54b43a8a0000bad5883'
            || membership([...coderxById.values()]) !== 'c5aae8604017eb25dbf886899b26befc245c60aa75398e19b11ac896467582bc'
            || overlap !== 413 || followers.length !== 660
            || membership(followers) !== '9b8ee9b6aa52ef1f1bf980b0ba28fe5c19917f9fd2b7dfa2d09e98fcee291955') {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        return followers;
    } catch {
        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    }
}
