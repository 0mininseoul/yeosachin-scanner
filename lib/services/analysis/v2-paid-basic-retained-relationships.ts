import { createHash } from 'node:crypto';
import { ApifyClient } from 'apify-client';
import type { InstagramFollower } from '@/lib/types/instagram';
import { validateRelationshipCompleteness } from '@/lib/services/instagram/completeness';
import { mergeFollowerSnapshots } from '@/lib/services/instagram/follower-supplement';
import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID,
    APIFY_RELATIONSHIP_ACTOR_ID,
    parseApifyCoregentFollowingDataset,
    parseApifyFollowerSupplementDataset,
    parseApifyRelationshipDataset,
} from '@/lib/services/instagram/providers/apify';
import { selectApifyApiToken } from '@/lib/services/instagram/providers/apify-relationship';

const TARGET_HASH = '17a9cca5511b0a1debff8cd004b9eb81807cb7fd0d02bb36bcef4059a6319c96';
const PROVIDER_ID = /^[a-zA-Z0-9]{8,64}$/;
const MEMBERSHIP = {
    followers: '6f2ccb83ae24c4c5c738865a147257ad878715009cb0c6d89df0eea1c8e9f52f',
    following: 'a4344555e82c3eb35d359afc1477f2bc980d0fa2ef4794d1cf0748d01c8258e4',
} as const;
const CORE = {
    actor: APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    run: 'a1958724c74d19dc111a0434ac43210b835c9730b5331d7cf022997bdb016593',
    dataset: 'bc686cb8f6a89ff28a296f1f019df319a5b40aa0c268b224e7edad1060e52d75',
    build: '1.0.13',
    start: '2026-12-03T02:42:37+09:00',
    rows: 376,
    actualUsd: 0.375,
};
const PRIMARY = {
    actor: APIFY_RELATIONSHIP_ACTOR_ID,
    run: '2f7d594886d8a48bf2c887ffcf7ad1fffd2ed279b99b1736b069ebf01a5d0cbd',
    dataset: 'ff300947d800b8af299f66f72c5295acb597995e2dc5d7cbaf3f27691d56a14e',
    build: '0.0.98',
    start: '2026-12-03T02:47:27.164+09:00',
    rows: 374,
    actualUsd: 0.2431,
};
const SUPPLEMENT = {
    actor: APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID,
    run: 'db2d23489ddcfd15e685fb066030976ed96c7480d811b15f1209c731edc87e69',
    dataset: '754c9977a8fc3458e1b7dc427cfb11722a4a4b764c667ff2a2f46e9514847899',
    build: '1.0.24',
    start: '2026-12-03T02:47:27.155+09:00',
    rows: 312,
    actualUsd: 0.29595,
};

function sha256(value: string) {
    return createHash('sha256').update(value).digest('hex');
}

// Store only receipt fingerprints. The two follower receipts jointly attest one list.
export const PAID_BASIC_RETAINED_RELATIONSHIP_RECEIPTS = {
    followers: sha256([PRIMARY.run, SUPPLEMENT.run].join('\n')),
    following: CORE.run,
} as const;

export type RetainedRelationshipReadClient = Pick<ApifyClient, 'actor' | 'run' | 'dataset' | 'keyValueStore'>;
type Receipt = typeof CORE;

function object(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
}

function unavailable(): never {
    throw new Error('ADOPTION_DATASET_UNAVAILABLE');
}

function matchingInput(stored: unknown, evidence: Receipt, target: string) {
    const record = object(stored);
    const [targets, kind, limit] = evidence === CORE
        ? [record.profiles, record.relationshipType, record.maxFollowingPerProfile]
        : evidence === PRIMARY
            ? [record.Account, record.dataToScrape, record.resultsLimit]
            : [record.usernames, record.listType, record.maxPerProfile];
    if (!Array.isArray(targets) || targets.length !== 1
        || typeof targets[0] !== 'string' || targets[0].toLowerCase() !== target) return false;
    if (evidence === PRIMARY) return kind === 'Followers' && limit === 380;
    if (evidence === CORE) {
        return kind === 'FOLLOWING' && limit === 378
            && record.includeProfileMetrics === false && record.verifiedOnly === false
            && (record.includePrivateAccounts === undefined || record.includePrivateAccounts === true)
            && record.maxConcurrency === 1 && record.maxRetries === 0
            && object(record.proxyConfiguration).useApifyProxy === false;
    }
    return kind === 'followers' && limit === 380 && record.accountType === 'any'
        && ['includeProfiles', 'includeEngagement', 'includeContacts', 'includeAbout',
            'skipPrivate', 'onlyVerified'].every(key => record[key] === false);
}

function matchesSettledCharge(actual: number | undefined, expected: number): boolean {
    // Apify may add per-event USD values in binary floating point.
    return typeof actual === 'number' && Number.isFinite(actual) && actual >= 0
        && Math.round(actual * 100_000) === Math.round(expected * 100_000)
        && Math.abs(actual - expected) <= 1e-10;
}

