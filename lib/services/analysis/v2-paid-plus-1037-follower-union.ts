import { createHash } from 'node:crypto';
import { ApifyClient } from 'apify-client';
import { assertConsistentFollowerIdentities } from '@/lib/services/instagram/follower-supplement';
import {
    APIFY_RELATIONSHIP_ACTOR_ID,
    parseApifyRelationshipDataset,
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    parseApifyCoregentFollowerDataset,
} from '@/lib/services/instagram/providers/apify';
import { selectApifyApiToken } from '@/lib/services/instagram/providers/apify-relationship';
import type { InstagramFollower } from '@/lib/types/instagram';
import { readRetainedApifyRelationshipDataset, type RetainedRelationshipReadClient } from './v2-paid-basic-retained-relationships';

const TARGET_SHA = '288c8ab1bb336a76d0c797537e9030cd2b9f4b31b1079e561f4ccd8c0a9500b3';
const DECLARED = 1080;
const PRIMARY = {
    actor: APIFY_RELATIONSHIP_ACTOR_ID, build: '0.0.98',
    run: '32ce765d7a5d71a09aba8ebe150dba504a3dc0529b87efba857ee1577f0eb54a',
    dataset: '599a28600ce281ba3d056097493fb14a68ad5737fdd4ff71763044ab020a0b6f',
    start: '2026-12-04T01:42:40.979Z', rows: 1040, actualUsd: 0.676,
};
const COREGENT = {
    actor: APIFY_COREGENT_FOLLOWING_ACTOR_ID, build: '1.0.13',
    run: 'eb70674f11f61935db19854350d074c98057f9cadeddc5f9ff9c61f0a82677b8',
    dataset: '126a4097bc954b500004a031ae3c7e7e2f0070dc8b9ae96eed42bbfd5ab27ab9',
    start: '2026-12-04T03:18:22.897Z', rows: 449, actualUsd: 0.448,
};

function sha(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

export const PLUS_1037_FOLLOWER_UNION_RECEIPT = sha([PRIMARY.run, COREGENT.run].join('\n'));

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
}

function membership(rows: readonly InstagramFollower[]): string {
    return sha(rows.map(row => [
        row.username.toLowerCase(), row.providerUserId, Number(row.isPrivate), Number(row.isVerified),
    ].join('\t')).sort().join('\n'));
}

export async function loadPaidPlus1037FollowerUnion(
    target: string,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    }),
): Promise<InstagramFollower[]> {
    if (sha(target) !== TARGET_SHA) throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    try {
        const client = createClient();
        const [primaryItems, coregentItems] = await Promise.all([
            readRetainedApifyRelationshipDataset(client, PRIMARY, 1, value => {
                const input = record(value);
                return Array.isArray(input.Account) && input.Account.length === 1
                    && typeof input.Account[0] === 'string' && input.Account[0].toLowerCase() === target
                    && input.dataToScrape === 'Followers' && input.resultsLimit === DECLARED;
            }, { historySearchLimit: 2_000, requireDatasetRunBinding: true, expectedChargeCapUsd: 0.918 }),
            readRetainedApifyRelationshipDataset(client, COREGENT, 1, value => {
                const input = record(value);
                return Array.isArray(input.profiles) && input.profiles.length === 1
                    && typeof input.profiles[0] === 'string' && input.profiles[0].toLowerCase() === target
                    && input.relationshipType === 'FOLLOWERS' && input.maxFollowersPerProfile === DECLARED
                    && input.maxFollowingPerProfile === 1000 && input.includePrivateAccounts === true
                    && !input.includeProfileMetrics && !input.verifiedOnly && input.maxRetries === 0
                    && input.maxConcurrency === 1 && record(input.proxyConfiguration).useApifyProxy === false;
            }, { historySearchLimit: 2_000, requireDatasetRunBinding: true, expectedChargeCapUsd: 1.45 }),
        ]);
        const primary = parseApifyRelationshipDataset(primaryItems, target, 'followers', DECLARED, true);
        if (coregentItems.find(item => item.rowType === 'summary')?.coverageStatus !== 'PARTIAL_PUBLIC') {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        const coregent = parseApifyCoregentFollowerDataset(coregentItems, target, 'followers', DECLARED);
        assertConsistentFollowerIdentities([...primary, ...coregent]);
        const primaryById = new Map(primary.map(row => [row.providerUserId, row]));
        const coregentById = new Map(coregent.map(row => [row.providerUserId, row]));
        const overlap = [...coregentById.keys()].filter(key => primaryById.has(key)).length;
        const supplement = [...coregentById].filter(([id]) => !primaryById.has(id)).map(([, row]) => row);
        const followers = [...primaryById.values(), ...supplement];
        if (coregent.length !== 448 || primaryById.size !== 1040 || coregentById.size !== 448
            || membership([...primaryById.values()]) !== '1740cd0e0ee8c32affb4cfe40f54b0e45d084c24dcb129ca7635d7a48a08a053'
            || membership([...coregentById.values()]) !== '7e476e454c7cb38a26ce463d2a22fb637d888b3007a8c5fb92af7d9e24481cd0'
            || overlap !== 444 || followers.length !== 1044
            || membership(followers) !== 'c37421afc328915493f3ff6f5df484aa35330a3e98a1a156d514e4c478087a6b') {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        return followers;
    } catch {
        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    }
}
