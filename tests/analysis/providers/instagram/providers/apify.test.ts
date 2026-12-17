import { createHash } from 'node:crypto';
import { relationshipMaximumCharge } from '@/lib/services/analysis/v2-apify-operation-costs';
import { AnalysisProviderAdmissionCapacityPendingError } from '@/lib/services/analysis/provider-admission-store';
import { describe, it, expect, vi } from 'vitest';
import { ApifyApiError } from 'apify-client';
import devRegistry from '@/config/dev-ui-deployment.json';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: devBudget.rpc } }));

const devBudget = vi.hoisted(() => ({
    require: vi.fn(),
    assertCollectionAllowed: vi.fn(),
    reserve: vi.fn(),
    check: vi.fn(),
    rpc: vi.fn(),
}));

vi.mock('@/lib/services/dev-ui/live-budget', () => ({
    requireDevLiveProviderApproval: devBudget.require,
    assertDevLiveApifyCollectionAllowed: devBudget.assertCollectionAllowed,
    reserveDevLiveApifyStart: devBudget.reserve,
    assertDevLiveBudgetAvailable: devBudget.check,
}));

import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID,
    APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD,
    APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
    APIFY_OFFICIAL_RELATIONSHIP_MAX_CHARGE_USD,
    APIFY_PROFILE_ACTOR_ID,
    APIFY_PROFILE_NO_ITEMS_ERROR,
    APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD,
    APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID,
    APIFY_RELATIONSHIP_ACTOR_ID,
    apifyProvider,
    coregentFollowingMaximumCharge,
    getApifyProfile,
    makeApifyProvider,
    parseApifyCoregentFollowerDataset,
    parseApifyCoregentFollowingDataset,
    parseApifyFollowerSupplementDataset,
    parseApifyRelationshipDataset,
    parseBoundApifyTargetPost,
} from '../../../../../lib/services/instagram/providers/apify';

it('validates the official direct reel row with its documented post alias and cover', () => {
    const shortcode = 'reelExample';
    const cover = 'https://scontent.cdninstagram.com/cover.jpg';
    const row = {
        ownerUsername: 'target', shortCode: shortcode, type: 'Video', productType: 'clips',
        id: '111', url: `https://www.instagram.com/p/${shortcode}/`,
        inputUrl: `https://www.instagram.com/reel/${shortcode}/`,
        displayUrl: cover, images: [cover], videoUrl: 'https://scontent.cdninstagram.com/video.mp4',
        timestamp: '2026-12-05T10:00:00.000Z',
    };
    expect(parseBoundApifyTargetPost(row, 'target', shortcode, 'reel')).toMatchObject({ id: '111', type: 'reel', shortCode: shortcode });
    expect(() => parseBoundApifyTargetPost({ ...row, ownerUsername: 'different' }, 'target', shortcode, 'reel'))
        .toThrow('ANALYSIS_V2_STANDARD_TARGET_POST_ATTRIBUTION_DRIFT');
    expect(() => parseBoundApifyTargetPost({ ...row, url: 'https://www.instagram.com/p/different/' }, 'target', shortcode, 'reel'))
        .toThrow('ANALYSIS_V2_STANDARD_TARGET_POST_ATTRIBUTION_DRIFT');
});

it('reads the same finished direct Reel run on reconciliation replay without starting an actor', async () => {
    const runId = 'ReelRun123456';
    const datasetId = 'ReelDataset123456';
    const shortcode = 'reelExample';
    const cover = 'https://scontent.cdninstagram.com/cover.jpg';
    const row = {
        ownerUsername: 'target', shortCode: shortcode, type: 'Video', productType: 'clips',
        id: '111', url: `https://www.instagram.com/p/${shortcode}/`,
        inputUrl: `https://www.instagram.com/reel/${shortcode}/`,
        displayUrl: cover, images: [cover], videoUrl: 'https://scontent.cdninstagram.com/video.mp4',
        timestamp: '2026-12-05T10:00:00.000Z',
    };
    const update = vi.fn(async () => ({ generalAccess: 'RESTRICTED' }));
    const waitForFinish = vi.fn(async () => ({
        id: runId, status: 'SUCCEEDED', defaultDatasetId: datasetId,
        buildNumber: PAID_TARGET_POST_BUILD, generalAccess: 'RESTRICTED',
    }));
    const run = vi.fn(() => ({
        update, waitForFinish, dataset: () => ({ update }),
        keyValueStore: () => ({ update }), requestQueue: () => ({ update }),
    }));
    const actor = vi.fn();
    const listItems = vi.fn(async () => ({ total: 1, items: [row] }));
    const dataset = vi.fn(() => ({ listItems }));
    const onCostRunFinished = vi.fn();
    const input = {
        target: 'target',
        reference: {
            kind: 'reel' as const, shortcode, shortcodeSha: createHash('sha256').update(shortcode).digest('hex'),
        },
        checkpoint: {
            logicalProvider: 'apify' as const, actorId: PAID_TARGET_POST_ACTOR,
            credentialSlot: 'secondary' as const, maxChargeUsd: PAID_TARGET_POST_CAP,
            resumeRunId: runId, onCostRunFinished,
        },
        env: {},
        client: { actor, run, dataset } as unknown as ApifyClientLike,
    };

    await expect(runPaidTargetSinglePost(input)).resolves.toMatchObject({ id: '111', shortCode: shortcode });
    expect(actor).not.toHaveBeenCalled();
    expect(run.mock.calls).toEqual([[runId], [runId]]);
    expect(waitForFinish).toHaveBeenCalledOnce();
    expect(dataset).toHaveBeenCalledExactlyOnceWith(datasetId);
    expect(listItems).toHaveBeenCalledExactlyOnceWith({ limit: 2 });
    expect(onCostRunFinished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        runId, status: 'succeeded', usageTotalUsd: null,
    }));
});

it('reads only the restricted, pinned Details dataset when reusing the retained target post', async () => {
    const runId = 'RetainedDetails123';
    const datasetId = 'RetainedDataset123';
    const shortcode = 'retainedCode';
    const detailsRun = {
        id: runId, status: 'SUCCEEDED', defaultDatasetId: datasetId,
        buildNumber: PAID_TARGET_POST_BUILD, generalAccess: 'RESTRICTED',
    };
    const get = vi.fn(async () => detailsRun);
    const run = vi.fn(() => ({ get }));
    const actor = vi.fn();
    const listItems = vi.fn(async () => ({ total: 1, items: [{
        ...profileItem('target'), postsCount: 2,
        latestPosts: [{
            type: 'Image', id: '111', shortCode: shortcode,
            url: `https://www.instagram.com/p/${shortcode}/`,
            displayUrl: 'https://scontent.cdninstagram.com/post.jpg',
            timestamp: '2026-12-05T10:00:00.000Z',
        }],
    }] }));
    const dataset = vi.fn(() => ({ listItems }));
    const input = {
        target: 'target', retainedRunId: runId, env: {},
        client: { actor, run, dataset } as unknown as ApifyClientLike,
    };

    await expect(readPaidTargetSinglePostProfile(input)).resolves.toMatchObject({
        postsCount: 2, latestPosts: [{ id: '111', shortCode: shortcode }],
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(runId);
    expect(dataset).toHaveBeenCalledExactlyOnceWith(datasetId);
    expect(actor).not.toHaveBeenCalled();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
        get.mockResolvedValueOnce({ ...detailsRun, generalAccess: 'PUBLIC' });
        await expect(readPaidTargetSinglePostProfile(input)).rejects.toThrow('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');
        expect(dataset).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
            event: 'analysis_v2_retained_target_profile_read', outcome: 'blocked', reason: 'run_access',
        }));
    } finally {
        warn.mockRestore();
    }
});

it('includes the Coregent actor-start charge for the smallest and largest supported runs', () => {
    expect(coregentFollowingMaximumCharge(1)).toBe(0.10125);
    expect(coregentFollowingMaximumCharge(1_200)).toBe(1.60);
    expect(coregentFollowingMaximumCharge(1_500)).toBeCloseTo(1.975, 10);
    expect(APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD).toBe(2.0);
    expect(coregentFollowingMaximumCharge(1_500)).toBeLessThanOrEqual(APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD);
});

it('reserves the official relationship Actor at 0.002 per row up to a 3.0 ceiling', () => {
    expect(APIFY_OFFICIAL_RELATIONSHIP_MAX_CHARGE_USD).toBe(3.0);
    expect(1_500 * 0.002).toBeLessThanOrEqual(APIFY_OFFICIAL_RELATIONSHIP_MAX_CHARGE_USD);
});

it('prices a relationship run at declared x 0.00085 with a 1.3 default ceiling', () => {
    expect(relationshipMaximumCharge(1_200, {})).toBeCloseTo(1.02, 10);
    expect(relationshipMaximumCharge(1_500, {})).toBeCloseTo(1.275, 10);
    expect(() => relationshipMaximumCharge(1_530, {})).toThrow('ANALYSIS_V2_COLLECTION_BUDGET_ERROR');
});

it('attributes Coregent rows to one following list and one stable account ID per username', () => {
    const scope = { sourceProfile: { username: 'target', id: '1' }, relationshipType: 'FOLLOWING' };
    const row = {
        ...scope, rowType: 'relationship',
        user: { id: '12', username: 'candidate', isPrivate: true, isVerified: false },
    };
    const summary = {
        ...scope, rowType: 'summary', coverage: { rowsReturned: 1, filteredOut: 0 },
    };
    expect(parseApifyCoregentFollowingDataset([row, summary], 'target', 'following', 1)).toEqual([
        expect.objectContaining({ username: 'candidate', providerUserId: '12', isPrivate: true }),
    ]);
    expect(() => parseApifyCoregentFollowingDataset([row, summary], 'target', 'followers', 1))
        .toThrow('invalid Coregent following summary');
    expect(() => parseApifyCoregentFollowingDataset([
        { ...row, sourceProfile: { username: 'target', id: '2' } }, summary,
    ], 'target', 'following', 1)).toThrow('invalid Coregent following row');
    expect(() => parseApifyCoregentFollowingDataset([
        row, { ...row, user: { ...row.user, id: '13' } },
        { ...summary, coverage: { rowsReturned: 2, filteredOut: 0 } },
    ], 'target', 'following', 2)).toThrow('identities conflict');
});

it('validates the Coregent follower side without accepting a mixed list or an unrelated source', () => {
    const sourceProfile = { username: 'target', id: '1' };
    const row = { rowType: 'relationship', relationshipType: 'FOLLOWER', sourceProfile,
        user: { id: '12', username: 'follower', isPrivate: false, isVerified: false } };
    const summary = { rowType: 'summary', relationshipType: 'FOLLOWER', sourceProfile,
        coverage: { rowsReturned: 1, filteredOut: 0 } };
    expect(parseApifyCoregentFollowerDataset([row, summary], 'target', 'followers', 363))
        .toEqual([expect.objectContaining({ username: 'follower', providerUserId: '12' })]);
    expect(() => parseApifyCoregentFollowerDataset([row], 'target', 'followers', 363))
        .toThrow('invalid Coregent followers summary');
    expect(() => parseApifyCoregentFollowerDataset([
        { ...row, relationshipType: 'FOLLOWING' }, summary,
    ], 'target', 'followers', 363)).toThrow('invalid Coregent followers row');
    expect(() => parseApifyCoregentFollowerDataset([
        { ...row, sourceProfile: { ...sourceProfile, id: '2' } }, summary,
    ], 'target', 'followers', 363)).toThrow('invalid Coregent followers row');
});

