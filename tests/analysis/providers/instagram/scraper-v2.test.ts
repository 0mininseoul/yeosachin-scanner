import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalysisProviderAdmissionCapacityPendingError } from '@/lib/services/analysis/provider-admission-store';

const observabilityMocks = vi.hoisted(() => ({ emit: vi.fn() }));

vi.mock('@/lib/observability/server', () => ({
    operationalLogger: { emit: observabilityMocks.emit },
    MAX_BATCH_EXCEPTION_EVENTS: 25,
}));

import { APIFY_PROVIDER_QUOTA_ERROR_CODE } from '../../../../lib/services/instagram/providers/apify-relationship';
import type {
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
    type ProfilesBatchV2Options,
} from '../../../../lib/services/instagram/scraper';
import type { InstagramProfile } from '@/lib/types/instagram';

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

function useApify(overrides: Partial<ScraperProvider>): void {
    __setProvidersForTest({}, {
        apify: { name: 'apify', paid: true, ...overrides } as ScraperProvider,
    });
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
    it('uses one direct Apify profile attempt and persists one fresh_apify snapshot', async () => {
        const apify = vi.fn(async (usernames: string[]) => usernames.map(profile));
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        useApify({ getProfilesBatch: apify });

        const result = await getProfilesBatchV2(['alice', 'bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
        });

        expect(apify).toHaveBeenCalledOnce();
        expect(apify).toHaveBeenCalledWith(['alice', 'bob'], 2, expect.any(Object));
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatchObject({
            attempt: 'fresh_apify',
            source: 'apify',
            requestedUsernames: ['alice', 'bob'],
        });
        expect(snapshots[0].results).toEqual(result.results);
        expect(result.results.every(item => item.outcome.source === 'apify')).toBe(true);
        expect(result.profiles).toEqual([profile('alice'), profile('bob')]);
        expect(result.frozenUnresolvedUsernames).toEqual([]);
    });

    it('retries a fresh Apify admission wait before persisting any profile outcomes', async () => {
        const pending = new AnalysisProviderAdmissionCapacityPendingError();
        const apify = vi.fn()
            .mockRejectedValueOnce(pending)
            .mockResolvedValueOnce([profile('alice')]);
        const persistAttemptOutcomes = vi.fn();
        useApify({ getProfilesBatch: apify });
        const options = {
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
        useApify({ getProfilesBatch: apify });

        await getProfilesBatchV2(['alice'], {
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

    it('caps exceptional candidate logs and never emits successful candidate usernames', async () => {
        const usernames = Array.from({ length: 30 }, (_, index) => `candidate_${index}`);
        const apify = vi.fn(async () => usernames.map((username, index) => index === 0
            ? successfulProfileAttempt({
                requestedUsername: username,
                source: 'apify',
                profile: profile(username),
                requestCount: 1,
                latencyMs: 15,
            })
            : failedProfileAttempt({
                requestedUsername: username,
                source: 'apify',
                error: new Error('private provider response and caption'),
                requestCount: 1,
                latencyMs: 15,
            })));
        useApify({ getProfilesBatchOutcomes: apify });

        await getProfilesBatchV2(usernames, {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async () => undefined,
        });

        const emitted = observabilityMocks.emit.mock.calls.map(call => call[0]);
        const candidateFailures = emitted.filter(
            event => event.event === 'scraper.candidate_failed'
        );
        expect(candidateFailures).toHaveLength(25);
        expect(candidateFailures.map(event => event.fields.candidate_ordinal))
            .toEqual(Array.from({ length: 25 }, (_, index) => index + 2));
        expect(candidateFailures.every(event =>
            event.fields.provider === 'apify'
            && event.fields.operation === 'profilesBatch'
        )).toBe(true);
        expect(emitted.filter(event => event.event === 'scraper.fallback_selected'))
            .toHaveLength(0);
        const serialized = JSON.stringify(emitted);
        expect(serialized).not.toMatch(/private provider response|caption/);
        expect(serialized).not.toContain('candidate_instagram_id');
        for (const username of usernames) expect(serialized).not.toContain(username);
        expect(serialized).not.toContain('https://www.instagram.com/p/private-post/');
    });

    it('records every Apify input as failed when the provider errors', async () => {
        const apify = vi.fn().mockRejectedValue(
            new Error('SCRAPING_ERROR: Apify actor transport request failed.')
        );
        const snapshots: ProfilesBatchV2AttemptSnapshot[] = [];
        useApify({ getProfilesBatch: apify });

        const result = await getProfilesBatchV2(['alice', 'bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async snapshot => { snapshots.push(snapshot); },
        });

        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].results).toHaveLength(2);
        expect(snapshots[0].results.every(item =>
            item.outcome.status === 'failed'
            && item.outcome.failureCategory === 'transport'
        )).toBe(true);
        expect(result.results.every(item => item.outcome.status === 'failed')).toBe(true);
        expect(result.profiles).toEqual([]);
        expect(result.frozenUnresolvedUsernames).toEqual(['alice', 'bob']);
    });

    it.each([
        'SCRAPING_RUN_CHECKPOINT_ERROR: run id was not stored.',
        'SCRAPING_RUN_PENDING_ERROR: run is still active.',
        APIFY_PROVIDER_QUOTA_ERROR_CODE,
    ])('throws the paid-run barrier %s without sealing synthetic outcomes', async message => {
        const persistAttemptOutcomes = vi.fn();
        useApify({ getProfilesBatch: vi.fn().mockRejectedValue(new Error(message)) });

        await expect(getProfilesBatchV2(['alice', 'bob'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes,
        })).rejects.toThrow(message);

        expect(persistAttemptOutcomes).not.toHaveBeenCalled();
    });

    it('maps an unknown persistence failure to PROFILE_FETCH_PERSISTENCE_ERROR', async () => {
        useApify({ getProfilesBatch: vi.fn(async (usernames: string[]) => usernames.map(profile)) });

        await expect(getProfilesBatchV2(['alice'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: vi.fn().mockRejectedValue(new Error('database unavailable')),
        })).rejects.toThrow('PROFILE_FETCH_PERSISTENCE_ERROR: fresh_apify outcomes were not persisted.');
    });

    it.each([
        'ANALYSIS_V2_PROFILE_CHECKPOINT_INVALID',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_NOT_READY',
        'ANALYSIS_V2_PROFILE_PRIMARY_CONFLICT',
        'ANALYSIS_V2_PROFILE_FRESH_APIFY_CONFLICT',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: fresh Apify checkpoint failed (23514).',
    ])(
        'propagates the deterministic checkpoint error %s instead of a generic persistence error',
        async message => {
            useApify({ getProfilesBatch: vi.fn(async (usernames: string[]) => usernames.map(profile)) });

            await expect(getProfilesBatchV2(['alice'], {
                providerRun: durablePaidStart(),
                persistAttemptOutcomes: vi.fn().mockRejectedValue(new Error(message)),
            })).rejects.toThrow(message);
        }
    );

    it.each([
        'ANALYSIS_PERSISTENCE_ERROR: active profile heartbeat failed.',
        'ANALYSIS_V2_PROGRESS_FENCE_MISMATCH',
    ])('preserves the profile-start failure %s without persisting outcomes', async message => {
        const apify = vi.fn(async (
            usernames: string[],
            _batchSize: number | undefined,
            context: ProviderCallContext | undefined,
        ) => {
            await context?.onProfileStart?.(usernames[0]);
            return usernames.map(profile);
        });
        const persistAttemptOutcomes = vi.fn();
        useApify({ getProfilesBatch: apify });

        await expect(getProfilesBatchV2(['alice'], {
            providerRun: durablePaidStart(),
            onProfileStart: async () => {
                throw new Error(message);
            },
            persistAttemptOutcomes,
        })).rejects.toThrow(message);

        expect(apify).toHaveBeenCalledOnce();
        expect(persistAttemptOutcomes).not.toHaveBeenCalled();
    });

    it('throws a provider configuration error without persisting synthetic failures', async () => {
        const persistAttemptOutcomes = vi.fn();
        useApify({
            getProfilesBatch: vi.fn().mockRejectedValue(
                new Error('SCRAPING_CONFIG_ERROR: APIFY_API_TOKEN is missing.')
            ),
        });

        await expect(getProfilesBatchV2(['alice'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes,
        })).rejects.toThrow('SCRAPING_CONFIG_ERROR');

        expect(persistAttemptOutcomes).not.toHaveBeenCalled();
    });

    it.each<[string, ProfilesBatchV2Options['providerRun']]>([
        ['no provider run', undefined],
        ['no start callbacks', {}],
        ['only the pre-start callback', { onBeforeRunStart: vi.fn() }],
        ['only the run-started callback', { onRunStarted: vi.fn() }],
    ])('does not start Apify with %s', async (_label, providerRun) => {
        const apify = vi.fn();
        const persistAttemptOutcomes = vi.fn();
        useApify({ getProfilesBatch: apify });

        await expect(getProfilesBatchV2(['alice'], {
            providerRun,
            persistAttemptOutcomes,
        })).rejects.toThrow(
            'FRESH_PROVENANCE_CONFIG_ERROR: direct Apify profile collection requires one durable live provider checkpoint.'
        );

        expect(apify).not.toHaveBeenCalled();
        expect(persistAttemptOutcomes).not.toHaveBeenCalled();
    });

    it('resumes a stored Apify run id without new start callbacks', async () => {
        const apify = vi.fn<(
            usernames: string[],
            batchSize?: number,
            context?: ProviderCallContext
        ) => Promise<InstagramProfile[]>>().mockResolvedValue([profile('bob')]);
        useApify({ getProfilesBatch: apify });

        const result = await getProfilesBatchV2(['bob'], {
            providerRun: {
                resumeRunId: 'ExistingRun123456',
                logicalProvider: 'apify',
            },
            persistAttemptOutcomes: async () => undefined,
        });

        expect(apify).toHaveBeenCalledOnce();
        expect(apify).toHaveBeenCalledWith(['bob'], 1, expect.objectContaining({
            resumeRunId: 'ExistingRun123456',
            logicalProvider: 'apify',
        }));
        expect(result.profiles).toEqual([profile('bob')]);
    });

    it('forwards a reserved start to Apify and keeps its ambiguous-start barrier unsealed', async () => {
        const apify = vi.fn().mockRejectedValue(
            new Error('SCRAPING_AMBIGUOUS_START_ERROR: reserved start has no run id.')
        );
        const persistAttemptOutcomes = vi.fn();
        useApify({ getProfilesBatch: apify });

        await expect(getProfilesBatchV2(['bob'], {
            providerRun: {
                startReserved: true,
                logicalProvider: 'apify',
                actorId: 'apify/instagram-profile-scraper',
                credentialSlot: 'primary',
                maxChargeUsd: 0.0026,
            },
            persistAttemptOutcomes,
        })).rejects.toThrow('SCRAPING_AMBIGUOUS_START_ERROR');

        expect(apify).toHaveBeenCalledWith(
            ['bob'],
            1,
            expect.objectContaining({ startReserved: true })
        );
        expect(persistAttemptOutcomes).not.toHaveBeenCalled();
    });

    it('requires a persistence callback before Apify runs', async () => {
        const apify = vi.fn();
        useApify({ getProfilesBatch: apify });
        const options: ProfilesBatchV2Options = {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async () => undefined,
        };
        Reflect.deleteProperty(options, 'persistAttemptOutcomes');

        await expect(getProfilesBatchV2(['alice'], options)).rejects.toThrow(
            'SCRAPING_CONFIG_ERROR: V2 profile persistence callback is required.'
        );
        expect(apify).not.toHaveBeenCalled();
    });

    it('rejects duplicate usernames before Apify runs', async () => {
        const apify = vi.fn();
        useApify({ getProfilesBatch: apify });

        await expect(getProfilesBatchV2(['Alice', 'alice'], {
            providerRun: durablePaidStart(),
            persistAttemptOutcomes: async () => undefined,
        })).rejects.toThrow('duplicated');
        expect(apify).not.toHaveBeenCalled();
    });
});
