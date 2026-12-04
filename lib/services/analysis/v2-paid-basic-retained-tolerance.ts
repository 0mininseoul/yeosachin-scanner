import { createHash } from 'node:crypto';
import { ApifyClient } from 'apify-client';
import { RELATIONSHIP_COVERAGE_POLICY } from '@/lib/analysis/relationship-coverage-policy';
import { validateRelationshipCompleteness } from '@/lib/services/instagram/completeness';
import {
    APIFY_RELATIONSHIP_ACTOR_ID,
    parseApifyRelationshipDataset,
} from '@/lib/services/instagram/providers/apify';
import { selectApifyApiToken } from '@/lib/services/instagram/providers/apify-relationship';
import type { InstagramFollower } from '@/lib/types/instagram';
import {
    readRetainedApifyRelationshipDataset,
    type RetainedRelationshipReadClient,
} from './v2-paid-basic-retained-relationships';

type Side = 'followers' | 'following';

interface RetainedSource {
    side: Side;
    declaredCount: number;
    runSha: string;
    datasetSha: string;
    start: string;
    rows: number;
    actualUsd: number;
    membershipSha: string;
}

interface RetainedScope {
    followersDeclaredCount: number;
    followingDeclaredCount: number;
    targetSha: string;
    sources: readonly RetainedSource[];
}

const scopes: readonly RetainedScope[] = [
    {
        followersDeclaredCount: 137,
        followingDeclaredCount: 159,
        targetSha: '9b9a3e0dc84ee4e4ae01e84b2e112ebbe248e9cbcce0cfef93a255e736d32793',
        sources: [
            {
                side: 'following', declaredCount: 159, rows: 153,
                start: '2026-12-02T11:37:30.429Z', actualUsd: 0.09945,
                runSha: '90d7062a0fa3566706cc3f8142f6110fd423485cf23909fa16866563133db853',
                datasetSha: '6327f2d3d693d12d3dde20be03d8ee1ab08b95975dcc040ea048d9c492049468',
                membershipSha: 'c872cd2a263692b4707c359271086c5bb21ff96f8e923af3d7c68ff01c385acc',
            },
        ],
    },
    {
        followersDeclaredCount: 50,
        followingDeclaredCount: 50,
        targetSha: 'fc9c06005d2c5e4470000491e6c28bceca026e0a00965af244168cd8b7853af0',
        sources: [
            {
                side: 'followers', declaredCount: 50, rows: 48,
                start: '2026-12-02T14:17:27.553Z', actualUsd: 0.0312,
                runSha: '0caa13a21fe09de95823a9f6ac069b1ed4832aac8be514d0ab1368312b3f7a07',
                datasetSha: '36095d36a3bfd975ca3985f7b0a649fbb8236d516e9d1692e0f7c9f26eae17d9',
                membershipSha: '271ae8348ee7502ae99ce29ac32fd39d18d1e60c3057a100d7aa459fdd386a33',
            },
            {
                side: 'following', declaredCount: 50, rows: 47,
                start: '2026-12-02T14:17:27.549Z', actualUsd: 0.03055,
                runSha: '3cca1cc533058374fe36957bd4d7a35c9caebc1eda59cef2dbfdda0a648d6af0',
                datasetSha: '303af6f87838ff36c9ada29dc8e4bfa922a49c254e65b75c6b7a1a7f78eb5356',
                membershipSha: 'a7c59ac954ca945a599d405647e349624d8c57529364f9f06917327473d2baf4',
            },
        ],
    },
];

function sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function exactPrimaryInput(value: unknown, source: RetainedSource, target: string): boolean {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const input = value as Record<string, unknown>;
    return Array.isArray(input.Account) && input.Account.length === 1
        && typeof input.Account[0] === 'string' && input.Account[0].toLowerCase() === target
        && input.resultsLimit === source.declaredCount
        && input.dataToScrape === (source.side === 'followers' ? 'Followers' : 'Followings')
        && Object.keys(input).every(key => !/continuation|cursor|pagination/i.test(key));
}

export async function loadPaidBasicRetainedToleranceRelationships(
    target: string,
    followersDeclaredCount: number,
    followingDeclaredCount: number,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    }),
): Promise<{ side: Side; declaredCount: number; runSha: string; rows: InstagramFollower[] }[]> {
    const scope = scopes.find(entry => entry.followersDeclaredCount === followersDeclaredCount
        && entry.followingDeclaredCount === followingDeclaredCount && entry.targetSha === sha256(target));
    if (!scope) throw new Error('ADOPTION_DATASET_UNAVAILABLE');

    try {
        const client = createClient();
        return await Promise.all(scope.sources.map(async source => {
            const items = await readRetainedApifyRelationshipDataset(
                client,
                {
                    actor: APIFY_RELATIONSHIP_ACTOR_ID, build: '0.0.98',
                    run: source.runSha, dataset: source.datasetSha,
                    start: source.start, rows: source.rows, actualUsd: source.actualUsd,
                },
                1,
                input => exactPrimaryInput(input, source, target),
                { historySearchLimit: 2_000, requireDatasetRunBinding: true },
            );
            const rows = validateRelationshipCompleteness(
                parseApifyRelationshipDataset(items, target, source.side, source.declaredCount, true),
                source.declaredCount,
                RELATIONSHIP_COVERAGE_POLICY,
            );
            const membership = sha256(rows.map(row => row.username.trim().toLowerCase()).sort().join('\n'));
            if (rows.length !== source.rows || membership !== source.membershipSha) {
                throw new Error('ADOPTION_DATASET_UNAVAILABLE');
            }
            return { side: source.side, declaredCount: source.declaredCount, runSha: source.runSha, rows };
        }));
    } catch {
        // Provider failures can contain signed URLs or account data.
        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    }
}