export async function readRetainedApifyRelationshipDataset(
    client: RetainedRelationshipReadClient,
    evidence: Receipt,
    startPrecisionMs: number,
    matchesInput: (stored: unknown) => boolean,
    options: { historySearchLimit?: number; requireDatasetRunBinding?: boolean; expectedChargeCapUsd?: number } = {},
) {
    const start = Date.parse(evidence.start);
    const deadline = start + startPrecisionMs;
    const runs = client.actor(evidence.actor).runs();
    for (let offset = 0; offset < (options.historySearchLimit ?? 600); offset += 100) {
        const { items } = await runs.list({ desc: true, offset, limit: 100 });
        const listed = items.find(item => PROVIDER_ID.test(item.id) && sha256(item.id) === evidence.run);
        if (!listed) {
            if (items.length < 100 || items.some(item => (item.startedAt?.getTime() ?? Infinity) < start)) break;
            continue;
        }

        const run = await client.run(listed.id).get();
        if (!run || run.id !== listed.id || !run.actId || run.actId !== listed.actId
            || run.status !== 'SUCCEEDED' || run.buildNumber !== evidence.build
            || !(run.startedAt.getTime() >= start && run.startedAt.getTime() < deadline)
            || !(run.finishedAt.getTime() > run.startedAt.getTime()
                && Date.now() - run.finishedAt.getTime() >= 60_000)
            || !matchesSettledCharge(run.usageTotalUsd, evidence.actualUsd)
            || (options.expectedChargeCapUsd !== undefined
                && Number(run.options?.maxTotalChargeUsd ?? object(run).maxTotalChargeUsd) !== options.expectedChargeCapUsd)
            || !PROVIDER_ID.test(run.defaultDatasetId) || sha256(run.defaultDatasetId) !== evidence.dataset
            || !PROVIDER_ID.test(run.defaultKeyValueStoreId)) return unavailable();
        const input = await client.keyValueStore(run.defaultKeyValueStoreId).getRecord('INPUT');
        if (!matchesInput(input?.value)) return unavailable();

        const dataset = client.dataset(run.defaultDatasetId);
        const metadata = await dataset.get();
        if (!metadata || metadata.id !== run.defaultDatasetId || metadata.itemCount !== evidence.rows
            || ((options.requireDatasetRunBinding || metadata.actRunId != null)
                && metadata.actRunId !== run.id)) return unavailable();
        const page = await dataset.listItems({ offset: 0, limit: evidence.rows + 1 });
        if (page.offset !== 0 || page.total !== evidence.rows || page.count !== evidence.rows
            || page.items.length !== evidence.rows) return unavailable();
        return page.items;
    }
    return unavailable();
}

async function historicalOutput(client: RetainedRelationshipReadClient, evidence: Receipt, target: string) {
    return readRetainedApifyRelationshipDataset(
        client, evidence, evidence === CORE ? 1_000 : 1,
        input => matchingInput(input, evidence, target),
    );
}

export async function loadPaidBasicRetainedRelationships(
    target: string,
    env: Record<string, string | undefined>,
    createClient: () => RetainedRelationshipReadClient = () => new ApifyClient({
        token: selectApifyApiToken(env, 'secondary'), maxRetries: 0, timeoutSecs: 12,
    })
): Promise<{ followers: InstagramFollower[]; following: InstagramFollower[] }> {
    if (sha256(target) !== TARGET_HASH) return unavailable();

    try {
        const client = createClient();
        const [primary, supplement, core] = await Promise.all([
            historicalOutput(client, PRIMARY, target),
            historicalOutput(client, SUPPLEMENT, target),
            historicalOutput(client, CORE, target),
        ]);
        const primaryRows = parseApifyRelationshipDataset(primary, target, 'followers', 380, true);
        const supplementRows = parseApifyFollowerSupplementDataset(supplement, target, 'followers', 380);
        const coreSummary = core.find(row => row.rowType === 'summary');
        const coreCounts = new Set(core.map(row => object(row.sourceProfile).followingCount)
            .filter((count): count is number => typeof count === 'number' && Number.isInteger(count)));
        if (coreCounts.size !== 1 || !coreCounts.has(378)
            || object(coreSummary?.coverage).filteredOut !== 0
            || new Set(primaryRows.map(row => row.providerUserId)).size !== 374
            || new Set(supplementRows.map(row => row.providerUserId)).size !== 311) return unavailable();

        const followers = mergeFollowerSnapshots(primaryRows, supplementRows, 380);
        const following = validateRelationshipCompleteness(
            parseApifyCoregentFollowingDataset(core, target, 'following', 378), 378
        );
        const membership = (rows: readonly InstagramFollower[]) =>
            sha256(rows.map(row => row.username.toLowerCase()).sort().join('\n'));
        if (followers.length !== 377 || following.length !== 375
            || membership(followers) !== MEMBERSHIP.followers
            || membership(following) !== MEMBERSHIP.following) return unavailable();
        return { followers, following };
    } catch {
        // Provider errors can contain signed URLs or personal data.
        return unavailable();
    }
}
