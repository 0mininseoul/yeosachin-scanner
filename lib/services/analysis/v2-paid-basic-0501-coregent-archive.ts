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

type Scope = '0501' | '1332';

export const BASIC_0501_COREGENT_ARCHIVE_RECEIPT =
    'd1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e';
export const BASIC_1332_COREGENT_ARCHIVE_RECEIPT =
    '14963381d7e69929dbc3524ec6a94c769caea2d75b7d6b5b9ebdafa63fd7b38a';

const scopes = {
    '0501': {
        targetSha: '8bf8ec6ee8d085d6ce83fe98a27f66dbdc6fd38d37c96df3c4dcd4956c05dfd0',
        followers: { declared: 363, count: 359, coverageStatus: 'FULL_AVAILABLE_SET', membership: '600964120af3715ec0b130c5ac6eea9b4110f675174dcccfefb094624fcd1bf8' },
        following: { declared: 381, count: 378, coverageStatus: 'FULL_AVAILABLE_SET', membership: 'c3704784c82fc20118fb7bb46426c6f497ae5e7315c4abf1304b51507313f2bc' },
        run: BASIC_0501_COREGENT_ARCHIVE_RECEIPT,
        dataset: '086e37cd03fcc46d731bec0c9be3fc1b4064246392e4657fd450b561931f4bd7',
        start: '2026-12-04T19:51:32.685Z', rows: 739, actualUsd: 0.737, maxChargeUsd: 0.93,
    },
    '1332': {
        targetSha: 'cdee42eed61db994ba919e468b8f7edb30af253811d23ad658439015219cf153',
        followers: { declared: 175, count: 174, coverageStatus: 'FULL_AVAILABLE_SET', membership: '673bf839f02cc23076666f2b8f8df6ed2f6d42100b953ac19e02f6453c017fba' },
        following: { declared: 158, count: 158, coverageStatus: 'LIMIT_REACHED', membership: 'b38fc99e6cf46a5c2d092ff0886888bc8596dfd4bf428b887445989388cee14b' },
        run: BASIC_1332_COREGENT_ARCHIVE_RECEIPT,
        dataset: 'f53053179049380cffce11dd2dfa4e5c6ea109c36ca665241b5ee2f7188912c3',
        start: '2026-12-04T21:20:05.029Z', rows: 334, actualUsd: 0.332, maxChargeUsd: 0.52,
    },
} as const;

const sides = [
    { side: 'followers', type: 'FOLLOWER', parse: parseApifyCoregentFollowerDataset },
    { side: 'following', type: 'FOLLOWING', parse: parseApifyCoregentFollowingDataset },
] as const;

function sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
}

async function loadPaidBasicCoregentArchive(
    scopeName: Scope,
    target: string,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    }),
): Promise<{ side: 'followers' | 'following'; declaredCount: number; runSha: string; rows: InstagramFollower[] }[]> {
    const scope = scopes[scopeName];
    if (sha256(target) !== scope.targetSha) throw new Error('ADOPTION_DATASET_UNAVAILABLE');

    try {
        const items = await readRetainedApifyRelationshipDataset(
            createClient(),
            {
                actor: APIFY_COREGENT_FOLLOWING_ACTOR_ID, build: '1.0.13',
                run: scope.run, dataset: scope.dataset, start: scope.start,
                rows: scope.rows, actualUsd: scope.actualUsd,
            },
            1,
            value => {
                const input = record(value);
                return Array.isArray(input.profiles) && input.profiles.length === 1
                    && typeof input.profiles[0] === 'string' && input.profiles[0].toLowerCase() === target
                    && input.relationshipType === 'BOTH' && input.maxFollowersPerProfile === scope.followers.declared
                    && input.maxFollowingPerProfile === scope.following.declared && input.includePrivateAccounts === true
                    && !input.includeProfileMetrics && !input.verifiedOnly && input.maxConcurrency === 1
                    && input.maxRetries === 0 && record(input.proxyConfiguration).useApifyProxy === false;
            },
            { historySearchLimit: 2_000, requireDatasetRunBinding: true, expectedChargeCapUsd: scope.maxChargeUsd },
        );
        if (items.some(item => item.relationshipType !== 'FOLLOWER' && item.relationshipType !== 'FOLLOWING')
            || new Set(items.map(item => String(record(item.sourceProfile).id))).size !== 1) {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        return sides.map(({ side, type, parse }) => {
            const { declared: declaredCount, count, coverageStatus, membership } = scope[side];
            const sideItems = items.filter(item => item.relationshipType === type);
            const summary = sideItems.find(item => item.rowType === 'summary');
            if (summary?.coverageStatus !== coverageStatus) {
                throw new Error('ADOPTION_DATASET_UNAVAILABLE');
            }
            const rows = validateRelationshipCompleteness(
                parse(sideItems, target, side, declaredCount),
                declaredCount,
                RELATIONSHIP_COVERAGE_POLICY,
            );
            if (rows.length !== count || sha256(rows.map(row => row.username.trim().toLowerCase()).sort().join('\n')) !== membership) {
                throw new Error('ADOPTION_DATASET_UNAVAILABLE');
            }
            return { side, declaredCount, runSha: scope.run, rows };
        });
    } catch {
        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    }
}

export function loadPaidBasic0501CoregentArchive(
    target: string,
    env: Record<string, string | undefined>,
    createClient?: () => RetainedRelationshipReadClient,
) {
    return loadPaidBasicCoregentArchive('0501', target, env, createClient);
}

export function loadPaidBasic1332CoregentArchive(
    target: string,
    env: Record<string, string | undefined>,
    createClient?: () => RetainedRelationshipReadClient,
) {
    return loadPaidBasicCoregentArchive('1332', target, env, createClient);
}
