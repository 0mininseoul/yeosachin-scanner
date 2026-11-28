import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalysisProviderAdmissionCapacityPendingError } from '@/lib/services/analysis/provider-admission-store';

const observabilityMocks = vi.hoisted(() => ({ emit: vi.fn() }));

vi.mock('@/lib/observability/server', () => ({
    operationalLogger: { emit: observabilityMocks.emit },
    MAX_BATCH_EXCEPTION_EVENTS: 25,
}));

import fixture from '../../../../lib/services/instagram/providers/selfhosted/__fixtures__/web-profile-info.json';
import { makeSelfHostedProvider } from '../../../../lib/services/instagram/providers/selfhosted';
import { APIFY_PROVIDER_QUOTA_ERROR_CODE } from '../../../../lib/services/instagram/providers/apify-relationship';
import type {
    ProfileAttemptResult,
    ProviderCallContext,
    ScraperProvider,
} from '../../../../lib/services/instagram/providers/types';
import {
    failedProfileAttempt,
    successfulProfileAttempt,
} from '../../../../lib/services/instagram/providers/profile-attempt';
import {
    __resetProvidersForTest,
    __setProvidersForTest,
    getProfilesBatchV2,
    type ProfilesBatchV2AttemptSnapshot,
} from '../../../../lib/services/instagram/scraper';
import type { InstagramProfile } from '@/lib/types/instagram';

const fixtureUser = (fixture as { data: { user: Record<string, unknown> } }).data.user;

function rawUser(username: string): Record<string, unknown> {
    const timeline = fixtureUser.edge_owner_to_timeline_media as {
        count: number;
        edges: unknown[];
    };
    return {
        ...fixtureUser,
        username,
        edge_owner_to_timeline_media: {
            ...timeline,
            count: timeline.edges.length,
        },
    };
}

function profile(username: string): InstagramProfile {
    return {
        username,
        followersCount: 0,
        followingCount: 0,
        postsCount: 0,
        isPrivate: false,
        isVerified: false,
    };
}

function provider(overrides: Partial<ScraperProvider>): ScraperProvider {
    return { name: 'selfhosted', ...overrides } as ScraperProvider;
}

function durablePaidStart() {
    return {
        onBeforeRunStart: vi.fn(),
        onRunStarted: vi.fn(),
    };
}

afterEach(() => {
    __resetProvidersForTest();
    observabilityMocks.emit.mockReset();
});

