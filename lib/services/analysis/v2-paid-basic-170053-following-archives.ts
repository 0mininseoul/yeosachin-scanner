import { createHash } from 'node:crypto';
import { ApifyClient } from 'apify-client';
import { assertConsistentFollowerIdentities } from '@/lib/services/instagram/follower-supplement';
import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID,
    APIFY_RELATIONSHIP_ACTOR_ID,
    parseApifyCoregentFollowingDataset,
    parseApifyPublicSignalFollowingArchive,
    parseApifyRelationshipDataset,
} from '@/lib/services/instagram/providers/apify';
import { selectApifyApiToken } from '@/lib/services/instagram/providers/apify-relationship';
import { CODERX_RELATIONSHIP_ACTOR_ID, parseCoderXRelationshipDataset } from '@/lib/services/instagram/providers/coderx';
import type { InstagramFollower } from '@/lib/types/instagram';
import { readRetainedApifyRelationshipDataset, type RetainedRelationshipReadClient } from './v2-paid-basic-retained-relationships';

const TARGET_SHA = '34999453f676164aadde0210aa2a23139e97dccbee2aa3bd192d0e686e043335';
const DECLARED = 358;
const SOURCES = [
    {
        actor: APIFY_RELATIONSHIP_ACTOR_ID, build: '0.0.98', start: '2026-12-02T08:12:18.549Z',
        run: '9071a5e5b0cbe3705412ee28021ef2510326d1d98d45ebf06e23d8dc11aacce9',
        dataset: '5c2d2d51779e3c2945fef9999278c25a158178d41a1121486deb617bb5e5a8c3',
        rows: 59, actualUsd: 0.0413, cap: 0.3043, unique: 59,
        members: 'e3fd6c5fc230cdf607871e41810d839b7bb4ce13912bb7056afeadec4de798e8',
    },
    {
        actor: APIFY_COREGENT_FOLLOWING_ACTOR_ID, build: '1.0.13', start: '2026-12-03T12:12:23.840Z',
        run: '1e52222720d11b00d52b180018a14f44c3d62a8fd995a53546d018818c8e573e',
        dataset: '41057c26e72c50748ec79306899ee771501f63ad892705b27c7d59604272256a',
        rows: 248, actualUsd: 0.247, cap: 0.5475, unique: 247,
        members: 'b4e92fbc3ae2c7954f385b205a09cc615251c06b755c00b8fde2565508f49f21',
    },
    {
        actor: CODERX_RELATIONSHIP_ACTOR_ID, build: '0.0.64', start: '2026-12-04T04:32:29.745Z',
        run: '3d5f123213d055f032c348d09dff60b1388c9450a48dbc3b17762036c1fa97c0',
        dataset: '0ff55a31cbf4eca88c1e20f6b77e0b12847db25c8672c2735e93b3685240ccdc',
        rows: 356, actualUsd: 0.4292, cap: 0.4674, unique: 249,
        members: '759a32ccfdc5d29c5ea4a3de2489a0ea0d41436f8e21d0a63f1b23cb14aafe1b',
    },
    {
        actor: APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID, build: '0.2.14', start: '2026-12-04T17:55:50.783Z',
        run: '7cfbdd01ac4777915324ed1865a77e6e9e835db21181730500fe3b5decd73cd9',
        dataset: '418a2b1e356f75c4db9c9f3fafb41f805e26d26e13cddd6b19ca625568e8dfed',
        rows: 248, actualUsd: 0.11924, cap: 0.185, unique: 248,
        members: '2019c738145287a8b026d9306f6f021c7430307f42e73192dadbebf1bc754109',
    },
] as const;

function sha(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

export const BASIC_170053_FOLLOWING_ARCHIVES_RECEIPT = sha(SOURCES.map(source => source.run).join('\n'));

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
}

function isSubject(value: unknown, target: string): boolean {
    return Array.isArray(value) && value.length === 1
        && typeof value[0] === 'string' && value[0].toLowerCase() === target;
}

export async function loadPaidBasic170053FollowingArchives(
    target: string,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    }),
): Promise<InstagramFollower[]> {
    if (sha(target) !== TARGET_SHA) throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    try {
        const client = createClient();
        const matchesInput = [
            (input: Record<string, unknown>) => isSubject(input.Account, target)
                && input.dataToScrape === 'Followings' && input.resultsLimit === DECLARED,
            (input: Record<string, unknown>) => isSubject(input.profiles, target)
                && input.relationshipType === 'FOLLOWING' && input.maxFollowingPerProfile === DECLARED
                && input.includePrivateAccounts === true && input.verifiedOnly === false,
            (input: Record<string, unknown>) => typeof input.username === 'string'
                && input.username.toLowerCase() === target && input.scrape_type === 'following'
                && input.max_items === DECLARED,
            (input: Record<string, unknown>) => isSubject(input.Account, target) && input.resultsLimit === DECLARED,
        ];
        const datasets = await Promise.all(SOURCES.map((source, index) =>
            readRetainedApifyRelationshipDataset(client, source, 1, value => matchesInput[index]!(record(value)),
                { historySearchLimit: 2_000, requireDatasetRunBinding: true, expectedChargeCapUsd: source.cap })));
        const [primary, coregent, coderx, publicSignal] = datasets;
        const lists = [
            parseApifyRelationshipDataset(primary!, target, 'following', DECLARED, true),
            parseApifyCoregentFollowingDataset(coregent!, target, 'following', DECLARED),
            parseCoderXRelationshipDataset(coderx!, target, 'following', DECLARED, true),
            parseApifyPublicSignalFollowingArchive(publicSignal!, target, DECLARED),
        ];
        assertConsistentFollowerIdentities(lists.flat());
        for (const [index, rows] of lists.entries()) {
            const names = [...new Set(rows.map(row => row.username.toLowerCase()))].sort();
            if (names.length !== SOURCES[index]!.unique || sha(names.join('\n')) !== SOURCES[index]!.members) {
                throw new Error('ADOPTION_DATASET_UNAVAILABLE');
            }
        }

        // Prefer the most recent source for presentation fields. Drop any account
        // whose archived privacy or verification flags cannot be reconciled.
        const byId = new Map<string, InstagramFollower>();
        const conflicts = new Set<string>();
        for (const rows of [...lists].reverse()) {
            for (const row of rows) {
                const id = row.providerUserId!;
                const existing = byId.get(id);
                if (!existing) byId.set(id, row);
                else if (existing.isPrivate !== row.isPrivate || existing.isVerified !== row.isVerified) conflicts.add(id);
            }
        }
        const following = [...byId].filter(([id]) => !conflicts.has(id)).map(([, row]) => row);
        const membership = sha(following.map(row => [
            row.username.toLowerCase(), row.providerUserId, Number(row.isPrivate), Number(row.isVerified),
        ].join('\t')).sort().join('\n'));
        if (byId.size !== 349 || conflicts.size !== 1 || following.length !== 348
            || membership !== '1909e27cf13d2664f482895e3c3cfbe642a50946ec645f084dec3563ed4e54c6') {
            throw new Error('ADOPTION_DATASET_UNAVAILABLE');
        }
        return following;
    } catch {
        throw new Error('ADOPTION_DATASET_UNAVAILABLE');
    }
}