it('binds partial supplemental rows to their target count and verified summary', () => {
    const account = {
        sourceUsername: 'target', listType: 'followers', id: '12',
        username: 'candidate', isPrivate: false, isVerified: false, fullName: null,
    };
    const summary = {
        rowType: 'summary', sourceUsername: 'target', listType: 'followers',
        counter: 100, asked: 100, delivered: 1, filteredOut: 0, isPrivate: false,
    };
    expect(parseApifyFollowerSupplementDataset([account, summary], 'target', 'followers', 100))
        .toEqual([expect.objectContaining({ username: 'candidate', providerUserId: '12' })]);
    expect(() => parseApifyFollowerSupplementDataset(
        [account, { ...summary, counter: 99 }], 'target', 'followers', 100
    )).toThrow('SCRAPING_INCOMPLETE_ERROR');
    expect(() => parseApifyFollowerSupplementDataset([account], 'target', 'followers', 100))
        .toThrow('SCRAPING_INCOMPLETE_ERROR');
    expect(parseApifyFollowerSupplementDataset(
        [{ ...account, listType: 'following' }, { ...summary, listType: 'following' }], 'target', 'following', 100,
    )).toHaveLength(1);
    expect(() => parseApifyFollowerSupplementDataset(
        [account, { ...summary, listType: 'following' }], 'target', 'following', 100,
    )).toThrow('SCRAPING_SCHEMA_ERROR');
});
import {
    PAID_TARGET_POST_ACTOR, PAID_TARGET_POST_BUILD, PAID_TARGET_POST_CAP,
    readPaidTargetSinglePostProfile, runPaidTargetSinglePost,
} from '@/lib/services/instagram/providers/apify-paid-target-post';
import type { ApifyClientLike } from '../../../../../lib/services/instagram/providers/apify-relationship';
import {
    selectAnalysisV2ApifyCredentialSlot,
    selectApifyApiToken,
    selectApifyCredentialSlot,
    selectPreflightApifyCredentialSlot,
    PREFLIGHT_APIFY_API_TOKEN_SLOTS as PREFLIGHT_APIFY_API_TOKEN_SLOTS_LIST,
    runWithApifyActorSlot,
    startOrResumeApifyActor,
} from '../../../../../lib/services/instagram/providers/apify-relationship';
import { selectAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import {
    createAnalysisV2ProviderRunStore,
    type AnalysisV2ProviderRunSupabaseClient,
} from '@/lib/services/analysis/v2-provider-run-store';
import { RevenueCostOperationStore } from '@/lib/services/analysis/revenue-cost-operation-store';
import type { InstagramProfile } from '@/lib/types/instagram';
import {
    APIFY_CREDENTIAL_SLOTS,
} from '../../../../../lib/services/instagram/providers/types';

function rejectedStartError(
    statusCode = 402,
    type = 'usage-limit-exceeded'
): ApifyApiError {
    return new ApifyApiError({
        status: statusCode,
        data: { error: { message: 'suppressed in production', type } },
        config: { method: 'post', url: '/v2/acts/example/runs' },
    } as never, 1);
}

function relationshipItem(username: string, overrides: Record<string, unknown> = {}) {
    return {
        username_scrape: 'target',
        type: 'Followers',
        id: '123',
        username,
        full_name: `${username} name`,
        is_private: false,
        is_verified: false,
        profile_pic_url: 'https://example.com/p.jpg',
        ...overrides,
    };
}

function profileItem(username: string) {
    return {
        username,
        fullName: `${username} name`,
        biography: '',
        followersCount: 1,
        followsCount: 1,
        postsCount: 0,
        private: false,
        verified: false,
        latestPosts: [],
    };
}

function mockClient(
    items: Array<Record<string, unknown>>,
    status = 'SUCCEEDED',
    usageTotalUsd?: number,
    statusMessage?: string
) {
    const call = vi.fn().mockResolvedValue({ id: 'RunAbcd1234567890' });
    const waitForFinish = vi.fn().mockResolvedValue({
        status,
        defaultDatasetId: 'dataset',
        ...(usageTotalUsd === undefined ? {} : { usageTotalUsd }),
        ...(statusMessage === undefined ? {} : { statusMessage }),
    });
    const abort = vi.fn().mockResolvedValue(undefined);
    const listItems = vi.fn(async ({ offset = 0, limit = items.length }: { offset?: number; limit?: number } = {}) => ({
        items: items.slice(offset, offset + limit),
        total: items.length,
        offset,
        count: Math.min(limit, Math.max(0, items.length - offset)),
        limit,
    }));
    const client = {
        actor: vi.fn(() => ({ start: call })),
        run: vi.fn(() => ({ waitForFinish, abort })),
        dataset: vi.fn(() => ({ listItems })),
    } as unknown as ApifyClientLike;
    return { client, call, waitForFinish, abort, listItems };
}

it('starts the paid Public Signal following run with one bounded fresh list and rejects continuation on resume', async () => {
    const rows = Array.from({ length: 355 }, (_, i) => {
        const row: Record<string, unknown> = relationshipItem(`candidate_${i}`);
        delete row.type;
        return { ...row, id: String(i + 1), profile_pic_url: i === 0 ? null : row.profile_pic_url };
    });
    const { client, call, waitForFinish, abort, listItems } = mockClient(rows);
    const runId = 'RunAbcd1234567890';
    const input = { Account: ['target'], resultsLimit: 358 };
    const getRecord = vi.fn().mockResolvedValue({ value: input });
    waitForFinish.mockResolvedValue({ id: runId, status: 'SUCCEEDED', defaultDatasetId: 'Dataset123456789' });
    vi.mocked(client.run).mockReturnValue({
        waitForFinish, abort, keyValueStore: () => ({ getRecord }),
    } as unknown as ReturnType<typeof client.run>);
    const provider = makeApifyProvider({ client, env: {} });
    const context = {
        actorId: APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID,
        logicalProvider: 'apify' as const,
        credentialSlot: 'secondary' as const,
        maxChargeUsd: 0.185,
        recordUsage: vi.fn(),
    };

    await expect(provider.getFollowing!('target', 358, {
        ...context, onBeforeRunStart: vi.fn(), onRunStarted: vi.fn(),
    })).resolves.toHaveLength(355);
    expect(call).toHaveBeenCalledExactlyOnceWith(input, expect.objectContaining({
        build: '0.2.14', timeout: 240, maxItems: 358, maxTotalChargeUsd: 0.185, restartOnError: false,
    }));

    getRecord.mockResolvedValue({ value: { ...input, continuationToken: 'synthetic-continuation' } });
    await expect(provider.getFollowing!('target', 358, { ...context, resumeRunId: runId }))
        .rejects.toThrow('Apify run INPUT does not match the authorized request');
    expect(call).toHaveBeenCalledOnce();
    expect(listItems).toHaveBeenCalledOnce();
});

it('preserves a Public Signal start as uncertain when Apify returns a server error', async () => {
    const { client, call, waitForFinish } = mockClient([]);
    call.mockRejectedValueOnce(rejectedStartError(503, 'server-error'));
    const provider = makeApifyProvider({ client, env: {} });
    const onRunStartAmbiguous = vi.fn();
    const onRunStartRejected = vi.fn();

    await expect(provider.getFollowing!('target', 358, {
        actorId: APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID,
        logicalProvider: 'apify',
        credentialSlot: 'secondary',
        maxChargeUsd: 0.185,
        recordUsage: vi.fn(),
        onBeforeRunStart: vi.fn(),
        onRunStarted: vi.fn(),
        onRunStartAmbiguous,
        onRunStartRejected,
    })).rejects.toThrow('SCRAPING_AMBIGUOUS_START_ERROR');

    expect(call).toHaveBeenCalledOnce();
    expect(onRunStartAmbiguous).toHaveBeenCalledOnce();
    expect(onRunStartRejected).not.toHaveBeenCalled();
    expect(waitForFinish).not.toHaveBeenCalled();
});

describe('Dev live Apify budget', () => {
    it('blocks a Standard Actor start before budget reservation without live collection configuration', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.stubEnv('DEV_LIVE_STANDARD_COLLECTION_MODE', undefined);
        try {
            const budget = await vi.importActual<typeof import('@/lib/services/dev-ui/live-budget')>(
                '@/lib/services/dev-ui/live-budget',
            );
            devBudget.require.mockReturnValue({ planId: 'standard' });
            devBudget.assertCollectionAllowed.mockImplementation(budget.assertDevLiveApifyCollectionAllowed);
            devBudget.reserve.mockClear();
            const { client, call, waitForFinish } = mockClient([]);
            const onBeforeRunStart = vi.fn();
            const start = (resumeRunId?: string) => startOrResumeApifyActor(
                client, APIFY_RELATIONSHIP_ACTOR_ID, { Account: ['target'] }, {
                    logicalProvider: 'apify', credentialSlot: 'secondary', timeoutSecs: 300,
                    maxItems: 1, maxTotalChargeUsd: 0.003,
                },
                { onBeforeRunStart, resumeRunId, credentialSlot: 'secondary', maxChargeUsd: 0.003, recordUsage: vi.fn() },
            );
            await expect(start()).rejects.toThrow('DEV_LIVE_STANDARD_ARCHIVE_REQUIRED');
            await expect(start('RunAbcd1234567890')).rejects.toThrow('DEV_LIVE_STANDARD_ARCHIVE_REQUIRED');
            expect(onBeforeRunStart).not.toHaveBeenCalled();
            expect(devBudget.reserve).not.toHaveBeenCalled();
            expect(call).not.toHaveBeenCalled();
            expect(waitForFinish).not.toHaveBeenCalled();
        } finally {
            devBudget.assertCollectionAllowed.mockReset();
            vi.unstubAllEnvs();
        }
    });

    it('reserves the execution ceiling and never sends a refused Actor start', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        try {
            const { client, call } = mockClient([]);
            const grant = { id: 'synthetic-grant' };
            devBudget.require.mockReturnValue(grant);
            devBudget.reserve.mockRejectedValueOnce(new Error('DEV_LIVE_BUDGET_EXCEEDED'));
            const onRunStartRejected = vi.fn();
            await expect(startOrResumeApifyActor(
                client, APIFY_RELATIONSHIP_ACTOR_ID, { Account: ['target'] }, {
                    logicalProvider: 'apify', credentialSlot: 'secondary', timeoutSecs: 300,
                    maxItems: 1, maxTotalChargeUsd: 0.0026, executionMaxTotalChargeUsd: 0.003,
                }, { onRunStartRejected, recordUsage: vi.fn() },
            )).rejects.toThrow('DEV_LIVE_BUDGET_EXCEEDED');

            expect(devBudget.reserve).toHaveBeenCalledWith(grant, APIFY_RELATIONSHIP_ACTOR_ID, 0.003);
            expect(onRunStartRejected).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 412 }));
            expect(call).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('starts the Actor once after a rolled-back budget reservation is retried', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', `https://${devRegistry.deployments[0].supabaseProjectRef}.supabase.co`);
        try {
            const budget = await vi.importActual<typeof import('@/lib/services/dev-ui/live-budget')>(
                '@/lib/services/dev-ui/live-budget',
            );
            devBudget.require.mockReturnValue({
                id: 'synthetic-grant', approvedAt: '2026-01-01T00:00:00Z', expiresAt: null,
                apifyMaxCents: 600, aiMaxCents: 1800,
            });
            devBudget.reserve.mockImplementationOnce(budget.reserveDevLiveApifyStart);
            devBudget.rpc.mockReset()
                .mockResolvedValueOnce({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
                .mockResolvedValueOnce({ data: true, error: null });
            const { client, call } = mockClient([]);
            await startOrResumeApifyActor(
                client, APIFY_RELATIONSHIP_ACTOR_ID, { Account: ['target'] }, {
                    logicalProvider: 'apify', credentialSlot: 'primary', timeoutSecs: 300,
                    maxItems: 1, maxTotalChargeUsd: 0.003,
                }, { recordUsage: vi.fn() },
            );
            expect(devBudget.rpc).toHaveBeenCalledTimes(2);
            expect(devBudget.rpc.mock.calls[0]).toEqual(['dev_live_budget_reserve_v1', expect.objectContaining({
                p_provider: 'apify', p_reservation_id: expect.any(String), p_amount_micros: 3000,
            })]);
            expect(devBudget.rpc.mock.calls[1]).toEqual(devBudget.rpc.mock.calls[0]);
            expect(call).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('starts and reserves a B-lite Actor once across two pending preflight deliveries and terminal adoption', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'preflight');
        try {
            const { client, call, waitForFinish } = mockClient([]);
            const finishedAt = new Date(Date.now() - 60_000);
            waitForFinish
                .mockResolvedValueOnce({ status: 'RUNNING' })
                .mockResolvedValueOnce({ status: 'RUNNING' })
                .mockResolvedValueOnce({ id: 'RunAbcd1234567890', status: 'SUCCEEDED', finishedAt, usageTotalUsd: 0.0026 });
            const approval = { id: 'synthetic-preflight-approval', planId: 'standard' };
            devBudget.require.mockReturnValue(approval);
            devBudget.reserve.mockClear();
            const onRunStarted = vi.fn<(runId: string) => Promise<void>>().mockResolvedValue(undefined);
            const onCostRunFinished = vi.fn();
            const deliver = (resumeRunId?: string) => startOrResumeApifyActor(
                client, APIFY_PROFILE_ACTOR_ID, { usernames: ['synthetic'] }, {
                    logicalProvider: 'apify', credentialSlot: 'tenth', timeoutSecs: 120, maxItems: 1, maxTotalChargeUsd: 0.003,
                }, { resumeRunId, credentialSlot: 'tenth', maxChargeUsd: 0.003, onRunStarted, onCostRunFinished, recordUsage: vi.fn() },
            );
            await expect(deliver()).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');
            expect(onRunStarted).toHaveBeenCalledOnce();
            const id = onRunStarted.mock.calls[0][0];
            await expect(deliver(id)).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');
            await expect(deliver(id)).resolves.toMatchObject({ status: 'SUCCEEDED' });
            expect(client.run).toHaveBeenCalledTimes(3);
            expect(vi.mocked(client.run).mock.calls.map(([runId]) => runId)).toEqual([id, id, id]);
            expect(call).toHaveBeenCalledOnce();
            expect(devBudget.reserve.mock.calls).toEqual([[approval, APIFY_PROFILE_ACTOR_ID, 0.003]]);
            expect(onCostRunFinished.mock.calls).toEqual([[expect.objectContaining({
                runId: id, status: 'succeeded', usageTotalUsd: null,
                resumedReceipt: { finishedAt, usageTotalUsd: 0.0026 },
            })]]);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('checks an approved resumed Actor run without reserving or dispatching a new start', async () => {
        vi.stubEnv('DEV_LIVE_WORKLOAD', 'paid');
        try {
            const { client, call, waitForFinish } = mockClient([]);
            const grant = { id: 'synthetic-grant' };
            devBudget.require.mockReturnValue(grant);
            devBudget.reserve.mockClear();
            await startOrResumeApifyActor(
                client, APIFY_RELATIONSHIP_ACTOR_ID, { Account: ['target'] }, {
                    logicalProvider: 'apify', credentialSlot: 'secondary', timeoutSecs: 300,
                    maxItems: 1, maxTotalChargeUsd: 0.003,
                }, {
                    resumeRunId: 'RunAbcd1234567890',
                    credentialSlot: 'secondary', maxChargeUsd: 0.003, recordUsage: vi.fn(),
                },
            );
            expect(devBudget.check).toHaveBeenCalledWith(grant);
            expect(devBudget.reserve).not.toHaveBeenCalled();
            expect(call).not.toHaveBeenCalled();
            expect(waitForFinish).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

function mockBatchedClient(batches: Array<Array<Record<string, unknown>>>) {
    const runIds = batches.map((_, index) => `RunBatch${String(index).padStart(8, '0')}`);
    let runIndex = 0;
    const actor = vi.fn(() => ({
        start: vi.fn(async () => ({ id: runIds[runIndex++] })),
    }));
    const run = vi.fn((runId: string) => ({
        waitForFinish: vi.fn(async () => ({
            status: 'SUCCEEDED',
            defaultDatasetId: runId,
        })),
        abort: vi.fn(async () => undefined),
    }));
    const dataset = vi.fn((datasetId: string) => ({
        listItems: vi.fn(async ({ offset = 0, limit = 1 } = {}) => {
            const batchIndex = runIds.indexOf(datasetId);
            const items = batchIndex >= 0 ? batches[batchIndex]! : [];
            return {
                items: items.slice(offset, offset + limit),
                total: items.length,
                offset,
                count: Math.min(limit, Math.max(0, items.length - offset)),
                limit,
            };
        }),
    }));
    return { actor, run, dataset } as unknown as ApifyClientLike;
}

function adoptedRelationshipContext() {
    return {
        resumeRunId: 'AdoptedRun12345',
        logicalProvider: 'apify' as const,
        actorId: APIFY_RELATIONSHIP_ACTOR_ID,
        credentialSlot: 'primary' as const,
        maxChargeUsd: 0.2,
        allowAdoptedRelationshipTruncation: true as const,
        adoptedRelationshipSourceDeclaredCount: 233,
        recordUsage: vi.fn(),
    };
}

describe('apifyProvider', () => {
    it('pins the Coregent follower input, build, memory, timeout and execution ceiling on the provider', async () => {
        const scope = { sourceProfile: { username: 'target', id: '1' }, relationshipType: 'FOLLOWER' };
        const rows = Array.from({ length: 360 }, (_, i) => ({
            ...scope, rowType: 'relationship',
            user: { id: String(i + 2), username: `follower_${i}`, isPrivate: false, isVerified: false },
        }));
        const { client, call } = mockClient([
            ...rows, { ...scope, rowType: 'summary', coverage: { rowsReturned: 360, filteredOut: 0 } },
        ]);
        const provider = makeApifyProvider({ client, env: {} });
        const context = {
            actorId: APIFY_COREGENT_FOLLOWING_ACTOR_ID, credentialSlot: 'secondary' as const,
            maxChargeUsd: 0.55375, recordUsage: vi.fn(), onBeforeRunStart: vi.fn(), onRunStarted: vi.fn(),
        };
        await expect(provider.getFollowers?.('target', 363, { ...context, onRunStarted: undefined }))
            .rejects.toThrow('Coregent followers requires a paid recovery fence');
        expect(call).not.toHaveBeenCalled();
        expect(await provider.getFollowers?.('target', 363, context)).toHaveLength(360);
        expect(call).toHaveBeenCalledTimes(1);
        expect(call).toHaveBeenCalledWith(expect.objectContaining({
            profiles: ['target'], relationshipType: 'FOLLOWERS', maxFollowersPerProfile: 363,
            includePrivateAccounts: true, includeProfileMetrics: false, maxConcurrency: 1, maxRetries: 0,
        }), expect.objectContaining({
            build: '1.0.13', memory: 1_024, timeout: 110, maxItems: 364,
            maxTotalChargeUsd: 0.55375, restartOnError: false,
        }));
    });

    it('deterministically distributes preflight runs across the nine legacy preflight credentials', () => {
        const env = {
            APIFY_PRIMARY_API_TOKEN: 'primary-token',
            APIFY_TERTIARY_API_TOKEN: 'tertiary-token',
            APIFY_QUATERNARY_API_TOKEN: 'quaternary-token',
            APIFY_QUINARY_API_TOKEN: 'quinary-token',
            APIFY_SENARY_API_TOKEN: 'senary-token',
            APIFY_SEPTENARY_API_TOKEN: 'septenary-token',
            APIFY_OCTONARY_API_TOKEN: 'octonary-token',
            APIFY_NONARY_API_TOKEN: 'nonary-token',
            APIFY_TENTH_API_TOKEN: 'tenth-token',
            PREFLIGHT_APIFY_API_TOKEN_SLOTS: PREFLIGHT_APIFY_API_TOKEN_SLOTS_LIST.join(','),
        };
        const ids = Array.from({ length: 100 }, (_, index) =>
            `123e4567-e89b-42d3-a456-${index.toString().padStart(12, '0')}`
        );
        const selected = ids.map(id => selectPreflightApifyCredentialSlot(id, env));

        expect(selectPreflightApifyCredentialSlot(ids[0], env))
            .toBe(selectPreflightApifyCredentialSlot(ids[0].toUpperCase(), env));
        expect(new Set(selected)).toEqual(new Set(PREFLIGHT_APIFY_API_TOKEN_SLOTS_LIST));
        for (const slot of PREFLIGHT_APIFY_API_TOKEN_SLOTS_LIST) {
            expect(selected.filter(candidate => candidate === slot).length)
                .toBeGreaterThanOrEqual(5);
            expect(selected.filter(candidate => candidate === slot).length)
                .toBeLessThanOrEqual(20);
        }
    });

    it('ignores the global slot override for preflight sharding', () => {
        const preflightId = '123e4567-e89b-42d3-a456-426614174000';
        const env = {
            APIFY_PRIMARY_API_TOKEN: 'primary-token',
            APIFY_TERTIARY_API_TOKEN: 'tertiary-token',
            APIFY_QUATERNARY_API_TOKEN: 'quaternary-token',
            APIFY_QUINARY_API_TOKEN: 'quinary-token',
            APIFY_SENARY_API_TOKEN: 'senary-token',
            APIFY_SEPTENARY_API_TOKEN: 'septenary-token',
            APIFY_OCTONARY_API_TOKEN: 'octonary-token',
            APIFY_NONARY_API_TOKEN: 'nonary-token',
            APIFY_TENTH_API_TOKEN: 'tenth-token',
            PREFLIGHT_APIFY_API_TOKEN_SLOTS: PREFLIGHT_APIFY_API_TOKEN_SLOTS_LIST.join(','),
            ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'tenth',
        };
        const withoutGlobalOverride = { ...env };
        Reflect.deleteProperty(withoutGlobalOverride, 'ANALYSIS_V2_APIFY_API_TOKEN_SLOT');

        expect(selectPreflightApifyCredentialSlot(preflightId, env))
            .toBe(selectPreflightApifyCredentialSlot(preflightId, withoutGlobalOverride));
        expect(PREFLIGHT_APIFY_API_TOKEN_SLOTS_LIST).toContain(
            selectPreflightApifyCredentialSlot(preflightId, env)
        );
    });

    it.each([
        ['missing', undefined],
        ['blank', ''],
        ['reordered', 'tertiary,primary,quaternary,quinary,senary,septenary,octonary,nonary,tenth'],
        ['duplicate', 'primary,tertiary,tertiary,quaternary,quinary,senary,septenary,octonary,nonary,tenth'],
        ['extra', 'primary,tertiary,quaternary,quinary,senary,septenary,octonary,nonary,tenth,secondary'],
        ['invalid', 'primary,tertiary,quaternary,quinary,senary,septenary,octonary,nonary,unknown'],
        ['secondary', 'primary,secondary,tertiary,quaternary,quinary,senary,septenary,octonary,nonary,tenth'],
        ['missing-free-slot', 'primary,tertiary,quaternary,quinary,senary,septenary,octonary,nonary'],
    ] as const)('rejects a %s preflight slot-list configuration', (_label, slotList) => {
        const env = {
            APIFY_PRIMARY_API_TOKEN: 'primary-token',
            APIFY_TERTIARY_API_TOKEN: 'tertiary-token',
            APIFY_QUATERNARY_API_TOKEN: 'quaternary-token',
            APIFY_QUINARY_API_TOKEN: 'quinary-token',
            APIFY_SENARY_API_TOKEN: 'senary-token',
            APIFY_SEPTENARY_API_TOKEN: 'septenary-token',
            APIFY_OCTONARY_API_TOKEN: 'octonary-token',
            APIFY_NONARY_API_TOKEN: 'nonary-token',
            APIFY_TENTH_API_TOKEN: 'tenth-token',
            ...(slotList === undefined
                ? {}
                : { PREFLIGHT_APIFY_API_TOKEN_SLOTS: slotList }),
        };

        expect(() => selectPreflightApifyCredentialSlot(
            '123e4567-e89b-42d3-a456-426614174000',
            env,
        )).toThrow('PREFLIGHT_APIFY_API_TOKEN_SLOTS');
    });

    it.each([
        ['primary', 'APIFY_PRIMARY_API_TOKEN'],
        ['tertiary', 'APIFY_TERTIARY_API_TOKEN'],
        ['quaternary', 'APIFY_QUATERNARY_API_TOKEN'],
        ['quinary', 'APIFY_QUINARY_API_TOKEN'],
        ['senary', 'APIFY_SENARY_API_TOKEN'],
        ['septenary', 'APIFY_SEPTENARY_API_TOKEN'],
        ['octonary', 'APIFY_OCTONARY_API_TOKEN'],
        ['nonary', 'APIFY_NONARY_API_TOKEN'],
        ['tenth', 'APIFY_TENTH_API_TOKEN'],
    ] as const)('rejects a preflight pool with an empty %s token', (_slot, tokenName) => {
        const env: Record<string, string | undefined> = {
            APIFY_PRIMARY_API_TOKEN: 'primary-token',
            APIFY_TERTIARY_API_TOKEN: 'tertiary-token',
            APIFY_QUATERNARY_API_TOKEN: 'quaternary-token',
            APIFY_QUINARY_API_TOKEN: 'quinary-token',
            APIFY_SENARY_API_TOKEN: 'senary-token',
            APIFY_SEPTENARY_API_TOKEN: 'septenary-token',
            APIFY_OCTONARY_API_TOKEN: 'octonary-token',
            APIFY_NONARY_API_TOKEN: 'nonary-token',
            APIFY_TENTH_API_TOKEN: 'tenth-token',
            PREFLIGHT_APIFY_API_TOKEN_SLOTS: PREFLIGHT_APIFY_API_TOKEN_SLOTS_LIST.join(','),
        };
        env[tokenName] = ' ';

        expect(() => selectPreflightApifyCredentialSlot(
            '123e4567-e89b-42d3-a456-426614174000',
            env,
        )).toThrow(tokenName);
    });

    it('selects one explicit credential slot without automatic account pooling', () => {
        expect(APIFY_CREDENTIAL_SLOTS).toEqual([
            'primary',
            'secondary',
            'tertiary',
            'quaternary',
            'quinary',
            'senary',
            'septenary',
            'octonary',
            'nonary',
            'tenth',
            'eleventh',
            'twelfth',
            'thirteenth',
            'fourteenth',
            'fifteenth',
        ]);
        const env = {
            APIFY_PRIMARY_API_TOKEN: 'primary-token',
            APIFY_SECONDARY_API_TOKEN: 'secondary-token',
            APIFY_TERTIARY_API_TOKEN: 'tertiary-token',
            APIFY_QUATERNARY_API_TOKEN: 'quaternary-token',
            APIFY_QUINARY_API_TOKEN: 'quinary-token',
            APIFY_SENARY_API_TOKEN: 'senary-token',
            APIFY_SEPTENARY_API_TOKEN: 'septenary-token',
            APIFY_OCTONARY_API_TOKEN: 'octonary-token',
            APIFY_NONARY_API_TOKEN: 'nonary-token',
            APIFY_TENTH_API_TOKEN: 'tenth-token',
        };
        expect(selectApifyApiToken(env)).toBe('primary-token');
        expect(selectApifyCredentialSlot(env)).toBe('primary');
        expect(selectApifyApiToken({ ...env, APIFY_API_TOKEN_SLOT: 'secondary' }))
            .toBe('secondary-token');
        expect(selectApifyCredentialSlot({ ...env, APIFY_API_TOKEN_SLOT: 'secondary' }))
            .toBe('secondary');
        expect(selectApifyApiToken(
            { ...env, APIFY_API_TOKEN_SLOT: 'primary' },
            'secondary'
        )).toBe('secondary-token');
        expect(() => selectApifyApiToken({ ...env, APIFY_API_TOKEN_SLOT: 'pool' }))
            .toThrow('APIFY_API_TOKEN_SLOT');
        for (const slot of [
            'tertiary',
            'quaternary',
            'quinary',
            'senary',
            'septenary',
            'octonary',
            'nonary',
            'tenth',
        ] as const) {
            const selected = { ...env, ANALYSIS_V2_APIFY_API_TOKEN_SLOT: slot };
            expect(selectAnalysisV2ApifyCredentialSlot(selected)).toBe(slot);
            expect(selectApifyApiToken(selected, slot)).toBe(`${slot}-token`);
        }
        expect(() => selectApifyApiToken({
            APIFY_API_TOKEN: 'legacy-primary-token',
        }, 'septenary')).toThrow('APIFY_SEPTENARY_API_TOKEN');
        expect(() => selectAnalysisV2ApifyCredentialSlot({
            ...env,
            ANALYSIS_V2_APIFY_API_TOKEN_SLOT: 'pool',
        })).toThrow('ANALYSIS_V2_APIFY_API_TOKEN_SLOT');
        expect(selectApifyApiToken({ APIFY_API_TOKEN: 'legacy-primary-token' }))
            .toBe('legacy-primary-token');
    });

    it('accepts every canonical slot for a stored provider run without a concierge carve-out', async () => {
        const options = {
            logicalProvider: 'apify' as const,
            credentialSlot: 'primary' as const,
            timeoutSecs: 120,
            maxItems: 1,
            maxTotalChargeUsd: 0.1,
        };
        const { client: acceptedClient } = mockClient([]);
        await expect(startOrResumeApifyActor(
            acceptedClient,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            options,
            {
                credentialSlot: 'nonary',
                recordUsage: vi.fn(),
            },
        )).resolves.toMatchObject({ status: 'SUCCEEDED' });
    });

    it('checkpoints a new Actor run before waiting for its result', async () => {
        const { client, call, waitForFinish } = mockClient([], 'SUCCEEDED', 0.40205);
        const onRunStarted = vi.fn().mockResolvedValue(undefined);
        const onBeforeRunStart = vi.fn().mockResolvedValue(undefined);
        const onCostRunStarted = vi.fn().mockResolvedValue(undefined);
        const onCostRunFinished = vi.fn().mockResolvedValue(undefined);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            { Account: ['target'] },
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 300,
                maxItems: 25,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart,
                onRunStarted,
                onCostRunStarted,
                onCostRunFinished,
                recordUsage: vi.fn(),
            }
        )).resolves.toMatchObject({ status: 'SUCCEEDED' });

        expect(onBeforeRunStart).toHaveBeenCalledWith({
            logicalProvider: 'apify',
            actorId: APIFY_RELATIONSHIP_ACTOR_ID,
            credentialSlot: 'primary',
            maxChargeUsd: 0.1,
        });
        expect(call).toHaveBeenCalledOnce();
        expect(onRunStarted).toHaveBeenCalledWith('RunAbcd1234567890');
        const costIdentity = {
            logicalProvider: 'apify',
            actorId: APIFY_RELATIONSHIP_ACTOR_ID,
            credentialSlot: 'primary',
            runId: 'RunAbcd1234567890',
            maxChargeUsd: 0.1,
        };
        expect(onCostRunStarted).toHaveBeenCalledWith(costIdentity);
        expect(onCostRunFinished).toHaveBeenCalledWith({
            ...costIdentity,
            status: 'succeeded',
            usageTotalUsd: null,
        });
        expect(onCostRunStarted.mock.invocationCallOrder[0])
            .toBeLessThan(waitForFinish.mock.invocationCallOrder[0]);
        expect(onBeforeRunStart.mock.invocationCallOrder[0])
            .toBeLessThan(call.mock.invocationCallOrder[0]);
        expect(call.mock.invocationCallOrder[0])
            .toBeLessThan(onRunStarted.mock.invocationCallOrder[0]);
        expect(waitForFinish.mock.invocationCallOrder[0])
            .toBeLessThan(onCostRunFinished.mock.invocationCallOrder[0]);
        expect(client.run).toHaveBeenCalledWith('RunAbcd1234567890');
        expect(waitForFinish).toHaveBeenCalledWith({ waitSecs: 240 });
    });

    it('treats an Actor start deadline as ambiguous and never starts again', async () => {
        vi.useFakeTimers();
        try {
            const { client, call, waitForFinish } = mockClient([]);
            call.mockImplementation(() => new Promise(() => undefined));
            const onBeforeRunStart = vi.fn().mockResolvedValue(undefined);
            const onRunStarted = vi.fn();
            const onRunStartRejected = vi.fn();

            const pending = startOrResumeApifyActor(
                client,
                APIFY_RELATIONSHIP_ACTOR_ID,
                { Account: ['target'] },
                {
                    logicalProvider: 'apify',
                    credentialSlot: 'primary',
                    timeoutSecs: 300,
                    maxItems: 1,
                    maxTotalChargeUsd: 0.1,
                },
                {
                    invocationDeadlineAtMs: Date.now() + 1_000,
                    onBeforeRunStart,
                    onRunStarted,
                    onRunStartRejected,
                    recordUsage: vi.fn(),
                }
            );
            const rejection = expect(pending).rejects.toThrow(
                'SCRAPING_AMBIGUOUS_START_ERROR'
            );

            await vi.advanceTimersByTimeAsync(1_000);
            await rejection;
            expect(onBeforeRunStart).toHaveBeenCalledOnce();
            expect(call).toHaveBeenCalledOnce();
            expect(onRunStarted).not.toHaveBeenCalled();
            expect(onRunStartRejected).not.toHaveBeenCalled();
            expect(waitForFinish).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('records a definite Actor start rejection without checkpointing or waiting', async () => {
        const { client, call, waitForFinish } = mockClient([]);
        call.mockRejectedValueOnce(rejectedStartError());
        const onBeforeRunStart = vi.fn().mockResolvedValue(undefined);
        const onRunStartRejected = vi.fn().mockResolvedValue(undefined);
        const onRunStarted = vi.fn();

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            { Account: ['target'] },
            {
                logicalProvider: 'apify',
                credentialSlot: 'secondary',
                timeoutSecs: 300,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart,
                onRunStartRejected,
                onRunStarted,
                recordUsage: vi.fn(),
            }
        )).rejects.toThrow('SCRAPING_PROVIDER_START_REJECTED_ERROR');

        expect(onBeforeRunStart).toHaveBeenCalledOnce();
        expect(call).toHaveBeenCalledOnce();
        expect(onRunStartRejected).toHaveBeenCalledWith({
            logicalProvider: 'apify',
            actorId: APIFY_RELATIONSHIP_ACTOR_ID,
            credentialSlot: 'secondary',
            maxChargeUsd: 0.1,
            statusCode: 402,
            errorType: 'usage-limit-exceeded',
        });
        expect(onRunStarted).not.toHaveBeenCalled();
        expect(waitForFinish).not.toHaveBeenCalled();
    });

    it('never starts a replacement when rejection persistence fails', async () => {
        const { client, call, waitForFinish } = mockClient([]);
        call.mockRejectedValueOnce(rejectedStartError());

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'secondary',
                timeoutSecs: 300,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onRunStartRejected: vi.fn().mockRejectedValue(
                    new Error('database detail that must be suppressed')
                ),
                recordUsage: vi.fn(),
            }
        )).rejects.toEqual(new Error(
            'ANALYSIS_V2_PROVIDER_RUN_REJECTION_PERSISTENCE_ERROR'
        ));

        expect(call).toHaveBeenCalledOnce();
        expect(waitForFinish).not.toHaveBeenCalled();
    });

    it('resumes a checkpointed Actor without starting or checkpointing another run', async () => {
        const { client, call, waitForFinish } = mockClient([], 'SUCCEEDED', 0.25);
        const onRunStarted = vi.fn();
        const onCostRunStarted = vi.fn();
        const onCostRunFinished = vi.fn();

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            { Account: ['target'] },
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 25,
                maxTotalChargeUsd: 0.1,
            },
            {
                resumeRunId: 'StoredRun12345678',
                credentialSlot: 'secondary',
                maxChargeUsd: 0.35,
                onRunStarted,
                onCostRunStarted,
                onCostRunFinished,
                recordUsage: vi.fn(),
            }
        )).resolves.toMatchObject({ status: 'SUCCEEDED' });

        expect(call).not.toHaveBeenCalled();
        expect(onRunStarted).not.toHaveBeenCalled();
        expect(onCostRunStarted).toHaveBeenCalledWith(expect.objectContaining({
            credentialSlot: 'secondary',
            runId: 'StoredRun12345678',
            maxChargeUsd: 0.35,
        }));
        expect(onCostRunFinished).toHaveBeenCalledWith(expect.objectContaining({
            status: 'succeeded',
            usageTotalUsd: null,
        }));
        expect(client.run).toHaveBeenCalledWith('StoredRun12345678');
        expect(waitForFinish).toHaveBeenCalledWith({ waitSecs: 120 });
    });

    it.each(['RUNNING', 'TIMING-OUT']) (
        'does not seal cost for the resumable Apify state %s',
        async status => {
            const { client } = mockClient([], status, 0.03);
            const onCostRunStarted = vi.fn();
            const onCostRunFinished = vi.fn();

            await expect(startOrResumeApifyActor(
                client,
                APIFY_RELATIONSHIP_ACTOR_ID,
                {},
                {
                    logicalProvider: 'apify',
                    credentialSlot: 'primary',
                    timeoutSecs: 120,
                    maxItems: 1,
                    maxTotalChargeUsd: 0.1,
                },
                { onCostRunStarted, onCostRunFinished, recordUsage: vi.fn() }
            )).resolves.toMatchObject({ status });

            expect(onCostRunStarted).toHaveBeenCalledOnce();
            expect(onCostRunFinished).not.toHaveBeenCalled();
        }
    );

    it.each(['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING'])(
        'retries persisted Apify state %s against the exact run id',
        async status => {
            const { client, call } = mockClient([], status);
            const onCostRunFinished = vi.fn();

            await expect(startOrResumeApifyActor(
                client,
                APIFY_RELATIONSHIP_ACTOR_ID,
                {},
                {
                    logicalProvider: 'apify',
                    credentialSlot: 'primary',
                    timeoutSecs: 120,
                    maxItems: 1,
                    maxTotalChargeUsd: 0.1,
                },
                {
                    resumeRunId: 'StoredRun12345678',
                    logicalProvider: 'apify',
                    actorId: APIFY_RELATIONSHIP_ACTOR_ID,
                    credentialSlot: 'primary',
                    maxChargeUsd: 0.1,
                    onCostRunFinished,
                    recordUsage: vi.fn(),
                }
            )).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');

            expect(call).not.toHaveBeenCalled();
            expect(client.run).toHaveBeenCalledWith('StoredRun12345678');
            expect(onCostRunFinished).not.toHaveBeenCalled();
        }
    );

    it('retries a status-read transport failure only when the run id was persisted', async () => {
        const persisted = mockClient([]);
        persisted.waitForFinish.mockRejectedValueOnce(new Error('socket reset'));

        await expect(startOrResumeApifyActor(
            persisted.client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                resumeRunId: 'StoredRun12345678',
                logicalProvider: 'apify',
                actorId: APIFY_RELATIONSHIP_ACTOR_ID,
                credentialSlot: 'primary',
                maxChargeUsd: 0.1,
                recordUsage: vi.fn(),
            }
        )).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');
        expect(persisted.call).not.toHaveBeenCalled();

        const ambiguous = mockClient([]);
        ambiguous.waitForFinish.mockRejectedValueOnce(new Error('socket reset'));
        await expect(startOrResumeApifyActor(
            ambiguous.client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            { recordUsage: vi.fn() }
        )).rejects.toThrow('SCRAPING_ERROR');
    });

    it.each([
        ['FAILED', 'failed'],
        ['ABORTED', 'aborted'],
        ['TIMED-OUT', 'timed_out'],
    ])('records terminal Apify state %s before returning it', async (status, normalized) => {
        const { client, waitForFinish } = mockClient([], status, 0.07);
        const onCostRunFinished = vi.fn();

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'secondary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            { onCostRunFinished, recordUsage: vi.fn() }
        )).resolves.toMatchObject({ status });

        expect(onCostRunFinished).toHaveBeenCalledWith(expect.objectContaining({
            credentialSlot: 'secondary',
            status: normalized,
            usageTotalUsd: null,
        }));
        expect(waitForFinish.mock.invocationCallOrder[0])
            .toBeLessThan(onCostRunFinished.mock.invocationCallOrder[0]);
    });

    it('fails a terminal free-tier quota run with a stable provider code', async () => {
        const message = [
            'Free API / MCP daily limit reached.',
            'To process larger exports, please upgrade to a paid Apify plan.',
            'Free users can still test manually from the Apify Console / Web UI.',
        ].join(' ');
        const { client } = mockClient([], 'SUCCEEDED', 0, message);
        const onCostRunFinished = vi.fn();

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            { onCostRunFinished, recordUsage: vi.fn() }
        )).rejects.toThrow('SCRAPING_PROVIDER_QUOTA_ERROR');

        expect(onCostRunFinished).toHaveBeenCalledWith(expect.objectContaining({
            status: 'succeeded',
        }));
    });

    it.each([
        'Delivered 25 items with the Free API. Upgrade to a paid plan for larger batches.',
        'Daily limit reached for a separate integration; delivered requested results.',
        'Free API / MCP daily limit is available. Upgrade to a paid plan for more features.',
    ])('does not mistake a normal delivered status for a quota failure: %s', async message => {
        const { client } = mockClient([], 'SUCCEEDED', 0, message);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            { recordUsage: vi.fn() }
        )).resolves.toMatchObject({ status: 'SUCCEEDED', statusMessage: message });
    });

    it('preserves the quota code through the relationship provider wrapper', async () => {
        const message = 'Free API/MCP daily limit has been reached. Upgrade to paid plan now.';
        const { client, listItems } = mockClient([], 'SUCCEEDED', 0, message);

        await expect(makeApifyProvider({ client, env: {} }).getFollowers!('target', 1))
            .rejects.toThrow('SCRAPING_PROVIDER_QUOTA_ERROR');
        expect(listItems).not.toHaveBeenCalled();
    });

    it('preserves a definite start rejection through relationship and profile wrappers', async () => {
        const relationship = mockClient([]);
        relationship.call.mockRejectedValueOnce(rejectedStartError());
        await expect(makeApifyProvider({
            client: relationship.client,
            env: {},
        }).getFollowers!('target', 1, {
            onRunStartRejected: vi.fn(),
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_PROVIDER_START_REJECTED_ERROR');

        const profile = mockClient([]);
        profile.call.mockRejectedValueOnce(rejectedStartError(403, 'forbidden'));
        await expect(makeApifyProvider({
            client: profile.client,
            env: {},
        }).getProfileSummary!('target', {
            onRunStartRejected: vi.fn(),
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_PROVIDER_START_REJECTED_ERROR');
    });

    it('preserves a checkpointed run for retry when the cost-start write fails', async () => {
        const { client, abort, waitForFinish } = mockClient([]);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart: vi.fn().mockResolvedValue(undefined),
                onRunStarted: vi.fn().mockResolvedValue(undefined),
                onCostRunStarted: vi.fn().mockRejectedValue(new Error(
                    'database unavailable with secret detail'
                )),
                recordUsage: vi.fn(),
            }
        )).rejects.toEqual(new Error(
            'ANALYSIS_V2_PROVIDER_RUN_COST_START_PERSISTENCE_ERROR'
        ));

        expect(abort).not.toHaveBeenCalled();
        expect(waitForFinish).not.toHaveBeenCalled();
    });

    it('preserves a typed conflict from the cost-start callback', async () => {
        const { client, waitForFinish } = mockClient([]);
        const pending = startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart: vi.fn().mockResolvedValue(undefined),
                onRunStarted: vi.fn().mockResolvedValue(undefined),
                onCostRunStarted: vi.fn().mockRejectedValue(new Error(
                    'ANALYSIS_V2_PROVIDER_RUN_COST_IDENTITY_CONFLICT: secret detail'
                )),
                recordUsage: vi.fn(),
            }
        );

        await expect(pending).rejects.toEqual(
            new Error('ANALYSIS_V2_PROVIDER_RUN_COST_IDENTITY_CONFLICT')
        );
        expect(waitForFinish).not.toHaveBeenCalled();
    });

    it('maps generic provider persistence from cost-start to its phase code', async () => {
        const { client, waitForFinish } = mockClient([]);
        const pending = startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart: vi.fn().mockResolvedValue(undefined),
                onRunStarted: vi.fn().mockResolvedValue(undefined),
                onCostRunStarted: vi.fn().mockRejectedValue(new Error(
                    'ANALYSIS_V2_PROVIDER_RUN_PERSISTENCE_ERROR: secret detail'
                )),
                recordUsage: vi.fn(),
            }
        );

        await expect(pending).rejects.toEqual(new Error(
            'ANALYSIS_V2_PROVIDER_RUN_COST_START_PERSISTENCE_ERROR'
        ));
        expect(waitForFinish).not.toHaveBeenCalled();
    });

    it('does not start an Actor when the start-intent reservation fails', async () => {
        const { client, call } = mockClient([]);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart: vi.fn().mockRejectedValue(new Error(
                    'database unavailable with secret detail'
                )),
                recordUsage: vi.fn(),
            }
        )).rejects.toEqual(new Error(
            'ANALYSIS_V2_PROVIDER_RUN_RESERVATION_PERSISTENCE_ERROR'
        ));

        expect(call).not.toHaveBeenCalled();
    });

    it('preserves a typed cleanup error from the start-intent callback', async () => {
        const { client, call } = mockClient([]);
        const pending = startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart: vi.fn().mockRejectedValue(new Error(
                    'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED: secret detail'
                )),
                recordUsage: vi.fn(),
            }
        );

        await expect(pending).rejects.toEqual(
            new Error('ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED')
        );
        expect(call).not.toHaveBeenCalled();
    });

    it('maps generic provider persistence from start reservation to its phase code', async () => {
        const { client, call } = mockClient([]);
        const pending = startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart: vi.fn().mockRejectedValue(new Error(
                    'ANALYSIS_V2_PROVIDER_RUN_PERSISTENCE_ERROR: secret detail'
                )),
                recordUsage: vi.fn(),
            }
        );

        await expect(pending).rejects.toEqual(new Error(
            'ANALYSIS_V2_PROVIDER_RUN_RESERVATION_PERSISTENCE_ERROR'
        ));
        expect(call).not.toHaveBeenCalled();
    });

    it('preserves a terminal checkpoint for retry when its cost write fails', async () => {
        const { client, abort } = mockClient([], 'SUCCEEDED', 0.02);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart: vi.fn().mockResolvedValue(undefined),
                onRunStarted: vi.fn().mockResolvedValue(undefined),
                onCostRunStarted: vi.fn().mockResolvedValue(undefined),
                onCostRunFinished: vi.fn().mockRejectedValue(new Error(
                    'database unavailable with secret detail'
                )),
                recordUsage: vi.fn(),
            }
        )).rejects.toEqual(new Error(
            'ANALYSIS_V2_PROVIDER_RUN_COST_TERMINAL_PERSISTENCE_ERROR'
        ));

        expect(abort).not.toHaveBeenCalled();
    });

    it('maps generic provider persistence from terminal cost to its phase code', async () => {
        const { client } = mockClient([], 'SUCCEEDED', 0.02);
        const pending = startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onBeforeRunStart: vi.fn().mockResolvedValue(undefined),
                onRunStarted: vi.fn().mockResolvedValue(undefined),
                onCostRunStarted: vi.fn().mockResolvedValue(undefined),
                onCostRunFinished: vi.fn().mockRejectedValue(new Error(
                    'ANALYSIS_V2_PROVIDER_RUN_PERSISTENCE_ERROR: secret database detail'
                )),
                recordUsage: vi.fn(),
            }
        );

        await expect(pending).rejects.toEqual(
            new Error('ANALYSIS_V2_PROVIDER_RUN_COST_TERMINAL_PERSISTENCE_ERROR')
        );
    });

    it('never starts again when a prior start intent has no confirmed run id', async () => {
        const { client, call } = mockClient([]);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                logicalProvider: 'apify',
                actorId: APIFY_RELATIONSHIP_ACTOR_ID,
                credentialSlot: 'primary',
                maxChargeUsd: 0.1,
                startReserved: true,
                recordUsage: vi.fn(),
            }
        )).rejects.toThrow('SCRAPING_AMBIGUOUS_START_ERROR');

        expect(call).not.toHaveBeenCalled();
    });

    it('uses a rebound stale-start callback to durably fence its opted-in revenue child', async () => {
        const requestId = '11111111-1111-4111-8111-111111111111';
        const claimToken = '22222222-2222-4222-8222-222222222222';
        const reservationToken = '33333333-3333-4333-8333-333333333333';
        const inputHash = 'a'.repeat(64);
        const operationKey = `relationship-followers:${'b'.repeat(64)}`;
        const storedStarting = {
            requestId,
            jobKey: 'track:relationships:collect',
            operationKey,
            inputHash,
            reservationToken,
            logicalProvider: 'apify',
            actorId: APIFY_RELATIONSHIP_ACTOR_ID,
            credentialSlot: 'primary',
            maxChargeUsd: 0.1,
            status: 'starting',
            runId: null,
            actualUsageUsd: null,
            reservedAt: '2026-08-11T00:00:00.000Z',
            runStartedAt: null,
            terminalizedAt: null,
            usageReconciledAt: null,
        };
        const rpc = vi.fn(async (name: string) => {
            switch (name) {
                case 'load_analysis_v2_provider_run':
                    return { data: storedStarting, error: null };
                case 'reserve_analysis_v2_provider_run':
                    return {
                        data: { created: false, run: storedStarting },
                        error: null,
                    };
                case 'release_analysis_revenue_cost_operation_v2':
                    return {
                        data: {
                            disposition: 'ambiguous',
                            created: true,
                            replayed: false,
                            reason: 'ambiguous_external_call',
                        },
                        error: null,
                    };
                default:
                    throw new Error(`unexpected RPC ${name}`);
            }
        });
        const providerRunStore = createAnalysisV2ProviderRunStore({
            rpc,
        } as AnalysisV2ProviderRunSupabaseClient);
        const binding = await providerRunStore.bindAdapterCheckpoint({
            requestId,
            jobKey: 'track:relationships:collect',
            claimToken,
            operationKey,
            inputHash,
            logicalProvider: 'apify',
            actorId: APIFY_RELATIONSHIP_ACTOR_ID,
            credentialSlot: 'primary',
            maxChargeUsd: 0.1,
        }, {
            revenueCostOperationStore: new RevenueCostOperationStore({ rpc }),
        });
        const { client, call } = mockClient([]);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            { ...binding.checkpoint, recordUsage: vi.fn() }
        )).rejects.toThrow('SCRAPING_AMBIGUOUS_START_ERROR');

        expect(call).not.toHaveBeenCalled();
        expect(rpc.mock.calls.map(([name]) => name)).toEqual([
            'load_analysis_v2_provider_run',
            'reserve_analysis_v2_provider_run',
            'release_analysis_revenue_cost_operation_v2',
        ]);
    });

    it('aborts a newly started run when its durable checkpoint cannot be stored', async () => {
        const { client, abort } = mockClient([]);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onRunStarted: vi.fn().mockRejectedValue(new Error(
                    'database unavailable with secret detail'
                )),
                recordUsage: vi.fn(),
            }
        )).rejects.toEqual(new Error(
            'SCRAPING_RUN_CHECKPOINT_ERROR: Apify run id could not be persisted.'
        ));

        expect(abort).toHaveBeenCalledOnce();
    });

    it('maps the real generic run checkpoint persistence error to the permanent checkpoint code', async () => {
        const { client, abort } = mockClient([]);
        const rpc = vi.fn().mockResolvedValue({
            data: null,
            error: {
                code: 'PGRST000',
                message: 'secret database detail',
            },
        });
        const providerRunStore = createAnalysisV2ProviderRunStore({
            rpc,
        } as AnalysisV2ProviderRunSupabaseClient);

        const pending = startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onRunStarted: async runId => {
                    await providerRunStore.checkpointStarted({
                        requestId: '11111111-1111-4111-8111-111111111111',
                        jobKey: 'track:relationships:collect',
                        claimToken: '22222222-2222-4222-8222-222222222222',
                        operationKey: `relationship-followers:${'a'.repeat(64)}`,
                        inputHash: 'b'.repeat(64),
                        reservationToken: '33333333-3333-4333-8333-333333333333',
                        runId,
                    });
                },
                recordUsage: vi.fn(),
            }
        );

        const error = await pending.catch(cause => cause as Error);
        expect(error).toEqual(new Error(
            'SCRAPING_RUN_CHECKPOINT_ERROR: Apify run id could not be persisted.'
        ));
        expect((error as Error).message).not.toContain('secret database detail');
        expect(abort).toHaveBeenCalledOnce();
    });

    it.each([
        'ANALYSIS_V2_PROVIDER_RUN_FENCE_MISMATCH',
        'ANALYSIS_V2_PROVIDER_RUN_IDENTITY_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED',
    ])('preserves typed %s from the run-id checkpoint after aborting the new run', async code => {
        const { client, abort } = mockClient([]);
        const pending = startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
            },
            {
                onRunStarted: vi.fn().mockRejectedValue(new Error(
                    `${code}: secret detail`
                )),
                recordUsage: vi.fn(),
            }
        );

        await expect(pending).rejects.toEqual(
            new Error(code)
        );
        expect(abort).toHaveBeenCalledOnce();
    });

    it('rejects an invalid invocation wait budget before starting an Actor', async () => {
        const { client, call } = mockClient([]);

        await expect(startOrResumeApifyActor(
            client,
            APIFY_RELATIONSHIP_ACTOR_ID,
            {},
            {
                logicalProvider: 'apify',
                credentialSlot: 'primary',
                timeoutSecs: 120,
                maxItems: 1,
                maxTotalChargeUsd: 0.1,
                invocationWaitLimitSecs: 0,
            },
            { recordUsage: vi.fn() }
        )).rejects.toThrow('SCRAPING_CONFIG_ERROR');

        expect(call).not.toHaveBeenCalled();
    });

    it('name과 지원 기능이 노출된다', () => {
        expect(apifyProvider.name).toBe('apify');
        expect(typeof apifyProvider.getProfileSummary).toBe('function');
        expect(typeof apifyProvider.getProfile).toBe('function');
        expect(typeof apifyProvider.getFollowers).toBe('function');
        expect(typeof apifyProvider.getFollowing).toBe('function');
        expect(typeof apifyProvider.getProfilesBatch).toBe('function');
    });

    it('uses the documented Scraping Solutions input and strict following mapping', async () => {
        const { client, call, waitForFinish } = mockClient([
            relationshipItem('alice', { type: 'Followings' }),
            relationshipItem('bob', { type: 'followings' }),
        ]);
        const provider = makeApifyProvider({ client, env: {} });

        const result = await provider.getFollowing!('target', 2);

        expect(result.map((item) => item.username)).toEqual(['alice', 'bob']);
        expect(client.actor).toHaveBeenCalledWith(APIFY_RELATIONSHIP_ACTOR_ID);
        expect(call).toHaveBeenCalledWith(
            { Account: ['target'], resultsLimit: 25, dataToScrape: 'Followings' },
            expect.objectContaining({
                build: '0.0.98',
                maxItems: 25,
                maxTotalChargeUsd: 0.02125,
                timeout: 900,
                restartOnError: false,
            })
        );
        expect(waitForFinish).toHaveBeenCalledWith({ waitSecs: 240 });
    });

    it('starts the official Actor with side-specific input and maps its attributed rows', async () => {
        const row = {
            sourceUsername: 'target',
            type: 'following',
            username: 'alice',
            fullName: '',
            profilePicUrl: 'https://example.test/avatar.jpg',
            isPrivate: true,
            isVerified: false,
        };
        const { client, call } = mockClient([row]);
        const provider = makeApifyProvider({ client, env: {} });
        const checkpoint = {
            actorId: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
            maxChargeUsd: 0.002,
            recordUsage: vi.fn(),
        };

        await expect(provider.getFollowing!('target', 1, checkpoint)).resolves.toEqual([{
            username: 'alice',
            profilePicUrl: row.profilePicUrl,
            isPrivate: true,
            isVerified: false,
        }]);
        expect(client.actor).toHaveBeenCalledWith(APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID);
        expect(call).toHaveBeenCalledWith(
            { usernames: ['target'], resultsLimit: 1, dataToScrape: 'following' },
            expect.objectContaining({ build: '0.0.227', maxItems: 1, maxTotalChargeUsd: 0.002 })
        );
        expect(call).toHaveBeenCalledOnce();

        const follower = mockClient([{ ...row, type: 'FOLLOWER' }]);
        const followerProvider = makeApifyProvider({ client: follower.client, env: {} });
        await expect(followerProvider.getFollowers!('target', 1, checkpoint)).resolves.toEqual([{
            username: 'alice',
            profilePicUrl: row.profilePicUrl,
            isPrivate: true,
            isVerified: false,
        }]);
        expect(follower.call).toHaveBeenCalledExactlyOnceWith(
            { usernames: ['target'], resultsLimit: 1, dataToScrape: 'followers' },
            expect.objectContaining({ build: '0.0.227', maxItems: 1, maxTotalChargeUsd: 0.002 }),
        );

        const missingPhoto = makeApifyProvider({
            client: mockClient([{ ...row, profilePicUrl: '  ' }]).client,
            env: {},
        });
        await expect(missingPhoto.getFollowing!('target', 1, checkpoint))
            .resolves.toEqual([expect.objectContaining({ profilePicUrl: undefined })]);

        const wrongTarget = makeApifyProvider({
            client: mockClient([{ ...row, sourceUsername: 'other' }]).client,
            env: {},
        });
        await expect(wrongTarget.getFollowing!('target', 1, checkpoint))
            .rejects.toThrow('SCRAPING_SCHEMA_ERROR');
    });

    it('reports the credential slot and charge cap actually selected by the provider', async () => {
        const { client } = mockClient([relationshipItem('alice')], 'SUCCEEDED', 0.02);
        const provider = makeApifyProvider({
            client,
            env: { APIFY_API_TOKEN_SLOT: 'secondary' },
        });
        const onCostRunStarted = vi.fn();
        const onCostRunFinished = vi.fn();

        await expect(provider.getFollowers!('target', 1, {
            onCostRunStarted,
            onCostRunFinished,
            recordUsage: vi.fn(),
        })).resolves.toHaveLength(1);

        expect(onCostRunStarted).toHaveBeenCalledWith(expect.objectContaining({
            logicalProvider: 'apify',
            actorId: APIFY_RELATIONSHIP_ACTOR_ID,
            credentialSlot: 'secondary',
            maxChargeUsd: 0.02125,
        }));
        expect(onCostRunFinished).toHaveBeenCalledWith(expect.objectContaining({
            credentialSlot: 'secondary',
            usageTotalUsd: null,
        }));
    });

    it('keeps relationship intent reservation failures retryable through the provider wrapper', async () => {
        const { client, call } = mockClient([relationshipItem('alice')]);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getFollowers!('target', 1, {
            onBeforeRunStart: vi.fn().mockRejectedValue(new Error(
                'database unavailable with secret detail'
            )),
            recordUsage: vi.fn(),
        })).rejects.toEqual(new Error(
            'ANALYSIS_V2_PROVIDER_RUN_RESERVATION_PERSISTENCE_ERROR'
        ));
        expect(call).not.toHaveBeenCalled();
    });

    it('preserves terminal persistence phase through the profile provider wrapper', async () => {
        const { client } = mockClient([profileItem('alice')]);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfilesBatch!(['alice'], 1, {
            onCostRunFinished: vi.fn().mockRejectedValue(new Error(
                'database unavailable with secret detail'
            )),
            recordUsage: vi.fn(),
        })).rejects.toEqual(new Error(
            'ANALYSIS_V2_PROVIDER_RUN_COST_TERMINAL_PERSISTENCE_ERROR'
        ));
    });

    it.each([
        { method: 'getFollowers', direction: 'Followers' },
        { method: 'getFollowing', direction: 'Followings' },
    ] as const)('forwards the exact Dev build pin for $direction with the existing input and caps', async ({ method, direction }) => {
        const { client, call, waitForFinish } = mockClient([relationshipItem('alice', { type: direction })]);
        const provider = makeApifyProvider({
            client,
            env: { APIFY_RELATIONSHIP_BUILD: '0.0.96' },
        });

        await expect(provider[method]!('target', 1)).resolves.toMatchObject([{ username: 'alice' }]);

        expect(client.actor).toHaveBeenCalledWith(APIFY_RELATIONSHIP_ACTOR_ID);
        expect(call.mock.calls).toEqual([[
            { Account: ['target'], resultsLimit: 25, dataToScrape: direction },
            { build: '0.0.96', timeout: 900, maxItems: 25, maxTotalChargeUsd: 0.02125, restartOnError: false },
        ]]);
        expect(waitForFinish).toHaveBeenCalledWith({ waitSecs: 240 });
    });

    it('rejects a floating relationship build before starting the Actor', async () => {
        const invalid = mockClient([relationshipItem('alice')]);
        await expect(makeApifyProvider({
            client: invalid.client,
            env: { APIFY_RELATIONSHIP_BUILD: 'latest' },
        }).getFollowers!('target', 1)).rejects.toThrow('APIFY_RELATIONSHIP_BUILD');
        expect(invalid.call).not.toHaveBeenCalled();
    });

    it.each([
        ['followers', 'Followers'],
        ['followers', 'followers'],
        ['following', 'Following'],
        ['following', 'following'],
        ['following', 'Followings'],
        ['following', 'followings'],
    ] as const)('accepts the %s output type variant %s', (kind, type) => {
        expect(parseApifyRelationshipDataset(
            [relationshipItem('alice', { type })],
            'target',
            kind,
            25
        )).toMatchObject([{ username: 'alice' }]);
    });

    it.each([
        { status: 'error' },
        { status: 'daily limit reached' },
    ])('rejects a status-only actor row instead of treating it as data', (row) => {
        expect(() => parseApifyRelationshipDataset([row], 'target', 'followers', 25))
            .toThrow('SCRAPING_SCHEMA_ERROR');
    });

    it('rejects target/type/schema mismatches', async () => {
        const { client } = mockClient([
            relationshipItem('alice', { username_scrape: 'other' }),
        ]);
        const provider = makeApifyProvider({ client, env: {} });
        await expect(provider.getFollowers!('target', 1)).rejects.toThrow('username');

        const malformed = mockClient([
            relationshipItem('alice', { is_private: 'false' }),
        ]);
        await expect(makeApifyProvider({ client: malformed.client, env: {} }).getFollowers!('target', 1))
            .rejects.toThrow('SCRAPING_SCHEMA_ERROR');
    });

    it('reads the Plus 1,200-result boundary completely across dataset pages', async () => {
        const items = Array.from({ length: 1_200 }, (_, index) => relationshipItem(`u${index}`));
        const { client, listItems } = mockClient(items);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getFollowers!('target', 1_200)).resolves.toHaveLength(1_200);
        expect(listItems).toHaveBeenCalledTimes(2);
        expect(listItems).toHaveBeenNthCalledWith(1, { offset: 0, limit: 1_000 });
        expect(listItems).toHaveBeenNthCalledWith(2, { offset: 1_000, limit: 201 });
    });

    it('reads the Pro 1,500-result boundary on the primary, official and Coregent Actors', async () => {
        const items = Array.from({ length: 1_500 }, (_, index) => relationshipItem(`u${index}`));
        const primary = mockClient(items);
        await expect(makeApifyProvider({ client: primary.client, env: {} }).getFollowers!('target', 1_500, {
            maxChargeUsd: 1.275, recordUsage: vi.fn(),
        })).resolves.toHaveLength(1_500);
        expect(primary.listItems).toHaveBeenNthCalledWith(2, { offset: 1_000, limit: 501 });

        // With the cost env unset, the definition's own ceiling (1.3) admits an unfenced 1,500-row read.
        const unfenced = mockClient(items);
        await expect(makeApifyProvider({ client: unfenced.client, env: {} }).getFollowers!('target', 1_500))
            .resolves.toHaveLength(1_500);

        const official = mockClient(items.map((_, index) => ({
            sourceUsername: 'target', type: 'FOLLOWER', username: `u${index}`, fullName: '',
            profilePicUrl: 'https://example.test/avatar.jpg', isPrivate: false, isVerified: false,
        })));
        await expect(makeApifyProvider({ client: official.client, env: {} }).getFollowers!('target', 1_500, {
            actorId: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, maxChargeUsd: 3.0, recordUsage: vi.fn(),
        })).resolves.toHaveLength(1_500);
        expect(official.call).toHaveBeenCalledWith(
            { usernames: ['target'], resultsLimit: 1_500, dataToScrape: 'followers' },
            expect.objectContaining({ maxItems: 1_500, maxTotalChargeUsd: 3.0 }),
        );

        const scope = { sourceProfile: { username: 'target', id: '1' }, relationshipType: 'FOLLOWER' };
        const coregent = mockClient([
            ...items.map((_, i) => ({
                ...scope, rowType: 'relationship',
                user: { id: String(i + 2), username: `follower_${i}`, isPrivate: false, isVerified: false },
            })),
            { ...scope, rowType: 'summary', coverage: { rowsReturned: 1_500, filteredOut: 0 } },
        ]);
        await expect(makeApifyProvider({ client: coregent.client, env: {} }).getFollowers!('target', 1_500, {
            actorId: APIFY_COREGENT_FOLLOWING_ACTOR_ID, credentialSlot: 'secondary' as const,
            maxChargeUsd: coregentFollowingMaximumCharge(1_500), recordUsage: vi.fn(),
            onBeforeRunStart: vi.fn(), onRunStarted: vi.fn(),
        })).resolves.toHaveLength(1_500);
    });

    it('rejects result and estimated-cost ceilings before starting the actor', async () => {
        const overLimit = mockClient([]);
        await expect(makeApifyProvider({ client: overLimit.client, env: {} })
            .getFollowers!('target', 1_501)).rejects.toThrow('limit');
        expect(overLimit.call).not.toHaveBeenCalled();

        const overCost = mockClient([]);
        await expect(makeApifyProvider({
            client: overCost.client,
            env: {
                APIFY_RELATIONSHIP_MAX_RESULTS_PER_OPERATION: '2000',
                APIFY_RELATIONSHIP_MAX_ESTIMATED_COST_USD_PER_OPERATION: '0.5',
            },
        }).getFollowers!('target', 1_000)).rejects.toThrow('BUDGET');
        expect(overCost.call).not.toHaveBeenCalled();
    });

    it('enforces the 95% unique ratio', async () => {
        const items = Array.from({ length: 18 }, (_, index) => relationshipItem(`u${index}`));
        items.push(relationshipItem('u0'), relationshipItem('u1'));
        const { client } = mockClient(items);
        const provider = makeApifyProvider({ client, env: {} });
        await expect(provider.getFollowers!('target', 20)).rejects.toThrow('중복 비율');
    });

    it('adopts a reconciled 233-row relationship Dataset into deterministic 232-row evidence', async () => {
        const items = Array.from(
            { length: 233 },
            (_, index) => relationshipItem(`u${index.toString().padStart(3, '0')}`)
        );
        const { client, listItems } = mockClient(items);
        const provider = makeApifyProvider({ client, env: {} });

        const result = await provider.getFollowers!(
            'target',
            232,
            adoptedRelationshipContext()
        );

        expect(result).toHaveLength(232);
        expect(result.map(row => row.username)).toEqual(
            items.slice(0, 232).map(row => row.username)
        );
        expect(new Set(result.map(row => row.username.toLowerCase())).size).toBe(232);
        expect(listItems).toHaveBeenCalledWith({ offset: 0, limit: 234 });
    });

    it('validates every adopted overflow row and rejects sub-99-percent duplicates', async () => {
        const malformed = Array.from(
            { length: 233 },
            (_, index) => relationshipItem(`u${index.toString().padStart(3, '0')}`)
        );
        malformed[232] = relationshipItem('invalid-overflow', { is_private: 'false' });
        const malformedClient = mockClient(malformed);
        await expect(makeApifyProvider({ client: malformedClient.client, env: {} })
            .getFollowers!('target', 232, adoptedRelationshipContext()))
            .rejects.toThrow('결과 232번 행');

        const duplicates = Array.from(
            { length: 230 },
            (_, index) => relationshipItem(`u${index.toString().padStart(3, '0')}`)
        );
        duplicates.push(
            relationshipItem('u000'),
            relationshipItem('u001'),
            relationshipItem('u002')
        );
        const duplicateClient = mockClient(duplicates);
        await expect(makeApifyProvider({
            client: duplicateClient.client,
            env: { APIFY_RELATIONSHIP_MIN_UNIQUE_RATIO: '0.99' },
        }).getFollowers!('target', 232, adoptedRelationshipContext()))
            .rejects.toThrow('중복 비율');
    });

    it('rejects flagged relationship truncation without a persisted run before Actor start', async () => {
        const items = Array.from(
            { length: 233 },
            (_, index) => relationshipItem(`u${index.toString().padStart(3, '0')}`)
        );
        const { client, call } = mockClient(items);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getFollowers!('target', 232, {
            allowAdoptedRelationshipTruncation: true,
            adoptedRelationshipSourceDeclaredCount: 233,
            recordUsage: vi.fn(),
        })).rejects.toThrow('callback-free persisted run');
        expect(client.actor).not.toHaveBeenCalled();
        expect(client.run).not.toHaveBeenCalled();
        expect(call).not.toHaveBeenCalled();
    });

    it('keeps a live 233-to-232 relationship Dataset fail-closed', async () => {
        const items = Array.from(
            { length: 233 },
            (_, index) => relationshipItem(`u${index.toString().padStart(3, '0')}`)
        );
        const { client } = mockClient(items);
        await expect(makeApifyProvider({ client, env: {} }).getFollowers!('target', 232, {
            recordUsage: vi.fn(),
        })).rejects.toThrow('APIFY_DATASET_LIMIT_EXCEEDED');
    });

    it('fails closed when a profile batch has under 95% username coverage', async () => {
        const { client } = mockClient([profileItem('alice')]);
        const provider = makeApifyProvider({ client, env: {} });
        await expect(provider.getProfilesBatch!(['alice', 'bob'], 2)).rejects.toThrow('INCOMPLETE');
    });

    it.each([
        'ANALYSIS_V2_PROGRESS_FENCE_MISMATCH',
        'ANALYSIS_V2_PROGRESS_PERSISTENCE_ERROR: heartbeat failed (PGRST000).',
    ])('preserves exact progress error %s and never touches a checkpointed Actor', async message => {
        const { client, call, waitForFinish } = mockClient([profileItem('alice')]);
        const provider = makeApifyProvider({ client, env: {} });
        const progressError = new Error(message);
        const onProfileStart = vi.fn().mockRejectedValue(progressError);

        await expect(provider.getProfilesBatchOutcomes!(['alice'], 1, {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify',
            actorId: 'apify/instagram-profile-scraper',
            credentialSlot: 'primary',
            maxChargeUsd: 0.0026,
            onProfileStart,
            recordUsage: vi.fn(),
        })).rejects.toBe(progressError);

        expect(onProfileStart).toHaveBeenCalledWith('alice');
        expect(call).not.toHaveBeenCalled();
        expect(client.run).not.toHaveBeenCalled();
        expect(waitForFinish).not.toHaveBeenCalled();
    });

    it('does not expose a queued profile as active before the Actor slot is acquired', async () => {
        let releaseSlot!: () => void;
        let slotAcquired = false;
        const slotReleased = new Promise<void>((resolve) => {
            releaseSlot = resolve;
        });
        const slotHolder = runWithApifyActorSlot(1, async () => {
            slotAcquired = true;
            await slotReleased;
        });
        await vi.waitFor(() => expect(slotAcquired).toBe(true));

        const { client, call } = mockClient([profileItem('alice')]);
        const provider = makeApifyProvider({
            client,
            env: {
                APIFY_ACTOR_CONCURRENCY: '1',
                APIFY_DATASET_RETRY_BASE_DELAY_MS: '0',
            },
        });
        const onProfileStart = vi.fn().mockResolvedValue(undefined);
        const result = provider.getProfilesBatchOutcomes!(['alice'], 1, {
            onProfileStart,
            recordUsage: vi.fn(),
        });

        try {
            await Promise.resolve();
            await Promise.resolve();
            expect(onProfileStart).not.toHaveBeenCalled();
            expect(call).not.toHaveBeenCalled();
        } finally {
            releaseSlot();
            await slotHolder;
        }
        await expect(result).resolves.toMatchObject([{
            outcome: { requestedUsername: 'alice', status: 'success' },
        }]);

        expect(onProfileStart).toHaveBeenCalledWith('alice');
        expect(onProfileStart.mock.invocationCallOrder[0])
            .toBeLessThan(call.mock.invocationCallOrder[0]);
    });

    it('reports each successful Apify profile after its dataset row is resolved', async () => {
        const { client } = mockClient([profileItem('alice'), profileItem('bob')]);
        const provider = makeApifyProvider({ client, env: {} });
        const onProfileResolved = vi.fn<(profile: InstagramProfile) => Promise<void>>(
            async () => undefined
        );

        await expect(provider.getProfilesBatchOutcomes!(['alice', 'bob'], 2, {
            recordUsage: vi.fn(),
            onProfileResolved,
        })).resolves.toMatchObject([
            { outcome: { requestedUsername: 'alice', status: 'success' } },
            { outcome: { requestedUsername: 'bob', status: 'success' } },
        ]);

        expect(onProfileResolved.mock.calls.map(([profile]) => profile.username))
            .toEqual(['alice', 'bob']);
    });

    it('keeps a single unexplained Actor omission retryable instead of claiming not-found', async () => {
        const { client, call } = mockClient([profileItem('alice')]);
        const provider = makeApifyProvider({
            client,
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        const results = await provider.getProfilesBatchOutcomes!(['alice', 'bob'], 2);

        expect(results.map(result => [
            result.outcome.requestedUsername,
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['alice', 'success', null],
            ['bob', 'failed', 'incomplete'],
        ]);
        expect(call).toHaveBeenCalledOnce();
        expect(call).toHaveBeenCalledWith(
            { usernames: ['alice', 'bob'] },
            expect.objectContaining({
                maxItems: 3,
                maxTotalChargeUsd: 0.0052,
            })
        );
    });

    it('rejects canonical duplicate profile requests before any cross-batch Actor start', async () => {
        const { client, call } = mockClient([profileItem('alice')]);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfilesBatchOutcomes!(['alice', 'ALICE'], 1))
            .rejects.toThrow('SCRAPING_CONFIG_ERROR');

        expect(call).not.toHaveBeenCalled();
    });

    it('accepts unavailable only with explicit upstream not-found evidence', async () => {
        const { client } = mockClient([
            profileItem('alice'),
            { username: 'bob', statusCode: 404 },
        ]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(['alice', 'bob'], 2);

        expect(results.map(result => [
            result.outcome.requestedUsername,
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['alice', 'success', null],
            ['bob', 'unavailable', 'not_found'],
        ]);
    });

    it('preserves valid profile outcomes when one attributed dataset row is malformed', async () => {
        const { client } = mockClient([
            profileItem('alice'),
            { ...profileItem('bob'), private: 'false' },
        ]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(['alice', 'bob'], 2);

        expect(results.map(result => [
            result.outcome.requestedUsername,
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['alice', 'success', null],
            ['bob', 'failed', 'schema'],
        ]);
    });

    it('classifies an attributed public row without its declared posts as incomplete', async () => {
        const { client } = mockClient([
            profileItem('alice'),
            { ...profileItem('bob'), postsCount: 43, latestPosts: [] },
        ]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(['alice', 'bob'], 2);

        expect(results.map(result => [
            result.outcome.requestedUsername,
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['alice', 'success', null],
            ['bob', 'failed', 'incomplete'],
        ]);
    });

    it('attributes an Actor error row by its exact profile input URL without poisoning omissions', async () => {
        const privateSentinel = 'UPSTREAM_PRIVATE_ERROR_SENTINEL';
        const { client } = mockClient([
            profileItem('alice'),
            {
                inputUrl: 'https://www.instagram.com/bob/',
                url: 'https://www.instagram.com/bob/',
                error: privateSentinel,
                errorDescription: 'The upstream response was incomplete.',
                requestErrorMessages: ['Profile data was not returned.'],
            },
        ]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(['alice', 'bob', 'carol'], 3);

        expect(results.map(result => [
            result.outcome.requestedUsername,
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['alice', 'success', null],
            ['bob', 'failed', 'incomplete'],
            ['carol', 'failed', 'incomplete'],
        ]);
        expect(JSON.stringify(results)).not.toContain(privateSentinel);
        expect(JSON.stringify(results)).not.toContain('instagram.com/bob');
    });

    it('replays the observed 30-account boundary as 27 success and 3 incomplete', async () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const { client } = mockClient([
            ...usernames.slice(0, 27).map(profileItem),
            { ...profileItem(usernames[27]!), postsCount: 1, latestPosts: [] },
            {
                inputUrl: `https://www.instagram.com/${usernames[28]}/`,
                error: 'Failed to scrape this profile.',
            },
        ]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(usernames, 30);

        const counts = results.reduce<Record<string, number>>((summary, result) => {
            const key = result.outcome.status === 'success'
                ? 'success'
                : `${result.outcome.status}:${result.outcome.failureCategory}`;
            summary[key] = (summary[key] ?? 0) + 1;
            return summary;
        }, {});
        expect(counts).toEqual({ success: 27, 'failed:incomplete': 3 });
    });

    it('does not attribute an Actor error row to a username from another provider batch', async () => {
        const provider = makeApifyProvider({
            client: mockBatchedClient([[
                {
                    inputUrl: 'https://www.instagram.com/bob/',
                    error: 'Failed to scrape this profile.',
                },
            ], []]),
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        const results = await provider.getProfilesBatchOutcomes!(['alice', 'bob'], 1);

        expect(results.map(result => result.outcome.failureCategory)).toEqual([
            'schema',
            'schema',
        ]);
    });

    it.each([
        { label: 'profile row', row: profileItem('bob') },
        { label: 'explicit not-found row', row: { username: 'bob', statusCode: 404 } },
    ])('does not accept a $label from another provider batch', async ({ row }) => {
        const provider = makeApifyProvider({
            client: mockBatchedClient([[row], []]),
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        const results = await provider.getProfilesBatchOutcomes!(['alice', 'bob'], 1);

        expect(results.map(result => [
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['failed', 'schema'],
            ['failed', 'schema'],
        ]);
    });

    it.each([
        {
            label: 'non-Instagram input URL',
            row: {
                inputUrl: 'https://example.com/bob/',
                error: 'Failed to scrape this profile.',
            },
        },
        {
            label: 'missing explicit error evidence',
            row: {
                inputUrl: 'https://www.instagram.com/bob/',
                error: '   ',
                requestErrorMessages: [],
            },
        },
        {
            label: 'mismatched result URL',
            row: {
                inputUrl: 'https://www.instagram.com/bob/',
                url: 'https://www.instagram.com/carol/',
                error: 'Failed to scrape this profile.',
            },
        },
        {
            label: 'malformed username field',
            row: {
                username: null,
                inputUrl: 'https://www.instagram.com/bob/',
                error: 'Failed to scrape this profile.',
            },
        },
        {
            label: 'non-canonical profile path',
            row: {
                inputUrl: 'https://www.instagram.com/bob//',
                error: 'Failed to scrape this profile.',
            },
        },
    ])('keeps an unsafe Actor error row fail-closed: $label', async ({ row }) => {
        const { client } = mockClient([profileItem('alice'), row]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(['alice', 'bob'], 2);

        expect(results.map(result => [
            result.outcome.requestedUsername,
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['alice', 'success', null],
            ['bob', 'failed', 'schema'],
        ]);
    });

    it('keeps a duplicate profile and attributed Actor error row fail-closed', async () => {
        const { client } = mockClient([
            profileItem('bob'),
            {
                inputUrl: 'https://www.instagram.com/bob/',
                error: 'Failed to scrape this profile.',
            },
        ]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(['bob', 'carol'], 2);

        expect(results.map(result => [
            result.outcome.requestedUsername,
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['bob', 'failed', 'schema'],
            ['carol', 'failed', 'schema'],
        ]);
    });

    it('keeps an attributed Actor error followed by explicit not-found fail-closed', async () => {
        const { client } = mockClient([
            {
                inputUrl: 'https://www.instagram.com/bob/',
                error: 'Failed to scrape this profile.',
            },
            { username: 'bob', statusCode: 404 },
        ]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(['bob', 'carol'], 2);

        expect(results.map(result => [
            result.outcome.requestedUsername,
            result.outcome.status,
            result.outcome.failureCategory,
        ])).toEqual([
            ['bob', 'failed', 'schema'],
            ['carol', 'failed', 'schema'],
        ]);
    });

    it('classifies mass profile omissions as incomplete instead of account-not-found', async () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const { client } = mockClient([profileItem('user0')]);
        const provider = makeApifyProvider({ client, env: {} });

        const results = await provider.getProfilesBatchOutcomes!(usernames, 30);

        expect(results[0]).toMatchObject({
            outcome: { requestedUsername: 'user0', status: 'success' },
        });
        expect(results.slice(1).every(result => (
            result.outcome.status === 'failed'
            && result.outcome.failureCategory === 'incomplete'
        ))).toBe(true);
    });

    it('settles a durable outcome omission as failed incomplete after a succeeded Actor Dataset read', async () => {
        const { client, call, listItems } = mockClient([profileItem('alice')]);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfilesBatchOutcomes!(['alice', 'bob'], 2, {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify',
            actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'primary',
            maxChargeUsd: 0.0052,
            recordUsage: vi.fn(),
        })).resolves.toMatchObject([
            { outcome: { requestedUsername: 'alice', status: 'success' } },
            {
                outcome: {
                    requestedUsername: 'bob',
                    status: 'failed',
                    failureCategory: 'incomplete',
                },
            },
        ]);

        expect(call).not.toHaveBeenCalled();
        expect(client.run).toHaveBeenCalledWith('StoredRun12345678');
        expect(listItems).toHaveBeenCalledOnce();
    });

    it('keeps a durable one-account omission open for exact-run retry', async () => {
        const { client } = mockClient([]);
        const provider = makeApifyProvider({
            client,
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        await expect(provider.getProfilesBatch!(['unavailable'], 1, {
            onRunStarted: vi.fn(),
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');
    });

    it('keeps a durable profile batch with multiple omissions open for exact-run retry', async () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const { client } = mockClient(usernames.slice(0, 28).map(profileItem));
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfilesBatch!(usernames, 30, {
            onRunStarted: vi.fn(),
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');
    });

    it('still rejects malformed rows in a durable partial profile result', async () => {
        const { client } = mockClient([{ username: 'alice' }]);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfilesBatch!(['alice', 'unavailable'], 2, {
            onRunStarted: vi.fn(),
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCHEMA');
    });

    it('rereads a preliminary profile dataset without rerunning the paid actor', async () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `user${index}`);
        const items = usernames.slice(0, 29).map(profileItem);
        const { client, call } = mockClient(items);
        const listItems = vi.fn()
            .mockResolvedValueOnce({
                items: items.slice(0, 17),
                total: 29,
                offset: 0,
                count: 17,
                limit: 31,
            })
            .mockResolvedValueOnce({
                items,
                total: 29,
                offset: 0,
                count: 29,
                limit: 31,
            });
        vi.mocked(client.dataset).mockReturnValue(
            { listItems } as unknown as ReturnType<typeof client.dataset>
        );
        const provider = makeApifyProvider({
            client,
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        await expect(provider.getProfilesBatch!(usernames, 30)).rejects.toThrow('INCOMPLETE');
        expect(call).toHaveBeenCalledTimes(1);
        expect(listItems).toHaveBeenCalledTimes(2);
    });

    it('rereads a preliminary empty profile dataset before accepting it', async () => {
        const item = profileItem('alice');
        const { client, call } = mockClient([item]);
        const listItems = vi.fn()
            .mockResolvedValueOnce({ items: [], total: 0, offset: 0, count: 0, limit: 2 })
            .mockResolvedValueOnce({ items: [item], total: 1, offset: 0, count: 1, limit: 2 });
        vi.mocked(client.dataset).mockReturnValue(
            { listItems } as unknown as ReturnType<typeof client.dataset>
        );
        const provider = makeApifyProvider({
            client,
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        await expect(provider.getProfile!('alice')).resolves.toMatchObject({ username: 'alice' });
        expect(call).toHaveBeenCalledTimes(1);
        expect(listItems).toHaveBeenCalledTimes(2);
    });

    it('does not swallow failed profile actor runs', async () => {
        const { client } = mockClient([], 'FAILED');
        const provider = makeApifyProvider({ client, env: {} });
        await expect(provider.getProfilesBatch!(['alice'], 1)).rejects.toThrow('status=FAILED');
    });

    it('fails closed on an ambiguous Actor start without exposing the response', async () => {
        const { client, call } = mockClient([relationshipItem('alice')]);
        const ordering: string[] = [];
        const onBeforeRunStart = vi.fn(async () => {
            ordering.push('before');
        });
        const onRunStartAmbiguous = vi.fn(async () => {
            ordering.push('ambiguous');
        });
        const onRunStartRejected = vi.fn();
        call.mockImplementationOnce(async () => {
            ordering.push('actor');
            throw Object.assign(new Error('secret response'), {
                statusCode: 429,
                response: { headers: { authorization: 'Bearer secret' } },
            });
        });

        await expect(makeApifyProvider({ client, env: {} }).getFollowers!('target', 1, {
            onBeforeRunStart,
            onRunStartAmbiguous,
            onRunStartRejected,
            recordUsage: vi.fn(),
        }))
            .rejects.toThrow('SCRAPING_AMBIGUOUS_START_ERROR');
        expect(ordering).toEqual(['before', 'actor', 'ambiguous']);
        expect(onRunStartRejected).not.toHaveBeenCalled();
    });

    it('serializes actor runs when shared concurrency is explicitly one', async () => {
        let releaseFirst!: () => void;
        const start = vi.fn()
            .mockResolvedValueOnce({ id: 'FirstRun12345678' })
            .mockResolvedValueOnce({ id: 'SecondRun1234567' });
        const waitForFinish = vi.fn()
            .mockImplementationOnce(() => new Promise((resolve) => {
                releaseFirst = () => resolve({ status: 'SUCCEEDED', defaultDatasetId: 'first' });
            }))
            .mockResolvedValueOnce({ status: 'SUCCEEDED', defaultDatasetId: 'second' });
        const listItems = vi.fn()
            .mockResolvedValueOnce({
                items: [relationshipItem('alice')],
                total: 1,
                offset: 0,
                count: 1,
                limit: 1,
            })
            .mockResolvedValueOnce({
                items: [relationshipItem('bob', { type: 'Followings' })],
                total: 1,
                offset: 0,
                count: 1,
                limit: 1,
            });
        const client = {
            actor: vi.fn(() => ({ start })),
            run: vi.fn(() => ({ waitForFinish, abort: vi.fn() })),
            dataset: vi.fn(() => ({ listItems })),
        } as unknown as ApifyClientLike;
        const provider = makeApifyProvider({
            client,
            env: {
                APIFY_ACTOR_CONCURRENCY: '1',
                APIFY_DATASET_RETRY_BASE_DELAY_MS: '0',
            },
        });

        const followers = provider.getFollowers!('target', 1);
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
        const following = provider.getFollowing!('target', 1);
        await Promise.resolve();
        expect(start).toHaveBeenCalledTimes(1);

        releaseFirst();
        await expect(Promise.all([followers, following])).resolves.toMatchObject([
            [{ username: 'alice' }],
            [{ username: 'bob' }],
        ]);
        expect(start).toHaveBeenCalledTimes(2);
    });

    it('cancels a queued unreserved relationship run before usage, reservation, or Actor start', async () => {
        let releaseFirst!: () => void;
        const start = vi.fn().mockResolvedValue({ id: 'FirstRun12345678' });
        const waitForFinish = vi.fn()
            .mockImplementationOnce(() => new Promise((resolve) => {
                releaseFirst = () => resolve({ status: 'SUCCEEDED', defaultDatasetId: 'dataset' });
            }))
            .mockResolvedValueOnce({ status: 'SUCCEEDED', defaultDatasetId: 'dataset' });
        const listItems = vi.fn().mockResolvedValue({
            items: [relationshipItem('alice')],
            total: 1,
            offset: 0,
            count: 1,
            limit: 1,
        });
        const client = {
            actor: vi.fn(() => ({ start })),
            run: vi.fn(() => ({ waitForFinish, abort: vi.fn() })),
            dataset: vi.fn(() => ({ listItems })),
        } as unknown as ApifyClientLike;
        const provider = makeApifyProvider({
            client,
            env: {
                APIFY_ACTOR_CONCURRENCY: '1',
                APIFY_DATASET_RETRY_BASE_DELAY_MS: '0',
            },
        });
        const controller = new AbortController();
        const recordQueuedUsage = vi.fn();
        const onBeforeQueuedStart = vi.fn();
        const onQueuedCostStart = vi.fn();
        const onQueuedCostFinished = vi.fn();

        const active = provider.getFollowers!('target', 1);
        await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
        const queued = provider.getFollowing!('target', 1, {
            startCancellationSignal: controller.signal,
            onBeforeRunStart: onBeforeQueuedStart,
            onCostRunStarted: onQueuedCostStart,
            onCostRunFinished: onQueuedCostFinished,
            recordUsage: recordQueuedUsage,
        });
        const queuedRejection = expect(queued).rejects.toThrow(
            'SCRAPING_QUEUED_START_CANCELLED'
        );

        controller.abort();
        releaseFirst();

        await expect(active).resolves.toHaveLength(1);
        await queuedRejection;
        expect(start).toHaveBeenCalledOnce();
        expect(recordQueuedUsage).not.toHaveBeenCalled();
        expect(onBeforeQueuedStart).not.toHaveBeenCalled();
        expect(onQueuedCostStart).not.toHaveBeenCalled();
        expect(onQueuedCostFinished).not.toHaveBeenCalled();
    });

    it('resumes a checkpointed relationship run despite queued-start cancellation', async () => {
        const { client, call } = mockClient([relationshipItem('alice')]);
        const provider = makeApifyProvider({ client, env: {} });
        const controller = new AbortController();
        controller.abort();

        await expect(provider.getFollowers!('target', 1, {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify',
            actorId: APIFY_RELATIONSHIP_ACTOR_ID,
            credentialSlot: 'primary',
            maxChargeUsd: 0.1,
            startCancellationSignal: controller.signal,
            recordUsage: vi.fn(),
        })).resolves.toHaveLength(1);

        expect(call).not.toHaveBeenCalled();
        expect(client.run).toHaveBeenCalledWith('StoredRun12345678');
    });

    it('rereads a page after a transient pagination-metadata mismatch without double cost', async () => {
        const { client } = mockClient([relationshipItem('alice')]);
        const listItems = vi.fn()
            .mockResolvedValueOnce({
                items: [relationshipItem('alice')],
                total: 1,
                offset: 0,
                count: 0,
                limit: 1,
            })
            .mockResolvedValueOnce({
                items: [relationshipItem('alice')],
                total: 1,
                offset: 0,
                count: 1,
                limit: 1,
            });
        vi.mocked(client.dataset).mockReturnValue(
            { listItems } as unknown as ReturnType<typeof client.dataset>
        );
        let estimatedCost = 0;
        const provider = makeApifyProvider({
            client,
            env: {
                APIFY_DATASET_READ_RETRIES: '2',
                APIFY_DATASET_RETRY_BASE_DELAY_MS: '0',
            },
        });

        await expect(provider.getFollowers!('target', 1, {
            recordUsage(delta) {
                estimatedCost += delta.estimated_cost_usd ?? 0;
            },
        })).resolves.toHaveLength(1);
        expect(listItems).toHaveBeenCalledTimes(2);
        expect(estimatedCost).toBe(0.00085);
    });

    it('waits for the completed actor dataset to settle without rerunning the actor', async () => {
        const { client, call } = mockClient([relationshipItem('alice')]);
        const unsettledPage = {
            items: [relationshipItem('alice')],
            total: 0,
            offset: 0,
            count: 1,
            limit: 1,
        };
        const listItems = vi.fn()
            .mockResolvedValueOnce(unsettledPage)
            .mockResolvedValueOnce(unsettledPage)
            .mockResolvedValueOnce(unsettledPage)
            .mockResolvedValueOnce(unsettledPage)
            .mockResolvedValueOnce({
                items: [relationshipItem('alice')],
                total: 1,
                offset: 0,
                count: 1,
                limit: 1,
            });
        vi.mocked(client.dataset).mockReturnValue(
            { listItems } as unknown as ReturnType<typeof client.dataset>
        );
        const provider = makeApifyProvider({
            client,
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        await expect(provider.getFollowers!('target', 1)).resolves.toHaveLength(1);
        expect(call).toHaveBeenCalledTimes(1);
        expect(listItems).toHaveBeenCalledTimes(5);
    });

    it('rereads an initially empty completed dataset until rows settle', async () => {
        const { client, call } = mockClient([relationshipItem('alice')]);
        const emptyPage = {
            items: [],
            total: 0,
            offset: 0,
            count: 0,
            limit: 25,
        };
        const listItems = vi.fn()
            .mockResolvedValueOnce(emptyPage)
            .mockResolvedValueOnce(emptyPage)
            .mockResolvedValueOnce(emptyPage)
            .mockResolvedValueOnce(emptyPage)
            .mockResolvedValueOnce({
                items: [relationshipItem('alice')],
                total: 1,
                offset: 0,
                count: 1,
                limit: 25,
            });
        vi.mocked(client.dataset).mockReturnValue(
            { listItems } as unknown as ReturnType<typeof client.dataset>
        );
        const provider = makeApifyProvider({
            client,
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        await expect(provider.getFollowers!('target', 1)).resolves.toMatchObject([
            { username: 'alice' },
        ]);
        expect(call).toHaveBeenCalledTimes(1);
        expect(listItems).toHaveBeenCalledTimes(5);
    });

    it('preserves a legitimate empty dataset after bounded settlement reads', async () => {
        const { client, call } = mockClient([]);
        const provider = makeApifyProvider({
            client,
            env: {
                APIFY_DATASET_READ_RETRIES: '2',
                APIFY_DATASET_RETRY_BASE_DELAY_MS: '0',
            },
        });

        await expect(provider.getFollowers!('target', 1)).resolves.toEqual([]);
        expect(call).toHaveBeenCalledTimes(1);
        expect(client.dataset('dataset').listItems).toHaveBeenCalledTimes(3);
    });

    it('retries dataset transport reads without rerunning the paid actor', async () => {
        const { client, call } = mockClient([relationshipItem('alice')]);
        const listItems = vi.fn()
            .mockRejectedValueOnce(new Error('temporary transport failure'))
            .mockRejectedValueOnce(new Error('temporary transport failure'))
            .mockResolvedValueOnce({
                items: [relationshipItem('alice')],
                total: 1,
                offset: 0,
                count: 1,
                limit: 1,
            });
        vi.mocked(client.dataset).mockReturnValue(
            { listItems } as unknown as ReturnType<typeof client.dataset>
        );
        const provider = makeApifyProvider({
            client,
            env: { APIFY_DATASET_RETRY_BASE_DELAY_MS: '0' },
        });

        await expect(provider.getFollowers!('target', 1)).resolves.toHaveLength(1);
        expect(call).toHaveBeenCalledTimes(1);
        expect(listItems).toHaveBeenCalledTimes(3);

        const exhausted = mockClient([relationshipItem('alice')]);
        const failedRead = vi.fn().mockRejectedValue(new Error('transport failure'));
        vi.mocked(exhausted.client.dataset).mockReturnValue(
            { listItems: failedRead } as unknown as ReturnType<typeof exhausted.client.dataset>
        );
        await expect(makeApifyProvider({
            client: exhausted.client,
            env: { APIFY_DATASET_READ_RETRIES: '0' },
        }).getFollowers!('target', 1)).rejects.toThrow('APIFY_DATASET_TRANSPORT_EXHAUSTED');
        expect(exhausted.call).toHaveBeenCalledTimes(1);
    });

    it('surfaces exhausted relationship dataset transport as retryable only for a checkpointed run', async () => {
        const exhausted = mockClient([relationshipItem('alice')]);
        const failedRead = vi.fn().mockRejectedValue(new Error('transport failure'));
        vi.mocked(exhausted.client.dataset).mockReturnValue(
            { listItems: failedRead } as unknown as ReturnType<typeof exhausted.client.dataset>
        );
        const provider = makeApifyProvider({
            client: exhausted.client,
            env: { APIFY_DATASET_READ_RETRIES: '0' },
        });

        await expect(provider.getFollowers!('target', 1, {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify',
            actorId: APIFY_RELATIONSHIP_ACTOR_ID,
            credentialSlot: 'primary',
            maxChargeUsd: 0.1,
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_DATASET_TRANSIENT_ERROR');
        expect(exhausted.call).not.toHaveBeenCalled();
    });

    it('attributes profile spend per delivered dataset item', async () => {
        const { client, call } = mockClient([profileItem('target')]);
        const provider = makeApifyProvider({ client, env: {} });
        let estimatedCost = 0;

        await expect(provider.getProfile!('target', {
            recordUsage(delta) {
                estimatedCost += delta.estimated_cost_usd ?? 0;
            },
        })).resolves.toMatchObject({ username: 'target' });
        expect(estimatedCost).toBe(0.0026);
        expect(call).toHaveBeenCalledWith(
            { usernames: ['target'] },
            expect.objectContaining({
                timeout: 300,
                maxItems: 2,
                maxTotalChargeUsd: 0.0026,
                restartOnError: false,
            })
        );
    });

    it('keeps one-item billing while leaving one platform item of termination headroom', async () => {
        const { client, call, waitForFinish } = mockClient([{
            ...profileItem('target'),
            postsCount: 20,
            latestPosts: [{ malformed: 'ignored by summary' }],
        }]);
        const provider = makeApifyProvider({ client, env: {} });
        const onBeforeRunStart = vi.fn().mockResolvedValue(undefined);
        const onRunStarted = vi.fn().mockResolvedValue(undefined);

        await expect(provider.getProfileSummary!('target', {
            credentialSlot: 'quinary',
            maxChargeUsd: APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD,
            onBeforeRunStart,
            onRunStarted,
            recordUsage: vi.fn(),
        })).resolves.toMatchObject({
            username: 'target',
            postsCount: 20,
        });

        expect(client.actor).toHaveBeenCalledWith(APIFY_PROFILE_ACTOR_ID);
        expect(call).toHaveBeenCalledWith(
            { usernames: ['target'] },
            expect.objectContaining({
                maxItems: 2,
                maxTotalChargeUsd: 0.003,
                restartOnError: false,
            })
        );
        expect(waitForFinish).toHaveBeenCalledWith({ waitSecs: 75 });
        expect(onBeforeRunStart).toHaveBeenCalledWith(expect.objectContaining({
            actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary',
            maxChargeUsd: APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD,
        }));
    });

    it('passes the reserved B-lite cap to the full-profile Actor with the same input', async () => {
        const { client, call } = mockClient([profileItem('target')]);
        const provider = makeApifyProvider({ client, env: {} });
        const onBeforeRunStart = vi.fn();
        const onRunStarted = vi.fn();

        await expect(provider.getProfile!('target', {
            credentialSlot: 'quinary',
            maxChargeUsd: 0.003,
            onBeforeRunStart,
            onRunStarted,
            recordUsage: vi.fn(),
        })).resolves.toMatchObject({ username: 'target' });
        expect(call).toHaveBeenCalledExactlyOnceWith(
            { usernames: ['target'] },
            expect.objectContaining({ maxItems: 2, maxTotalChargeUsd: 0.003 }),
        );
        expect(onBeforeRunStart).toHaveBeenCalledWith(expect.objectContaining({ maxChargeUsd: 0.003 }));
    });

    it('reads an existing B-lite run from the summary path at its original cap', async () => {
        const { client, call } = mockClient([profileItem('target')]);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfileSummary!('target', {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify',
            actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary',
            maxChargeUsd: 0.003,
            recordUsage: vi.fn(),
        })).resolves.toMatchObject({ username: 'target' });
        expect(call).not.toHaveBeenCalled();
    });

    it('preserves queued-start cancellation before a new profile Actor reservation', async () => {
        const { client, call, waitForFinish } = mockClient([profileItem('target')]);
        const provider = makeApifyProvider({ client, env: {} });
        const controller = new AbortController();
        const recordUsage = vi.fn();
        const onBeforeRunStart = vi.fn();
        controller.abort();

        await expect(provider.getProfile!('target', {
            startCancellationSignal: controller.signal,
            onBeforeRunStart,
            recordUsage,
        })).rejects.toThrow('SCRAPING_QUEUED_START_CANCELLED');

        expect(recordUsage).not.toHaveBeenCalled();
        expect(onBeforeRunStart).not.toHaveBeenCalled();
        expect(call).not.toHaveBeenCalled();
        expect(waitForFinish).not.toHaveBeenCalled();
    });

    it('keeps a running summary retryable and resumes without another Actor start', async () => {
        const { client, call, waitForFinish } = mockClient([profileItem('target')], 'RUNNING');
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfileSummary!('target', {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify',
            actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary',
            maxChargeUsd: 0.0026,
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');

        expect(call).not.toHaveBeenCalled();
        expect(waitForFinish).toHaveBeenCalledWith({ waitSecs: 75 });
    });

    it('uses an attributed ID and real counts for ordinary eligibility when the post total is absent', async () => {
        const item = {
            ...profileItem('target'), id: '123456789', postsCount: undefined,
            inputUrl: 'https://www.instagram.com/target/',
        };
        const { client, call } = mockClient([item]);
        const provider = makeApifyProvider({ client, env: {} });
        const context = {
            resumeRunId: 'StoredRun12345678', logicalProvider: 'apify', actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary', maxChargeUsd: 0.003, recordUsage: vi.fn(),
        } as const;

        const summary = await provider.getOrdinaryPreflightProfile('target', context);
        expect(summary).toMatchObject({
            username: 'target', followersCount: item.followersCount,
            followingCount: item.followsCount, isPrivate: item.private,
        });
        expect(summary).not.toHaveProperty('postsCount');
        expect(summary).not.toHaveProperty('latestPosts');
        await expect(provider.getOrdinaryPreflightProfile('target', { ...context, preflightPreview: true }))
            .resolves.toEqual(summary);
        await expect(provider.getProfile!('target', context)).rejects.toThrow('SCRAPING_SCHEMA_ERROR');
        await expect(provider.getProfileSummary!('target', context)).rejects.toThrow('SCRAPING_SCHEMA_ERROR');
        expect(call).not.toHaveBeenCalled();

        for (const invalid of [
            { id: undefined }, { id: 'invalid' }, { username: 'different' },
            { inputUrl: 'https://www.instagram.com/different/' },
            { private: undefined }, { followsCount: -1 }, { postsCount: null }, { error: 'no_items' },
        ]) {
            const other = mockClient([{ ...item, ...invalid }]);
            await expect(makeApifyProvider({ client: other.client, env: {} })
                .getOrdinaryPreflightProfile('target', context)).rejects.toThrow('SCRAPING_SCHEMA_ERROR');
            expect(other.call).not.toHaveBeenCalled();
        }
    });

    it('retains validated recent posts when one ordinary preview post is malformed', async () => {
        const valid = {
            id: '123456789', shortCode: 'valid', type: 'Image',
            displayUrl: 'https://example.test/cover.jpg', timestamp: '2026-12-01T12:00:00Z',
        };
        const { client, call } = mockClient([{
            ...profileItem('target'), postsCount: 2,
            latestPosts: [{ ...valid, shortCode: 'bad', type: 'Sidecar' }, valid],
        }]);
        const provider = makeApifyProvider({ client, env: {} });
        const context = {
            resumeRunId: 'StoredRun12345678', logicalProvider: 'apify', actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary', maxChargeUsd: 0.003, recordUsage: vi.fn(),
            preflightPreview: true,
        } as const;

        await expect(provider.getOrdinaryPreflightProfile('target', context)).resolves.toMatchObject({
            postsCount: 2, latestPosts: [{ shortCode: 'valid' }],
        });
        await expect(provider.getProfile!('target', { ...context, preflightPreview: undefined }))
            .rejects.toThrow('childPosts');
        expect(call).not.toHaveBeenCalled();
    });

    it('starts the ordinary preview dataset read while the terminal receipt is being committed', async () => {
        const { client, listItems } = mockClient([profileItem('target')]);
        let commit!: () => void;
        const receipt = new Promise<void>(resolve => { commit = resolve; });
        const terminal = vi.fn(() => receipt);
        const provider = makeApifyProvider({ client, env: {} });
        const read = provider.getOrdinaryPreflightProfile('target', {
            resumeRunId: 'StoredRun12345678', logicalProvider: 'apify', actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary', maxChargeUsd: 0.003, recordUsage: vi.fn(),
            preflightPreview: true, onCostRunFinished: terminal,
        });
        let delivered = false;
        void read.then(() => { delivered = true; });
        try {
            await vi.waitFor(() => expect(terminal).toHaveBeenCalledOnce());
            expect(listItems).toHaveBeenCalledOnce();
            expect(delivered).toBe(false);
        } finally {
            commit();
            await read;
        }
        expect(listItems).toHaveBeenCalledOnce();
    });

    it('uses a verified summary when an ordinary preview carousel has no children', async () => {
        const row = {
            ...profileItem('target'),
            postsCount: 1,
            latestPosts: [{
                id: '123456789',
                shortCode: 'example',
                type: 'Sidecar',
                displayUrl: 'https://example.test/cover.jpg',
                timestamp: '2026-12-01T12:00:00Z',
            }],
        };
        const { client, call } = mockClient([row]);
        const provider = makeApifyProvider({ client, env: {} });
        const context = {
            resumeRunId: 'StoredRun12345678', logicalProvider: 'apify', actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary', maxChargeUsd: 0.003, recordUsage: vi.fn(),
            preflightPreview: true,
        } as const;

        const summary = await provider.getOrdinaryPreflightProfile('target', context);
        expect(summary).toMatchObject({
            username: 'target', followersCount: row.followersCount,
            followingCount: row.followsCount, isPrivate: row.private,
        });
        expect(summary).not.toHaveProperty('latestPosts');
        expect(summary).not.toHaveProperty('postsCount');
        await expect(provider.getProfile!('target', context)).rejects.toThrow('childPosts');
        await expect(provider.getOrdinaryPreflightProfile('another-target', context))
            .rejects.toThrow('username이 요청과 다릅니다');
        expect(call).not.toHaveBeenCalled();
    });

    it.each(['getProfile', 'getProfileSummary'] as const)(
        'treats an attributed no_items receipt in %s as incomplete without starting another run',
        async method => {
            const row = {
                inputUrl: 'https://www.instagram.com/target/',
                url: 'https://www.instagram.com/Target',
                error: 'no_items',
                errorDescription: 'No items returned',
                requestErrorMessages: [],
            };
            const { client, call } = mockClient([row]);
            const context = {
                resumeRunId: 'StoredRun12345678',
                logicalProvider: 'apify',
                actorId: APIFY_PROFILE_ACTOR_ID,
                credentialSlot: 'quinary',
                maxChargeUsd: 0.003,
                recordUsage: vi.fn(),
            } as const;
            await expect(makeApifyProvider({ client, env: {} })[method]!('target', context))
                .rejects.toEqual(new Error(APIFY_PROFILE_NO_ITEMS_ERROR));
            expect(call).not.toHaveBeenCalled();

            const other = mockClient([{ ...row, url: 'https://www.instagram.com/other/' }]);
            await expect(makeApifyProvider({ client: other.client, env: {} })[method]!('target', context))
                .rejects.toThrow('SCRAPING_SCHEMA_ERROR');
            expect(other.call).not.toHaveBeenCalled();
        },
    );

    it('accepts only explicit matching not-found evidence on a summary row', async () => {
        const missing = mockClient([{ username: 'target', statusCode: 404 }]);
        await expect(makeApifyProvider({ client: missing.client, env: {} })
            .getProfileSummary!('target')).resolves.toBeNull();

        const mismatch = mockClient([{ username: 'other', statusCode: 404 }]);
        await expect(makeApifyProvider({ client: mismatch.client, env: {} })
            .getProfileSummary!('target')).rejects.toThrow('username mismatch');
    });

    it('never converts an ambiguous empty summary dataset into target-not-found', async () => {
        const durable = mockClient([]);
        await expect(makeApifyProvider({
            client: durable.client,
            env: { APIFY_DATASET_READ_RETRIES: '0' },
        }).getProfileSummary!('target', {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify',
            actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary',
            maxChargeUsd: 0.0026,
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');

        const nonDurable = mockClient([]);
        await expect(makeApifyProvider({
            client: nonDurable.client,
            env: { APIFY_DATASET_READ_RETRIES: '0' },
        }).getProfileSummary!('target', {
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_INCOMPLETE_ERROR');
    });

    it('does not reserve or start a paid summary when the end-to-end deadline is too close', async () => {
        const { client, call, waitForFinish } = mockClient([profileItem('target')]);
        const onBeforeRunStart = vi.fn();

        await expect(makeApifyProvider({ client, env: {} }).getProfileSummary!('target', {
            credentialSlot: 'quinary',
            maxChargeUsd: 0.0026,
            invocationDeadlineAtMs: Date.now() + 19_000,
            onBeforeRunStart,
            onRunStarted: vi.fn(),
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');

        expect(onBeforeRunStart).not.toHaveBeenCalled();
        expect(call).not.toHaveBeenCalled();
        expect(waitForFinish).not.toHaveBeenCalled();
    });

    it('retries a running profile Actor by the same checkpointed run id without another start', async () => {
        const { client, call, waitForFinish } = mockClient([profileItem('target')]);
        waitForFinish
            .mockReset()
            .mockResolvedValueOnce({
                status: 'RUNNING',
                defaultDatasetId: 'dataset',
            })
            .mockResolvedValueOnce({
                status: 'SUCCEEDED',
                defaultDatasetId: 'dataset',
            });
        const provider = makeApifyProvider({ client, env: {} });
        const onRunStarted = vi.fn().mockResolvedValue(undefined);

        await expect(provider.getProfilesBatchOutcomes!(['target'], 1, {
            onBeforeRunStart: vi.fn().mockResolvedValue(undefined),
            onRunStarted,
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');
        expect(onRunStarted).toHaveBeenCalledWith('RunAbcd1234567890');

        await expect(provider.getProfilesBatchOutcomes!(['target'], 1, {
            resumeRunId: 'RunAbcd1234567890',
            logicalProvider: 'apify',
            credentialSlot: 'primary',
            maxChargeUsd: 0.0026,
            recordUsage: vi.fn(),
        })).resolves.toMatchObject([{
            outcome: { requestedUsername: 'target', status: 'success' },
        }]);

        expect(call).toHaveBeenCalledOnce();
        expect(client.run).toHaveBeenLastCalledWith('RunAbcd1234567890');
    });

    it('retries a profile dataset read through the same run instead of starting again', async () => {
        const { client, call, listItems } = mockClient([profileItem('target')]);
        listItems
            .mockReset()
            .mockRejectedValueOnce(new Error('dataset transport failed'))
            .mockResolvedValueOnce({
                items: [profileItem('target')],
                total: 1,
                offset: 0,
                count: 1,
                limit: 2,
            });
        const provider = makeApifyProvider({
            client,
            env: {
                APIFY_DATASET_READ_RETRIES: '0',
                APIFY_DATASET_RETRY_BASE_DELAY_MS: '0',
            },
        });

        await expect(provider.getProfilesBatchOutcomes!(['target'], 1, {
            onBeforeRunStart: vi.fn().mockResolvedValue(undefined),
            onRunStarted: vi.fn().mockResolvedValue(undefined),
            recordUsage: vi.fn(),
        })).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');

        await expect(provider.getProfilesBatchOutcomes!(['target'], 1, {
            resumeRunId: 'RunAbcd1234567890',
            logicalProvider: 'apify',
            credentialSlot: 'primary',
            maxChargeUsd: 0.0026,
            recordUsage: vi.fn(),
        })).resolves.toHaveLength(1);

        expect(call).toHaveBeenCalledOnce();
        expect(listItems).toHaveBeenCalledTimes(2);
    });

    it('settles an unexplained profile omission without reopening the paid run', async () => {
        const { client, call, listItems } = mockClient([]);
        listItems
            .mockReset()
            .mockResolvedValueOnce({
                items: [], total: 0, offset: 0, count: 0, limit: 2,
            });
        const provider = makeApifyProvider({
            client,
            env: {
                APIFY_DATASET_READ_RETRIES: '0',
                APIFY_DATASET_RETRY_BASE_DELAY_MS: '0',
            },
        });

        await expect(provider.getProfilesBatchOutcomes!(['target'], 1, {
            onBeforeRunStart: vi.fn().mockResolvedValue(undefined),
            onRunStarted: vi.fn().mockResolvedValue(undefined),
            recordUsage: vi.fn(),
        })).resolves.toMatchObject([{
            outcome: {
                requestedUsername: 'target',
                status: 'failed',
                failureCategory: 'incomplete',
            },
        }]);

        expect(call).toHaveBeenCalledOnce();
        expect(client.run).toHaveBeenCalledOnce();
        expect(client.run).toHaveBeenCalledWith('RunAbcd1234567890');
        expect(listItems).toHaveBeenCalledOnce();
    });

    it('keeps latest posts on the single-profile fallback path', async () => {
        const { client } = mockClient([{
            ...profileItem('target'),
            latestPosts: [{
                id: '1',
                shortCode: 'abcde',
                type: 'Image',
                displayUrl: 'https://example.com/post.jpg',
                timestamp: 1_767_225_600,
            }],
        }]);

        await expect(makeApifyProvider({ client, env: {} }).getProfile!('target'))
            .resolves.toMatchObject({
                latestPosts: [{
                    shortCode: 'abcde',
                    timestamp: '2026-01-01T00:00:00.000Z',
                }],
            });
    });

    it.each([
        { shape: 'empty', posts: [] },
        { shape: 'short', posts: [{
            id: '1',
            shortCode: 'abcde',
            type: 'Image',
            displayUrl: 'https://example.com/post.jpg',
            timestamp: 1_767_225_600,
        }] },
    ])('projects admission counts from the same succeeded dataset with $shape posts', async ({ posts }) => {
        const { client, call, listItems } = mockClient([{
            ...profileItem('target'),
            postsCount: 2,
            latestPosts: posts,
        }]);
        const provider = makeApifyProvider({ client, env: {} });
        const context = {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify' as const,
            actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary' as const,
            maxChargeUsd: APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD,
            recordUsage: vi.fn(),
        };

        const summary = await provider.getProfile('target', context, { allowIncompletePostsForAdmission: true });
        expect(summary).toMatchObject({ username: 'target', followersCount: 1, followingCount: 1, isPrivate: false });
        expect(summary).not.toHaveProperty('latestPosts');
        expect(call).not.toHaveBeenCalled();
        expect(listItems).toHaveBeenCalledOnce();
    });

    it.each([
        { failure: 'invalid profile counts', row: { followersCount: -1 } },
        { failure: 'invalid posts', row: { latestPosts: [{ type: 'unexpected' }] } },
        { failure: 'mismatched target', row: { username: 'different' } },
    ])('rejects $failure when rereading a succeeded run for admission', async ({ row }) => {
        const { client, call, listItems } = mockClient([{
            ...profileItem('target'),
            postsCount: 2,
            ...row,
        }]);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfile('target', {
            resumeRunId: 'StoredRun12345678',
            credentialSlot: 'quinary',
            maxChargeUsd: APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD,
            recordUsage: vi.fn(),
        }, { allowIncompletePostsForAdmission: true })).rejects.toThrow('SCRAPING_SCHEMA_ERROR');

        expect(call).not.toHaveBeenCalled();
        expect(listItems).toHaveBeenCalledOnce();
    });

    it('exports the full-profile wrapper without stripping latest posts', async () => {
        const expected: InstagramProfile = {
            username: 'target',
            followersCount: 1,
            followingCount: 1,
            postsCount: 1,
            isPrivate: false,
            isVerified: false,
            latestPosts: [{
                id: '1',
                shortCode: 'abcde',
                imageUrl: 'https://example.com/post.jpg',
                type: 'image' as const,
                hashtags: [],
                likesCount: 0,
                commentsCount: 0,
                timestamp: '2026-01-01T00:00:00.000Z',
                taggedUsers: [],
                mentionedUsers: [],
            }],
        };
        const getProfile = vi.fn().mockResolvedValueOnce(expected);
        const originalGetProfile = apifyProvider.getProfile;
        apifyProvider.getProfile = getProfile;
        const context = {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify' as const,
            actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary' as const,
            maxChargeUsd: APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD,
            recordUsage: vi.fn(),
        };

        try {
            await expect(getApifyProfile('target', context)).resolves.toEqual(expected);
            expect(getProfile).toHaveBeenCalledWith('target', context);
        } finally {
            apifyProvider.getProfile = originalGetProfile;
        }
    });

    it('maps latest posts while replaying a full-profile run without another Actor start', async () => {
        const { client, call } = mockClient([{
            ...profileItem('target'),
            postsCount: 1,
            latestPosts: [{
                id: '1',
                shortCode: 'abcde',
                type: 'Image',
                displayUrl: 'https://example.com/post.jpg',
                timestamp: 1_767_225_600,
            }],
        }]);

        await expect(makeApifyProvider({ client, env: {} }).getProfile!('target', {
            resumeRunId: 'StoredRun12345678',
            logicalProvider: 'apify',
            actorId: APIFY_PROFILE_ACTOR_ID,
            credentialSlot: 'quinary',
            maxChargeUsd: APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD,
            recordUsage: vi.fn(),
        })).resolves.toMatchObject({
            latestPosts: [{ shortCode: 'abcde' }],
        });
        expect(call).not.toHaveBeenCalled();
        expect(client.run).toHaveBeenCalledWith('StoredRun12345678');
    });

    it('checks a fresh preflight reservation after admission and before issuing the Actor POST', async () => {
        const { client, call } = mockClient([profileItem('target')]);
        const order: string[] = [];
        const error = new AnalysisProviderAdmissionCapacityPendingError();
        await expect(makeApifyProvider({ client, env: {} }).getProfile!('target', {
            recordUsage: vi.fn(),
            onBeforeRunStart: async () => { order.push('admitted'); },
            checkFreshStartWindow: async () => { order.push('deferred'); throw error; },
        })).rejects.toBe(error);
        expect(order).toEqual(['admitted', 'deferred']);
        expect(call).not.toHaveBeenCalled();
    });

    it('rejects a public profile whose recent-post snapshot is shorter than min(postsCount, 8)', async () => {
        const { client } = mockClient([{
            ...profileItem('target'),
            postsCount: 9,
            latestPosts: Array.from({ length: 7 }, (_, index) => ({
                id: String(index + 1),
                shortCode: `post${index + 1}`,
                type: 'Image',
                displayUrl: `https://example.com/post-${index + 1}.jpg`,
                timestamp: 1_767_225_600 - index,
            })),
        }]);

        await expect(makeApifyProvider({ client, env: {} }).getProfile!('target'))
            .rejects.toThrow('SCRAPING_INCOMPLETE_ERROR');
        await expect(makeApifyProvider({ client, env: {} }).getProfile!('target', {
            preflightPreview: true, recordUsage: vi.fn(),
        })).resolves.toMatchObject({ username: 'target', postsCount: 9, latestPosts: expect.any(Array) });

    });

    it('proves documented Apify carousel completeness and exposes safety contact frames', async () => {
        const { client } = mockClient([{
            ...profileItem('target'),
            latestPosts: [{
                id: 'sidecar-1',
                shortCode: 'sidecar',
                type: 'Sidecar',
                displayUrl: 'https://example.com/sidecar-cover.jpg',
                timestamp: '2026-01-01T00:00:00.000Z',
                mentions: ['Provider.User', 'TARGET.USER'],
                images: [
                    'https://example.com/child-1.jpg',
                    'https://example.com/child-2.jpg',
                    'https://example.com/child-3.jpg',
                    'https://example.com/child-4.jpg',
                ],
                childPosts: [
                    {
                        id: 'child-1',
                        type: 'Image',
                        displayUrl: 'https://example.com/child-1.jpg',
                        caption: ' First slide with @target.user and plain.user ',
                    },
                    {
                        id: 'child-2',
                        type: 'Video',
                        displayUrl: 'https://example.com/child-2.jpg',
                        videoUrl: 'https://example.com/child-2.mp4',
                        caption: ' Second slide with @Slide.Two and @TARGET.USER ',
                    },
                    {
                        id: 'child-3',
                        type: 'Image',
                        displayUrl: 'https://example.com/child-3.jpg',
                        caption: ` Third slide with @${'a'.repeat(31)} `,
                    },
                    {
                        id: 'child-4',
                        type: 'Image',
                        displayUrl: 'https://example.com/child-4.jpg',
                        caption: null,
                    },
                ],
            }],
        }]);

        const profile = await makeApifyProvider({ client, env: {} }).getProfile!('target');
        if (!profile) throw new Error('expected Apify profile fixture');
        const [post] = profile.latestPosts!;

        expect(post).toMatchObject({
            type: 'carousel',
            imageUrl: 'https://example.com/sidecar-cover.jpg',
            declaredMediaCount: 4,
            childrenComplete: true,
        });
        expect(post.mediaItems).toEqual([
            {
                id: 'child-1',
                type: 'image',
                caption: 'First slide with @target.user and plain.user',
                imageUrl: 'https://example.com/child-1.jpg',
            },
            {
                id: 'child-2',
                type: 'video',
                caption: 'Second slide with @Slide.Two and @TARGET.USER',
                thumbnailUrl: 'https://example.com/child-2.jpg',
                videoUrl: 'https://example.com/child-2.mp4',
            },
            {
                id: 'child-3',
                type: 'image',
                caption: `Third slide with @${'a'.repeat(31)}`,
                imageUrl: 'https://example.com/child-3.jpg',
            },
            {
                id: 'child-4',
                type: 'image',
                imageUrl: 'https://example.com/child-4.jpg',
            },
        ]);
        expect(post.mentionedUsers).toEqual([
            'provider.user',
            'target.user',
            'slide.two',
        ]);
        const selected = selectAnalysisMedia({
            posts: profile.latestPosts!.map(post => ({
                ...post,
                timestamp: post.timestamp ?? 0,
            })),
        });
        expect(selected.feed.media.map(media => media.mediaIndex)).toEqual([0, 2, 3]);
        expect(selected.partnerSafetyContactSheetCandidates.media).toMatchObject([
            { mediaIndex: 1, role: 'partner_safety_contact' },
        ]);
    });

    it('maps documented clips as reels and keeps their display thumbnail separate from video', async () => {
        const { client } = mockClient([{
            ...profileItem('target'),
            latestPosts: [{
                id: 'reel-1',
                shortCode: 'reel',
                type: 'Video',
                productType: 'clips',
                displayUrl: 'https://example.com/reel-thumb.jpg',
                videoUrl: 'https://example.com/reel.mp4',
            }],
        }]);

        await expect(makeApifyProvider({ client, env: {} }).getProfile!('target'))
            .resolves.toMatchObject({
                latestPosts: [{
                    type: 'reel',
                    imageUrl: 'https://example.com/reel-thumb.jpg',
                    thumbnailUrl: 'https://example.com/reel-thumb.jpg',
                    videoUrl: 'https://example.com/reel.mp4',
                }],
            });
    });

    it.each([
        {
            label: 'carousel without childPosts',
            post: {
                id: '1',
                shortCode: 'abc',
                type: 'Sidecar',
                displayUrl: 'https://example.com/p.jpg',
            },
        },
        {
            label: 'childPosts on a non-carousel post',
            post: {
                id: '1',
                shortCode: 'abc',
                type: 'Image',
                displayUrl: 'https://example.com/p.jpg',
                childPosts: [
                    { id: '1', type: 'Image', displayUrl: 'https://example.com/one.jpg' },
                ],
            },
        },
        {
            label: 'raw video as display image',
            post: {
                id: '1',
                shortCode: 'abc',
                type: 'Video',
                displayUrl: 'https://example.com/raw.mp4?token=test',
                videoUrl: 'https://example.com/raw.mp4?token=test',
            },
        },
        {
            label: 'image with video URL',
            post: {
                id: '1',
                shortCode: 'abc',
                type: 'Image',
                displayUrl: 'https://example.com/p.jpg',
                videoUrl: 'https://example.com/raw.mp4',
            },
        },
        {
            label: 'unknown post type',
            post: {
                id: '1',
                shortCode: 'abc',
                type: 'Unknown',
                displayUrl: 'https://example.com/p.jpg',
            },
        },
        {
            label: 'carousel image order mismatch',
            post: {
                id: '1',
                shortCode: 'abc',
                type: 'Sidecar',
                displayUrl: 'https://example.com/p.jpg',
                images: ['https://example.com/two.jpg'],
                childPosts: [
                    { id: '1', type: 'Image', displayUrl: 'https://example.com/one.jpg' },
                ],
            },
        },
        {
            label: 'opaque raw child video as display image',
            post: {
                id: '1',
                shortCode: 'abc',
                type: 'Sidecar',
                displayUrl: 'https://example.com/p.jpg',
                images: ['https://example.com/opaque-video'],
                childPosts: [{
                    id: '1',
                    type: 'Video',
                    displayUrl: 'https://example.com/opaque-video',
                    videoUrl: 'https://example.com/opaque-video',
                }],
            },
        },
    ])('fails closed for malformed or contradictory Apify media: $label', async ({ post }) => {
        const { client } = mockClient([{
            ...profileItem('target'),
            latestPosts: [post],
        }]);

        await expect(makeApifyProvider({ client, env: {} }).getProfile!('target'))
            .rejects.toThrow('SCRAPING_SCHEMA_ERROR');
    });

    it('rejects profile calls before startup when their platform charge cap would be exceeded', async () => {
        const { client, call } = mockClient([profileItem('target')]);
        const provider = makeApifyProvider({
            client,
            env: { APIFY_PROFILE_MAX_ESTIMATED_COST_USD_PER_OPERATION: '0.001' },
        });

        await expect(provider.getProfile!('target')).rejects.toThrow('SCRAPING_BUDGET_ERROR');
        expect(call).not.toHaveBeenCalled();
    });

    it('rejects malformed profile booleans, URLs, and latest-post rows', async () => {
        const badBoolean = mockClient([{ ...profileItem('target'), private: 'false' }]);
        await expect(makeApifyProvider({ client: badBoolean.client, env: {} }).getProfile!('target'))
            .rejects.toThrow('SCRAPING_SCHEMA_ERROR');

        const badUrl = mockClient([{ ...profileItem('target'), profilePicUrl: 'not-a-url' }]);
        await expect(makeApifyProvider({ client: badUrl.client, env: {} }).getProfile!('target'))
            .rejects.toThrow('SCRAPING_SCHEMA_ERROR');

        const badPost = mockClient([{
            ...profileItem('target'),
            latestPosts: [{ shortCode: 'abc', displayUrl: 'https://example.com/p.jpg' }],
        }]);
        await expect(makeApifyProvider({ client: badPost.client, env: {} })
            .getProfilesBatch!(['target'], 1)).rejects.toThrow('latestPosts');
    });

    it('preserves the optional HD profile image URL for downstream evidence selection', async () => {
        const provider = makeApifyProvider({
            client: mockClient([{
                ...profileItem('target'),
                profilePicUrl: 'https://cdn.example/profile-150.jpg',
                profilePicUrlHD: 'https://cdn.example/profile-320.jpg',
            }]).client,
            env: {},
        });

        await expect(provider.getProfilesBatch!(['target'], 1)).resolves.toMatchObject([{
            profilePicUrl: 'https://cdn.example/profile-150.jpg',
            profilePicUrlHD: 'https://cdn.example/profile-320.jpg',
        }]);
    });

    it('normalizes the documented -1 hidden engagement-count sentinel without losing visibility', async () => {
        const { client } = mockClient([{
            ...profileItem('target'),
            latestPosts: [{
                id: '1',
                shortCode: 'abc',
                type: 'Image',
                displayUrl: 'https://example.com/p.jpg',
                likesCount: -1,
                commentsCount: -1,
            }],
        }]);
        const provider = makeApifyProvider({ client, env: {} });

        await expect(provider.getProfilesBatch!(['target'], 1)).resolves.toMatchObject([{
            latestPosts: [{
                likesCount: 0,
                commentsCount: 0,
                likesCountHidden: true,
                commentsCountHidden: true,
            }],
        }]);
    });

    it('records item-based spend before rejecting malformed dataset metadata', async () => {
        const { client } = mockClient([relationshipItem('alice')]);
        const listItems = vi.fn().mockResolvedValue({
            items: [relationshipItem('alice')],
            total: Number.NaN,
            offset: 0,
            count: 1,
            limit: 1,
        });
        vi.mocked(client.dataset).mockReturnValue(
            { listItems } as unknown as ReturnType<typeof client.dataset>
        );
        let estimatedCost = 0;
        const provider = makeApifyProvider({
            client,
            env: { APIFY_DATASET_READ_RETRIES: '0' },
        });

        await expect(provider.getFollowers!('target', 1, {
            recordUsage(delta) {
                estimatedCost += delta.estimated_cost_usd ?? 0;
            },
        })).rejects.toThrow('dataset total');
        expect(estimatedCost).toBe(0.00085);
    });
});