describe('getProfilesBatchV2', () => {
    it('uses one direct Apify profile attempt for the trusted fresh path without calling selfhosted or cache', async () => {
        const selfhosted = vi.fn();
        const apify = vi.fn(async (usernames: string[]) => usernames.map(profile));
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatch: selfhosted,
            }),
            apify: provider({
                name: 'apify',
                paid: true,
                getProfilesBatch: apify,
            }),
        });

        const result = await getProfilesBatchV2(['alice', 'bob'], {
            freshApifyOnly: true,
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
        });

        expect(selfhosted).not.toHaveBeenCalled();
        expect(apify).toHaveBeenCalledWith(['alice', 'bob'], 2, expect.any(Object));
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatchObject({
            attempt: 'fresh_apify',
            source: 'apify',
            requestedUsernames: ['alice', 'bob'],
        });
        expect(result.primaryResults.every(item => item.outcome.source === 'apify')).toBe(true);
        expect(result.fallbackResults).toEqual([]);
    });

    it('retries a fresh Apify admission wait before persisting any profile outcomes', async () => {
        const pending = new AnalysisProviderAdmissionCapacityPendingError();
        const apify = vi.fn()
            .mockRejectedValueOnce(pending)
            .mockResolvedValueOnce([profile('alice')]);
        const persistAttemptOutcomes = vi.fn();
        __setProvidersForTest({}, {
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: apify }),
        });
        const options = {
            freshApifyOnly: true,
            providerRun: durablePaidStart(),
            persistAttemptOutcomes,
        };

        await expect(getProfilesBatchV2(['alice'], options)).rejects.toBe(pending);
        expect(persistAttemptOutcomes).not.toHaveBeenCalled();

        await expect(getProfilesBatchV2(['alice'], options)).resolves.toMatchObject({ profiles: [profile('alice')] });
        expect(apify).toHaveBeenCalledTimes(2);
        expect(persistAttemptOutcomes).toHaveBeenCalledOnce();
    });

    it('forwards definitive rejection and ambiguity callbacks to a direct Apify attempt', async () => {
        const onRunStartRejected = vi.fn();
        const onRunStartAmbiguous = vi.fn();
        const onProviderDatasetResolved = vi.fn();
        const apify = vi.fn(async (
            usernames: string[],
            _batchSize: number | undefined,
            context: ProviderCallContext | undefined,
        ) => {
            await context?.onRunStartRejected?.({
                logicalProvider: 'apify',
                actorId: 'apify/instagram-profile-scraper',
                credentialSlot: 'primary',
                maxChargeUsd: 0.0026,
                statusCode: 400,
                errorType: 'bad_request',
            });
            await context?.onRunStartAmbiguous?.({
                logicalProvider: 'apify',
                actorId: 'apify/instagram-profile-scraper',
                credentialSlot: 'primary',
                maxChargeUsd: 0.0026,
            });
            await context?.onProviderDatasetResolved?.('FreshDataset1234');
            return usernames.map(profile);
        });
        __setProvidersForTest({}, {
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: apify }),
        });

        await getProfilesBatchV2(['alice'], {
            freshApifyOnly: true,
            providerRun: {
                ...durablePaidStart(),
                onRunStartRejected,
                onRunStartAmbiguous,
                onProviderDatasetResolved,
            },
            persistAttemptOutcomes: async () => undefined,
        });

        expect(onRunStartRejected).toHaveBeenCalledOnce();
        expect(onRunStartAmbiguous).toHaveBeenCalledOnce();
        expect(onProviderDatasetResolved).toHaveBeenCalledWith('FreshDataset1234');
    });

    it('rejects an authenticated primary when an Apify fallback is requested', async () => {
        __setProvidersForTest({ SELFHOSTED_AUTH_ENABLED: 'true' }, {
            selfhosted_auth: provider({ name: 'selfhosted_auth', paid: false }),
            apify: provider({ name: 'apify', paid: true }),
        });

        await expect(getProfilesBatchV2(['alice'], {
            primaryProvider: 'selfhosted_auth',
            allowApifyFallback: true,
            selfHostedAuthIdentity: {
                operationKey: `target-profile:${'a'.repeat(64)}`,
                inputHash: 'b'.repeat(64),
            },
            persistAttemptOutcomes: async () => undefined,
        })).rejects.toThrow('selfhosted_auth profile collection cannot bind an Apify fallback');
    });

    it('uses authenticated profiles as the paid-route primary without binding Apify fallback', async () => {
        const primary = vi.fn(async (usernames: string[]) => usernames.map(username =>
            failedProfileAttempt({
                requestedUsername: username,
                source: 'selfhosted',
                error: new Error('authenticated profile unavailable'),
                requestCount: 1,
                latencyMs: 1,
            })
        ));
        const fallback = vi.fn();
        __setProvidersForTest({ SELFHOSTED_AUTH_ENABLED: 'true' }, {
            selfhosted_auth: provider({
                name: 'selfhosted_auth',
                paid: false,
                getProfilesBatchOutcomes: primary,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await getProfilesBatchV2(['alice'], {
            primaryProvider: 'selfhosted_auth',
            allowApifyFallback: false,
            selfHostedAuthIdentity: {
                operationKey: `target-profile:${'a'.repeat(64)}`,
                inputHash: 'b'.repeat(64),
            },
            persistAttemptOutcomes: async () => undefined,
        });

        expect(primary).toHaveBeenCalledWith(
            ['alice'],
            1,
            expect.objectContaining({
                selfHostedAuthIdentity: {
                    operationKey: `target-profile:${'a'.repeat(64)}`,
                    inputHash: 'b'.repeat(64),
                },
            })
        );
        expect(fallback).not.toHaveBeenCalled();
    });

    it('does not start the Apify profile fallback when a paid authenticated route disables it', async () => {
        const primary = vi.fn(async (usernames: string[]) => usernames.map(username =>
            failedProfileAttempt({
                requestedUsername: username,
                source: 'selfhosted',
                error: new Error('selfhosted unavailable'),
                requestCount: 1,
                latencyMs: 1,
            })
        ));
        const fallback = vi.fn(async () => [profile('alice')]);
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: primary,
            }),
            apify: provider({
                name: 'apify',
                paid: true,
                getProfilesBatch: fallback,
            }),
        });

        const result = await getProfilesBatchV2(['alice'], {
            allowApifyFallback: false,
            persistAttemptOutcomes: async () => undefined,
        });

        expect(primary).toHaveBeenCalledOnce();
        expect(fallback).not.toHaveBeenCalled();
        expect(result.fallbackResults).toEqual([]);
        expect(result.results[0]?.outcome.source).toBe('selfhosted');
    });

    it('preserves reject, null, and schema failures then sends only unresolved usernames once', async () => {
        const fetchUser = vi.fn(async (username: string) => {
            if (username === 'alice') return rawUser('alice');
            if (username === 'bob') throw new Error('connection exploded');
            if (username === 'carol') return null;
            return { ...rawUser('dave'), edge_followed_by: {} };
        });
        const fallback = vi.fn(async (
            usernames: string[],
            _batchSize: number | undefined,
            context: ProviderCallContext | undefined,
        ) => {
            const profiles = usernames
                .filter(username => username === 'bob' || username === 'dave')
                .map(profile);
            for (const item of profiles) await context?.onProfileResolved?.(item);
            return profiles;
        });
        __setProvidersForTest({}, {
            selfhosted: makeSelfHostedProvider({ fetchUser, concurrency: 1, retries: 0 }),
            apify: provider({
                name: 'apify',
                paid: true,
                getProfilesBatch: fallback,
            }),
        });
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        const onProfileResolved = vi.fn<(item: InstagramProfile) => Promise<void>>(
            async () => undefined
        );

        const result = await getProfilesBatchV2(
            ['Alice', 'Bob', 'Carol', 'Dave'],
            {
                providerRun: durablePaidStart(),
                onProfileResolved,
                persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
            }
        );

        expect(snapshots).toHaveLength(2);
        expect(snapshots[0].requestedUsernames).toEqual(['alice', 'bob', 'carol', 'dave']);
        expect(snapshots[0].results.map(item => [
            item.outcome.requestedUsername,
            item.outcome.status,
            item.outcome.failureCategory,
        ])).toEqual([
            ['alice', 'success', null],
            ['bob', 'failed', 'unknown'],
            ['carol', 'unavailable', 'empty_user'],
            ['dave', 'failed', 'schema'],
        ]);
        expect(result.frozenUnresolvedUsernames).toEqual(['bob', 'carol', 'dave']);
        expect(fallback).toHaveBeenCalledOnce();
        expect(fallback).toHaveBeenCalledWith(
            ['bob', 'carol', 'dave'],
            3,
            expect.objectContaining({ recordUsage: expect.any(Function) })
        );
        expect(onProfileResolved.mock.calls.map(([item]) => item.username))
            .toEqual(['alice', 'bob', 'dave']);
        expect(snapshots[1].results.map(item => [
            item.outcome.requestedUsername,
            item.outcome.status,
            item.outcome.failureCategory,
        ])).toEqual([
            ['bob', 'success', null],
            ['carol', 'failed', 'incomplete'],
            ['dave', 'success', null],
        ]);
        expect(result.results.map(item => [
            item.outcome.requestedUsername,
            item.outcome.status,
            item.outcome.source,
        ])).toEqual([
            ['alice', 'success', 'selfhosted'],
            ['bob', 'success', 'apify'],
            ['carol', 'failed', 'apify'],
            ['dave', 'success', 'apify'],
        ]);

        const emitted = observabilityMocks.emit.mock.calls.map(call => call[0]);
        expect(emitted.filter(event => event.event === 'scraper.fallback_selected'))
            .toHaveLength(1);
        const candidateFailures = emitted.filter(
            event => event.event === 'scraper.candidate_failed'
        );
        expect(candidateFailures.map(event => event.fields.candidate_ordinal))
            .toEqual([2, 3, 4, 2]);
        const serializedFailures = JSON.stringify(candidateFailures);
        expect(serializedFailures).not.toContain('candidate_instagram_id');
        for (const username of ['alice', 'bob', 'carol', 'dave']) {
            expect(serializedFailures).not.toContain(username);
        }
        expect(serializedFailures).not.toContain('https://www.instagram.com/p/private-post/');
    });

    it('caps exceptional candidate logs and never emits successful candidate usernames', async () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `candidate_${index}`);
        const primary = vi.fn(async () => usernames.map(username => failedProfileAttempt({
            requestedUsername: username,
            source: 'selfhosted',
            error: new Error('private provider response and caption'),
            requestCount: 1,
            latencyMs: 12,
        })));
        const fallback = vi.fn(async () => usernames.map(username => failedProfileAttempt({
            requestedUsername: username,
            source: 'apify',
            error: new Error('second private provider response'),
            requestCount: 1,
            latencyMs: 15,
        })));
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: primary,
            }),
            apify: provider({
                name: 'apify',
                paid: true,
                getProfilesBatchOutcomes: fallback,
            }),
        });

        await getProfilesBatchV2(usernames, {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async () => undefined,
        });

        const emitted = observabilityMocks.emit.mock.calls.map(call => call[0]);
        const candidateFailures = emitted.filter(
            event => event.event === 'scraper.candidate_failed'
        );
        expect(candidateFailures).toHaveLength(25);
        expect(emitted.filter(event => event.event === 'scraper.fallback_selected'))
            .toHaveLength(1);
        const serialized = JSON.stringify(emitted);
        expect(serialized).not.toMatch(/private provider response|caption/);
        for (const username of usernames) expect(serialized).not.toContain(username);
        expect(serialized).not.toContain('https://www.instagram.com/p/private-post/');
    });

    it('turns a full primary transport failure into one failed outcome per username', async () => {
        const primary = vi.fn().mockRejectedValue(
            new Error('SCRAPING_ERROR: selfhosted transport request failed.')
        );
        const fallback = vi.fn(async (usernames: string[]) => usernames.map(profile));
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: primary,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        const result = await getProfilesBatchV2(['alice', 'bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
        });

        expect(snapshots[0].results).toHaveLength(2);
        expect(snapshots[0].results.every(item =>
            item.outcome.status === 'failed'
            && item.outcome.failureCategory === 'transport'
        )).toBe(true);
        expect(fallback).toHaveBeenCalledWith(['alice', 'bob'], 2, expect.any(Object));
        expect(result.profiles).toHaveLength(2);
    });

    it('records every fallback input as failed when the paid provider errors', async () => {
        const fallback = vi.fn().mockRejectedValue(
            new Error('SCRAPING_ERROR: Apify actor transport request failed.')
        );
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: vi.fn().mockRejectedValue(new Error('primary failed')),
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        const result = await getProfilesBatchV2(['alice', 'bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
        });

        expect(snapshots[1].results).toHaveLength(2);
        expect(snapshots[1].results.every(item =>
            item.outcome.status === 'failed'
            && item.outcome.failureCategory === 'transport'
        )).toBe(true);
        expect(result.results.every(item => item.outcome.status === 'failed')).toBe(true);
    });

    it('does not seal synthetic outcomes for a paid-run checkpoint barrier', async () => {
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: vi.fn().mockRejectedValue(new Error('primary failed')),
            }),
            apify: provider({
                name: 'apify',
                paid: true,
                getProfilesBatch: vi.fn().mockRejectedValue(
                    new Error('SCRAPING_RUN_CHECKPOINT_ERROR: run id was not stored.')
                ),
            }),
        });

        await expect(getProfilesBatchV2(['alice', 'bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
        })).rejects.toThrow('SCRAPING_RUN_CHECKPOINT_ERROR');

        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].attempt).toBe('primary');
    });

    it('preserves provider quota exhaustion instead of sealing synthetic fallback outcomes', async () => {
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: vi.fn().mockRejectedValue(new Error('primary failed')),
            }),
            apify: provider({
                name: 'apify',
                paid: true,
                getProfilesBatch: vi.fn().mockRejectedValue(
                    new Error(APIFY_PROVIDER_QUOTA_ERROR_CODE)
                ),
            }),
        });

        await expect(getProfilesBatchV2(['alice'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
        })).rejects.toThrow(APIFY_PROVIDER_QUOTA_ERROR_CODE);

        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].attempt).toBe('primary');
    });

    it('does not start the paid fallback when primary outcome persistence fails', async () => {
        const fallback = vi.fn();
        __setProvidersForTest({}, {
            selfhosted: makeSelfHostedProvider({
                fetchUser: vi.fn().mockResolvedValue(null),
                concurrency: 1,
                retries: 0,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await expect(getProfilesBatchV2(['alice'], {
            persistAttemptOutcomes: vi.fn().mockRejectedValue(new Error('database unavailable')),
        })).rejects.toThrow('PROFILE_FETCH_PERSISTENCE_ERROR: primary');
        expect(fallback).not.toHaveBeenCalled();
    });

    it.each([
        'ANALYSIS_V2_PROFILE_CHECKPOINT_INVALID',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_NOT_READY',
        'ANALYSIS_V2_PROFILE_PRIMARY_CONFLICT',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: checkpoint primary failed (23514).',
    ])(
        'propagates the deterministic checkpoint error %s instead of a generic persistence error, and does not start the paid fallback',
        async message => {
            const fallback = vi.fn();
            __setProvidersForTest({}, {
                selfhosted: makeSelfHostedProvider({
                    fetchUser: vi.fn().mockResolvedValue(null),
                    concurrency: 1,
                    retries: 0,
                }),
                apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
            });

            await expect(getProfilesBatchV2(['alice'], {
                persistAttemptOutcomes: vi.fn().mockRejectedValue(new Error(message)),
            })).rejects.toThrow(message);
            expect(fallback).not.toHaveBeenCalled();
        }
    );

    it('propagates a start-heartbeat persistence failure before any paid fallback', async () => {
        const fetchUser = vi.fn(async username => rawUser(username));
        const fallback = vi.fn();
        const persistAttemptOutcomes = vi.fn();
        __setProvidersForTest({}, {
            selfhosted: makeSelfHostedProvider({ fetchUser, concurrency: 1, retries: 0 }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await expect(getProfilesBatchV2(['alice'], {
            providerRun: durablePaidStart(),
            onProfileStart: async () => {
                throw new Error('database unavailable');
            },
            persistAttemptOutcomes,
        })).rejects.toThrow(
            'ANALYSIS_PERSISTENCE_ERROR: active profile heartbeat failed.'
        );

        expect(fetchUser).not.toHaveBeenCalled();
        expect(persistAttemptOutcomes).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });

    it('preserves an exact progress fence failure without persisting or starting fallback', async () => {
        const fetchUser = vi.fn(async username => rawUser(username));
        const fallback = vi.fn();
        const persistAttemptOutcomes = vi.fn();
        __setProvidersForTest({}, {
            selfhosted: makeSelfHostedProvider({ fetchUser, concurrency: 1, retries: 0 }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await expect(getProfilesBatchV2(['alice'], {
            providerRun: durablePaidStart(),
            onProfileStart: async () => {
                throw new Error('ANALYSIS_V2_PROGRESS_FENCE_MISMATCH');
            },
            persistAttemptOutcomes,
        })).rejects.toThrow('ANALYSIS_V2_PROGRESS_FENCE_MISMATCH');

        expect(fetchUser).not.toHaveBeenCalled();
        expect(persistAttemptOutcomes).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });

    it('never converts a selfhosted configuration error into a paid fallback call', async () => {
        const fallback = vi.fn();
        const persistAttemptOutcomes = vi.fn();
        __setProvidersForTest({}, {
            selfhosted: makeSelfHostedProvider({
                fetchUser: vi.fn().mockRejectedValue(
                    new Error('SCRAPING_CONFIG_ERROR: SELFHOSTED_TRANSPORT_BASE_URL is missing.')
                ),
                concurrency: 1,
                retries: 0,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await expect(getProfilesBatchV2(['alice'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes,
        })).rejects.toThrow('SCRAPING_CONFIG_ERROR');

        expect(fallback).not.toHaveBeenCalled();
        expect(persistAttemptOutcomes).not.toHaveBeenCalled();
    });

    it('falls back only the public account whose selfhosted media is unusable', async () => {
        const brokenMediaUser = {
            ...rawUser('bob'),
            edge_owner_to_timeline_media: {
                count: 1,
                edges: [{
                    node: {
                        id: 'video-1',
                        shortcode: 'VIDEO1',
                        __typename: 'GraphVideo',
                        is_video: true,
                        display_url: 'https://cdn.example.com/opaque-video',
                        video_url: 'https://cdn.example.com/opaque-video',
                        edge_media_to_caption: { edges: [] },
                        edge_media_to_tagged_user: { edges: [] },
                    },
                }],
            },
        };
        const fallback = vi.fn().mockResolvedValue([profile('bob')]);
        __setProvidersForTest({}, {
            selfhosted: makeSelfHostedProvider({
                fetchUser: vi.fn(async username => (
                    username === 'bob' ? brokenMediaUser : rawUser(username)
                )),
                concurrency: 1,
                retries: 0,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        const result = await getProfilesBatchV2(['alice', 'bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async () => undefined,
        });

        expect(result.primaryResults.map(item => [
            item.outcome.requestedUsername,
            item.outcome.status,
            item.outcome.failureCategory,
        ])).toEqual([
            ['alice', 'success', null],
            ['bob', 'failed', 'incomplete'],
        ]);
        expect(fallback).toHaveBeenCalledWith(['bob'], 1, expect.any(Object));
    });

    it('does not start paid work without a durable provider-run checkpoint', async () => {
        const fallback = vi.fn();
        const persistAttemptOutcomes = vi.fn().mockResolvedValue(undefined);
        __setProvidersForTest({}, {
            selfhosted: makeSelfHostedProvider({
                fetchUser: vi.fn().mockResolvedValue(null),
                concurrency: 1,
                retries: 0,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await expect(getProfilesBatchV2(['alice'], {
            persistAttemptOutcomes,
        })).rejects.toThrow('durable provider-run checkpoint');

        expect(persistAttemptOutcomes).toHaveBeenCalledOnce();
        expect(fallback).not.toHaveBeenCalled();
    });

    it('never sends a primary success to the paid fallback', async () => {
        const fallback = vi.fn();
        __setProvidersForTest({}, {
            selfhosted: makeSelfHostedProvider({
                fetchUser: vi.fn(async username => rawUser(username)),
                concurrency: 1,
                retries: 0,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        const result = await getProfilesBatchV2(['alice', 'bob'], {
            persistAttemptOutcomes: async () => undefined,
        });

        expect(result.frozenUnresolvedUsernames).toEqual([]);
        expect(fallback).not.toHaveBeenCalled();
    });

    it('resumes the exact frozen set without rerunning free successes', async () => {
        const primaryResults: ProfileAttemptResult[] = [
            successfulProfileAttempt({
                requestedUsername: 'alice',
                source: 'selfhosted',
                profile: profile('alice'),
                requestCount: 1,
                latencyMs: 10,
            }),
            failedProfileAttempt({
                requestedUsername: 'bob',
                source: 'selfhosted',
                error: new Error('temporary primary failure'),
                requestCount: 1,
                latencyMs: 10,
            }),
        ];
        const primary = vi.fn().mockResolvedValue(primaryResults);
        const fallback = vi.fn<(
            usernames: string[],
            batchSize?: number,
            context?: ProviderCallContext
        ) => Promise<InstagramProfile[]>>().mockResolvedValue([profile('bob')]);
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: primary,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        const first = await getProfilesBatchV2(['alice', 'bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async () => undefined,
        });
        await getProfilesBatchV2(['alice', 'bob'], {
            resume: {
                primaryResults: first.primaryResults,
                frozenUnresolvedUsernames: first.frozenUnresolvedUsernames,
            },
            providerRun: {
                resumeRunId: 'ExistingRun123456',
                logicalProvider: 'apify',
            },
            persistAttemptOutcomes: async () => undefined,
        });

        expect(primary).toHaveBeenCalledOnce();
        expect(fallback).toHaveBeenCalledTimes(2);
        expect(fallback.mock.calls.map(call => call[0])).toEqual([['bob'], ['bob']]);
        expect(fallback.mock.calls[1][2]).toEqual(expect.objectContaining({
            resumeRunId: 'ExistingRun123456',
            logicalProvider: 'apify',
        }));
    });

    it('requires the frozen primary snapshot for a reserved but unconfirmed paid start', async () => {
        const primary = vi.fn();
        const fallback = vi.fn();
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: primary,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await expect(getProfilesBatchV2(['bob'], {
            providerRun: {
                startReserved: true,
                logicalProvider: 'apify',
                actorId: 'apify/instagram-profile-scraper',
                credentialSlot: 'primary',
                maxChargeUsd: 0.0026,
            },
            persistAttemptOutcomes: async () => undefined,
        })).rejects.toThrow('frozen primary snapshot');

        expect(primary).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });

    it('uses a frozen primary snapshot for startReserved and never reruns free work', async () => {
        const primary = vi.fn();
        const fallback = vi.fn().mockRejectedValue(
            new Error('SCRAPING_AMBIGUOUS_START_ERROR: reserved start has no run id.')
        );
        const primaryResults: ProfileAttemptResult[] = [
            failedProfileAttempt({
                requestedUsername: 'bob',
                source: 'selfhosted',
                error: new Error('primary transport failed'),
                requestCount: 1,
                latencyMs: 1,
            }),
        ];
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: primary,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await expect(getProfilesBatchV2(['bob'], {
            resume: {
                primaryResults,
                frozenUnresolvedUsernames: ['bob'],
            },
            providerRun: {
                startReserved: true,
                logicalProvider: 'apify',
                actorId: 'apify/instagram-profile-scraper',
                credentialSlot: 'primary',
                maxChargeUsd: 0.0026,
            },
            persistAttemptOutcomes: async () => undefined,
        })).rejects.toThrow('SCRAPING_AMBIGUOUS_START_ERROR');

        expect(primary).not.toHaveBeenCalled();
        expect(fallback).toHaveBeenCalledWith(
            ['bob'],
            1,
            expect.objectContaining({ startReserved: true })
        );
    });

    it('leaves the fallback checkpoint open for a resumable paid-run barrier', async () => {
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: vi.fn().mockRejectedValue(new Error('primary failed')),
            }),
            apify: provider({
                name: 'apify',
                paid: true,
                getProfilesBatch: vi.fn().mockRejectedValue(
                    new Error('SCRAPING_RUN_PENDING_ERROR: run is still active.')
                ),
            }),
        });

        await expect(getProfilesBatchV2(['bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
        })).rejects.toThrow('SCRAPING_RUN_PENDING_ERROR');

        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].attempt).toBe('primary');
    });

    it('rejects duplicate usernames before either provider runs', async () => {
        const primary = vi.fn();
        const fallback = vi.fn();
        __setProvidersForTest({}, {
            selfhosted: provider({
                name: 'selfhosted',
                paid: false,
                getProfilesBatchOutcomes: primary,
            }),
            apify: provider({ name: 'apify', paid: true, getProfilesBatch: fallback }),
        });

        await expect(getProfilesBatchV2(['Alice', 'alice'], {
            persistAttemptOutcomes: async () => undefined,
        })).rejects.toThrow('duplicated');
        expect(primary).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });
});
