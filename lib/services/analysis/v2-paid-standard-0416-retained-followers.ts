import { createHash } from 'node:crypto';
import { ApifyClient } from 'apify-client';
import { RELATIONSHIP_COVERAGE_POLICY } from '@/lib/analysis/relationship-coverage-policy';
import { validateRelationshipCompleteness } from '@/lib/services/instagram/completeness';
import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
    parseApifyCoregentFollowerDataset,
    parseApifyOfficialRelationshipDataset,
} from '@/lib/services/instagram/providers/apify';
import { selectApifyApiToken } from '@/lib/services/instagram/providers/apify-relationship';
import type { InstagramFollower } from '@/lib/types/instagram';
import {
    readRetainedApifyRelationshipDataset,
    type RetainedRelationshipReadClient,
} from './v2-paid-basic-retained-relationships';

const TARGET_SHA = '7eca8fd11814b72621852a54c28c02e65dba7e00c6c04ba1a65970d36afe6912';
const MEMBERSHIP_SHA = 'e4bead4f8b9838f721b6fae0054d47e2cc1fb996ed9c858fe5b29e9839d9858f';
export const STANDARD_0416_RETAINED_FOLLOWER_RECEIPT =
    'd5132c9ac01bb28e1d680f100557614459dfbaf97ecd2d021b79d69fd73fe186';
export const STANDARD_0416_RETAINED_FOLLOWING_RECEIPT =
    'c1705db84d00ce1bb43d1aaf280b8c573da3dd54c2c398604ff6cedf2b03a93e';

function sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
}

export async function loadPaidStandard0416RetainedFollowers(
    target: string,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    }),
): Promise<InstagramFollower[]> {
    if (sha256(target) !== TARGET_SHA) throw new Error('ADOPTION_DATASET_UNAVAILABLE');

    try {
        const items = await readRetainedApifyRelationshipDataset(
            createClient(),
            {
                actor: APIFY_COREGENT_FOLLOWING_ACTOR_ID, build: '1.0.13',
                run: STANDARD_0416_RETAINED_FOLLOWER_RECEIPT,
                dataset: '98f92424979a2dada90117c8bbc139e005ef8a0b895b45b89a7763c09865d13b',
                start: '2026-12-04T17:33:27.038+09:00', rows: 427, actualUsd: 0.426,
            },
            4_001,
            value => {
                const input = record(value);
                return Array.isArray(input.profiles) && input.profiles.length === 1
                    && typeof input.profiles[0] === 'string' && input.profiles[0].toLowerCase() === target
                    && input.relationshipType === 'FOLLOWERS' && input.maxFollowersPerProfile === 428
                    && input.includePrivateAccounts === true && input.includeProfileMetrics === false
                    && input.verifiedOnly === false && input.maxConcurrency === 1 && input.maxRetries === 0
                    && record(input.proxyConfiguration).useApifyProxy === false;
            },
            { historySearchLimit: 2_000 },
        );
        const summary = items.find(item => item.rowType === 'summary');
        const sourceCounts = new Set(items.map(item => record(item.sourceProfile).followersCount)
            .filter((count): count is number => typeof count === 'number' && Number.isInteger(count)));
        if (summary?.coverageStatus !== 'FULL_AVAILABLE_SET'
            || sourceCounts.size !== 1 || !sourceCounts.has(428)
            || record(summary.coverage).filteredOut !== 0) throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        const rows = validateRelationshipCompleteness(
            parseApifyCoregentFollowerDataset(items, target, 'followers', 428), 428,
        );
        const membership = sha256(rows.map(row => row.username.trim().toLowerCase()).sort().join('\n'));
        if (rows.length !== 426 || membership !== MEMBERSHIP_SHA) {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        return rows;
    } catch {
        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    }
}

export async function loadPaidStandard0416RetainedFollowing(
    target: string,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    }),
): Promise<InstagramFollower[]> {
    if (sha256(target) !== TARGET_SHA) throw new Error('ADOPTION_DATASET_UNAVAILABLE');

    try {
        const items = await readRetainedApifyRelationshipDataset(
            createClient(),
            {
                actor: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
                build: '0.0.227',
                run: STANDARD_0416_RETAINED_FOLLOWING_RECEIPT,
                dataset: 'af1dbc26e6567411ef369e76da5a32639bdef414d391cbf20f485dcc95d82fc8',
                start: '2026-12-03T05:33:58.572Z',
                rows: 353,
                actualUsd: 0.4942,
            },
            1,
            value => {
                const input = record(value);
                return Array.isArray(input.usernames) && input.usernames.length === 1
                    && typeof input.usernames[0] === 'string'
                    && input.usernames[0].toLowerCase() === target
                    && input.dataToScrape === 'following' && input.resultsLimit === 357;
            },
            { historySearchLimit: 2_000, requireDatasetRunBinding: true },
        );
        const rows = validateRelationshipCompleteness(
            parseApifyOfficialRelationshipDataset(items, target, 'following', 357),
            357,
            RELATIONSHIP_COVERAGE_POLICY,
        );
        const membership = sha256(rows.map(row => row.username.trim().toLowerCase()).sort().join('\n'));
        if (rows.length !== 353 || membership !== '5e39fe1d4774613a66c4f012aee33ca3d8b9258c393effb2e80266598e373d8f') {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        return rows;
    } catch {
        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    }
}
