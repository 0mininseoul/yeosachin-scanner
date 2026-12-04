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
    {
        followersDeclaredCount: 83,
        followingDeclaredCount: 136,
        targetSha: '154bb5c8a4555f2c4c5fe50db252e818499910e98b449d766ef4938b9976a3f0',
        sources: [
            {
                side: 'followers', declaredCount: 83, rows: 82,
                start: '2026-12-03T12:01:42.828Z', actualUsd: 0.0533,
                runSha: 'a640fba53cdaf52fd20d63344499be59e98e655e7e82a96d0433993a5de04ab0',
                datasetSha: 'bf93abf2ba3cd9510980e74c75f407dea38b12f1c419c3ffbae913b2ccd69f9b',
                membershipSha: '4490b49944f56c553d46b6c79121e9a8d5d8d56a810b4332fa11ea526d546270',
            },
            {
                side: 'following', declaredCount: 136, rows: 132,
                start: '2026-12-03T12:01:42.879Z', actualUsd: 0.0858,
                runSha: 'eb8c96d8feee5599587ae507d2697d56a7f625acac50332c7714b14e49be9f4f',
                datasetSha: 'a7ac6dbbfb7664520202e37b7f837d1df128ecff0a4a3bbae6f04d295c08dd19',
                membershipSha: 'abd02b54c6b1bcc72fa7754073bb7fda52ffd3322b975c7a4494a74dda3fb9b0',
            },
        ],
    },
    {
        followersDeclaredCount: 263,
        followingDeclaredCount: 375,
        targetSha: '1e234ad8f14c4e5741f1c7f07176141d07e98f2c92292c8bb3fda779bd6bb263',
        sources: [
            {
                side: 'followers', declaredCount: 263, rows: 258,
                start: '2026-12-03T13:54:20.985Z', actualUsd: 0.1677,
                runSha: '0514fea20a2cacd84af8b416bed9e4a863ca4694426ebbc04af1680094ef3a21',
                datasetSha: '7dc7d79c2a5164490139c159ed826a8a42c4f0e5536b6d33c62a55d88de85a30',
                membershipSha: 'f3e89e63b7af82b5cbbb7441ac712c205dd1e48281eaf348afb5fcd739334a25',
            },
            {
                side: 'following', declaredCount: 375, rows: 368,
                start: '2026-12-03T13:54:21.089Z', actualUsd: 0.2392,
                runSha: '4e03947d29c499cbcd7521213d106d8193d5b19acbee5f3e0d5b0d4d284bd3ac',
                datasetSha: '869bcec3efc63228d96e099075d65bb40273142ab387ae299875c1961601d4b2',
                membershipSha: '58eba43e30275810120e8dbaaa9a054cff6083632d75e0e11c28cf726c792115',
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
