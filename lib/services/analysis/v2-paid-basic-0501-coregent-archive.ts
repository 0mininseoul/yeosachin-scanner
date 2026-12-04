import { createHash } from 'node:crypto';
import { ApifyClient } from 'apify-client';
import { RELATIONSHIP_COVERAGE_POLICY } from '@/lib/analysis/relationship-coverage-policy';
import { validateRelationshipCompleteness } from '@/lib/services/instagram/completeness';
import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    parseApifyCoregentFollowerDataset,
    parseApifyCoregentFollowingDataset,
} from '@/lib/services/instagram/providers/apify';
import { selectApifyApiToken } from '@/lib/services/instagram/providers/apify-relationship';
import type { InstagramFollower } from '@/lib/types/instagram';
import {
    readRetainedApifyRelationshipDataset,
    type RetainedRelationshipReadClient,
} from './v2-paid-basic-retained-relationships';

const TARGET_SHA = '8bf8ec6ee8d085d6ce83fe98a27f66dbdc6fd38d37c96df3c4dcd4956c05dfd0';
export const BASIC_0501_COREGENT_ARCHIVE_RECEIPT =
    'd1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e';

const sides = [
    {
        side: 'followers', type: 'FOLLOWER', declaredCount: 363, count: 359,
        membership: '600964120af3715ec0b130c5ac6eea9b4110f675174dcccfefb094624fcd1bf8', parse: parseApifyCoregentFollowerDataset,
    },
    {
        side: 'following', type: 'FOLLOWING', declaredCount: 381, count: 378,
        membership: 'c3704784c82fc20118fb7bb46426c6f497ae5e7315c4abf1304b51507313f2bc', parse: parseApifyCoregentFollowingDataset,
    },
] as const;

function sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
}

export async function loadPaidBasic0501CoregentArchive(
    target: string,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    }),
): Promise<{ side: 'followers' | 'following'; declaredCount: number; runSha: string; rows: InstagramFollower[] }[]> {
    if (sha256(target) !== TARGET_SHA) throw new Error('ADOPTION_DATASET_UNAVAILABLE');

    try {
        const items = await readRetainedApifyRelationshipDataset(
            createClient(),
            {
                actor: APIFY_COREGENT_FOLLOWING_ACTOR_ID, build: '1.0.13',
                run: BASIC_0501_COREGENT_ARCHIVE_RECEIPT,
                dataset: '086e37cd03fcc46d731bec0c9be3fc1b4064246392e4657fd450b561931f4bd7',
                start: '2026-12-04T19:51:32.685Z', rows: 739, actualUsd: 0.737,
            },
            1,
            value => {
                const input = record(value);
                return Array.isArray(input.profiles) && input.profiles.length === 1
                    && typeof input.profiles[0] === 'string' && input.profiles[0].toLowerCase() === target
                    && input.relationshipType === 'BOTH' && input.maxFollowersPerProfile === 363
                    && input.maxFollowingPerProfile === 381 && input.includePrivateAccounts === true
                    && !input.includeProfileMetrics && !input.verifiedOnly && input.maxConcurrency === 1
                    && input.maxRetries === 0 && record(input.proxyConfiguration).useApifyProxy === false;
            },
            { historySearchLimit: 2_000, requireDatasetRunBinding: true, expectedChargeCapUsd: 0.93 },
        );
        if (items.some(item => item.relationshipType !== 'FOLLOWER' && item.relationshipType !== 'FOLLOWING')
            || new Set(items.map(item => String(record(item.sourceProfile).id))).size !== 1) {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        return sides.map(({ side, type, declaredCount, count, membership, parse }) => {
            const sideItems = items.filter(item => item.relationshipType === type);
            const summary = sideItems.find(item => item.rowType === 'summary');
            if (summary?.coverageStatus !== 'FULL_AVAILABLE_SET') throw new Error('ADOPTION_DATASET_UNAVAILABLE');
            const rows = validateRelationshipCompleteness(
                parse(sideItems, target, side, declaredCount),
                declaredCount,
                RELATIONSHIP_COVERAGE_POLICY,
            );
            if (rows.length !== count || sha256(rows.map(row => row.username.trim().toLowerCase()).sort().join('\n')) !== membership) {
                throw new Error('ADOPTION_DATASET_UNAVAILABLE');
            }
            return { side, declaredCount, runSha: BASIC_0501_COREGENT_ARCHIVE_RECEIPT, rows };
        });
    } catch {
        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    }
}
