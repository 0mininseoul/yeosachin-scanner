import { DevLiveVertexBudgetReservationPendingError } from '@/lib/services/dev-ui/live-budget-signals';
import { describe, expect, it, vi } from 'vitest';
import { currentDevStandardArchive } from '@/lib/services/dev-ui/standard-archive-runtime';
import { runPrecheckoutBlite } from '../../../lib/services/precheckout/blite-runner';
import { AnalysisV2AiCapacityPendingError } from '@/lib/services/analysis/v2-gemini-lease-store';
import { VertexAiBudgetExceededError } from '@/lib/services/ai/vertex-ai-cost-policy';
import * as imagePreprocessing from '@/lib/services/ai/image-preprocessing';
import type { PrecheckoutBliteSourceV1 } from '@/lib/services/precheckout/blite-source';

vi.mock('@/lib/services/dev-ui/standard-archive-runtime', () => ({
    currentDevStandardArchive: vi.fn(() => null),
}));

const PREFLIGHT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LEASE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const submittedAt = '2026-08-13T00:00:00.000Z';
const source = { schemaVersion: 1 as const, fullName: null, posts: [], media: [] };
const dto = {
    schemaVersion: 1 as const,
    persona: { headline: '요약', summary: '요약 설명' },
    signals: [
        { claim: '신호 하나', category: '성향', confidence: 0.8, band: 'high' as const },
        { claim: '신호 둘', category: '성향', confidence: 0.6, band: 'medium' as const },
        { claim: '신호 셋', category: '성향', confidence: 0.4, band: 'low' as const },
        { claim: '신호 넷', category: '성향', confidence: 0.7, band: 'high' as const },
    ],
    candidateRange: { min: 3, max: 9 },
    genderRead: { likelyFemale: false, confidence: 0.5, reasons: ['근거 하나', '근거 둘', '근거 셋'] },
    postCount: 0,
    evidenceFields: ['post.caption' as const],
};

const GEMINI_LEASE = {
    slot: 3,
    claimToken: '33333333-3333-4333-8333-333333333333',
    fence: 7,
    expiresAt: '2026-08-13T00:02:00.000Z',
} as const;

function sharedGeminiLeaseStore() {
    return {
        acquire: vi.fn(async () => GEMINI_LEASE),
        renew: vi.fn(async (lease: typeof GEMINI_LEASE) => lease),
        release: vi.fn(async () => undefined),
    };
}

describe('runPrecheckoutBlite', () => {
    it('settles a shared budget rejection as a limit and releases the inference lease', async () => {
        const terminal = {
            claim: vi.fn().mockResolvedValue({
                disposition: 'claimed', leaseToken: LEASE, source, submittedAt,
                deadlineAt: '2026-08-13T00:01:30.000Z', followersCount: 1200, followingCount: 900,
            }),
            complete: vi.fn(),
            fail: vi.fn(async () => true),
        };
        const geminiLeaseStore = sharedGeminiLeaseStore();
        const telemetry = observability();
        const infer = vi.fn().mockRejectedValue(new VertexAiBudgetExceededError('day', '2026-08-13', 100, 129, 1));
        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: terminal, geminiLeaseStore: geminiLeaseStore as never, infer,
            observability: telemetry, now: () => Date.parse(submittedAt) + 1_000,
        })).resolves.toBe('failed');
        expect(terminal.fail).toHaveBeenCalledWith({
            preflightId: PREFLIGHT, leaseToken: LEASE, reason: 'inference_rate_limited',
        });
        expect(telemetry.inferenceFailed).toHaveBeenCalledWith('rate_limited');
        expect(geminiLeaseStore.release).toHaveBeenCalledOnce();
    });

    function observability() {
        return {
            completed: vi.fn(),
            profileCollectionFailed: vi.fn(),
            inferenceFailed: vi.fn(),
            inferenceAttempt: vi.fn(),
            demoCompleted: vi.fn(),
            demoFailed: vi.fn(),
        };
    }

    it('claims durable source, infers once, and completes without any collection dependency', async () => {
        const terminal = {
            claim: vi.fn(async () => ({
                disposition: 'claimed' as const,
                leaseToken: LEASE,
                source,
                submittedAt,
                deadlineAt: '2026-08-13T00:01:00.000Z',
                followersCount: 1_200,
                followingCount: 900,
            })),
            complete: vi.fn(async () => true),
            fail: vi.fn(async () => true),
        };
        const infer = vi.fn(async () => dto);
        const telemetry = observability();

        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: terminal,
            geminiLeaseStore: sharedGeminiLeaseStore() as never,
            infer,
            observability: telemetry,
            now: () => Date.parse(submittedAt) + 1_000,
        })).resolves.toBe('complete');
        expect(infer).toHaveBeenCalledWith(source, expect.objectContaining({
            submittedAtMs: Date.parse(submittedAt),
            deadlineAtMs: Date.parse(submittedAt) + 86_000,
            candidateRange: expect.any(Object),
        }));
        expect(terminal.complete).toHaveBeenCalledWith({ preflightId: PREFLIGHT, leaseToken: LEASE, dto });
        expect(terminal.fail).not.toHaveBeenCalled();
    });

    it.each([false, true])('only starts media before Gemini admission on the first delivery (retry %s)', async retry => {
        const media = { role: 'profile' as const, url: 'https://scontent.cdninstagram.com/profile.jpg' };
        const sourceWithMedia: PrecheckoutBliteSourceV1 = {
            ...source,
            media: [media],
            posts: [{
                type: 'image', captionExcerpt: null, hashtags: [], carouselDepth: null,
                likesCount: 0, likesHidden: false, commentsCount: 0, commentsHidden: false,
                taggedUsernames: [], mentionedUsernames: [],
            }],
        };
        const terminal = {
            claim: vi.fn().mockResolvedValue({
                disposition: 'claimed', leaseToken: LEASE, source: sourceWithMedia, submittedAt,
                deadlineAt: '2026-08-13T00:01:30.000Z', followersCount: 1_200, followingCount: 900,
            }),
            complete: vi.fn(async () => true),
            fail: vi.fn(async () => true),
        };
        const prepareImages = vi.spyOn(imagePreprocessing, 'prepareAnalysisImages').mockResolvedValue([]);
        const geminiLeaseStore = sharedGeminiLeaseStore();
        geminiLeaseStore.acquire.mockImplementation(async () => {
            expect(prepareImages).toHaveBeenCalledTimes(retry ? 0 : 1);
            return GEMINI_LEASE;
        });
        const infer = vi.fn<typeof import('@/lib/services/precheckout/blite-inference').inferPrecheckoutBlite>()
            .mockImplementation(async (_source, options) => {
                expect(options.geminiLease).toBe(GEMINI_LEASE);
                if (retry) expect(options.preparedImages).toBeUndefined();
                else await expect(options.preparedImages).resolves.toEqual([]);
                return dto;
            });
        try {
            await expect(runPrecheckoutBlite(PREFLIGHT, {
                terminalStore: terminal, geminiLeaseStore: geminiLeaseStore as never, infer,
                deferImagePreparationUntilAdmission: retry,
                observability: observability(), now: () => Date.parse(submittedAt) + 68_000,
            })).resolves.toBe('complete');
            expect(prepareImages).toHaveBeenCalledTimes(retry ? 0 : 1);
            expect(infer).toHaveBeenCalledOnce();
        } finally {
            prepareImages.mockRestore();
        }
    });

    it('emits one completion event only for the owner that durably checkpoints success', async () => {
        const terminal = {
            claim: vi.fn()
                .mockResolvedValueOnce({
                    disposition: 'claimed' as const,
                    leaseToken: LEASE,
                    source,
                    submittedAt,
                    deadlineAt: '2026-08-13T00:01:00.000Z',
                    followersCount: 1_200,
                    followingCount: 900,
                })
                .mockResolvedValueOnce({ disposition: 'complete' as const, dto }),
            complete: vi.fn(async () => true),
            fail: vi.fn(async () => true),
        };
        const infer = vi.fn(async () => dto);
        const telemetry = observability();

        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: terminal,
            geminiLeaseStore: sharedGeminiLeaseStore() as never,
            infer,
            observability: telemetry,
            now: () => Date.parse(submittedAt) + 1_000,
        })).resolves.toBe('complete');
        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: terminal,
            infer,
            observability: telemetry,
            now: () => Date.parse(submittedAt) + 2_000,
        })).resolves.toBe('complete');

        expect(telemetry.completed).toHaveBeenCalledTimes(1);
        expect(terminal.complete).toHaveBeenCalledTimes(1);
        const inferenceOptions = (infer.mock.calls[0] as unknown[])[1] as {
            onAttemptTelemetry?: (value: unknown) => void;
        };
        expect(inferenceOptions.onAttemptTelemetry).toEqual(expect.any(Function));
        inferenceOptions.onAttemptTelemetry?.({ disposition: 'success' });
        expect(telemetry.inferenceAttempt).toHaveBeenCalledWith({ disposition: 'success' });
        expect(infer).toHaveBeenCalledTimes(1);
    });

    it('recovers an archive write error from the completed cache without inferring twice', async () => {
        const capture = vi.fn(async () => undefined)
            .mockRejectedValueOnce(new Error('DEV_STANDARD_ARCHIVE_UNAVAILABLE'));
        const archive = {
            mode: 'capture' as const, target: 'target.name', capture, load: vi.fn(), seal: vi.fn(), find: vi.fn(),
            ready: () => true, beginPreflightCapture: vi.fn(),
            fail: () => { throw new Error('DEV_STANDARD_ARCHIVE_UNAVAILABLE'); },
        };
        vi.mocked(currentDevStandardArchive).mockReturnValueOnce(archive).mockReturnValueOnce(archive);
        const terminal = {
            claim: vi.fn()
                .mockResolvedValueOnce({
                    disposition: 'claimed', leaseToken: LEASE, source, submittedAt,
                    deadlineAt: '2026-08-13T00:01:00.000Z', followersCount: 850, followingCount: 900,
                })
                .mockResolvedValueOnce({ disposition: 'complete', dto, completedAt: submittedAt }),
            complete: vi.fn(async () => true),
            fail: vi.fn(async () => true),
        };
        const infer = vi.fn(async () => dto);
        const leaseStore = sharedGeminiLeaseStore();
        const options = {
            terminalStore: terminal, infer, geminiLeaseStore: leaseStore as never, observability: observability(),
            now: () => Date.parse(submittedAt) + 1_000,
        };

        await expect(runPrecheckoutBlite(PREFLIGHT, options)).rejects.toThrow('DEV_STANDARD_ARCHIVE_UNAVAILABLE');
        await expect(runPrecheckoutBlite(PREFLIGHT, options)).resolves.toBe('complete');
        const input = ['preflight-blite-outcome-v1', ['target.name'], { state: 'complete', dto }];
        expect(capture.mock.calls).toEqual([input, input]);
        expect(terminal.complete).toHaveBeenCalledOnce();
        expect(leaseStore.release).toHaveBeenCalledOnce();
        expect(leaseStore.release.mock.invocationCallOrder[0]!).toBeLessThan(capture.mock.invocationCallOrder[0]!);
        expect(infer).toHaveBeenCalledOnce();
    });

    it('captures an existing terminal B-lite failure without a lease or an inference call', async () => {
        const capture = vi.fn(async () => undefined);
        vi.mocked(currentDevStandardArchive).mockReturnValueOnce({
            mode: 'capture', target: 'target.name', capture, load: vi.fn(), seal: vi.fn(), find: vi.fn(),
            ready: () => true, beginPreflightCapture: vi.fn(),
            fail: () => { throw new Error('DEV_STANDARD_ARCHIVE_UNAVAILABLE'); },
        });
        const terminal = {
            claim: vi.fn(async () => ({ disposition: 'failed' as const, reason: 'inference_timeout' as const, failedAt: submittedAt })),
            complete: vi.fn(), fail: vi.fn(),
        };
        const infer = vi.fn();
        const leaseStore = sharedGeminiLeaseStore();
        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: terminal, infer, geminiLeaseStore: leaseStore as never,
        })).resolves.toBe('failed');
        expect(capture).toHaveBeenCalledExactlyOnceWith('preflight-blite-outcome-v1', ['target.name'], {
            state: 'failed', reason: 'inference_timeout',
        });
        for (const hook of [leaseStore.acquire, terminal.complete, terminal.fail, infer]) {
            expect(hook).not.toHaveBeenCalled();
        }
    });

    it('rejects an archived B-lite worker delivery before any terminal claim or inference', async () => {
        vi.mocked(currentDevStandardArchive).mockReturnValueOnce({
            mode: 'replay', target: 'target.name', capture: vi.fn(), load: vi.fn(), seal: vi.fn(), find: vi.fn(),
            ready: () => true, beginPreflightCapture: vi.fn(),
            fail: () => { throw new Error('DEV_STANDARD_ARCHIVE_UNAVAILABLE'); },
        });
        const terminal = { claim: vi.fn(), complete: vi.fn(), fail: vi.fn() };
        const infer = vi.fn();
        await expect(runPrecheckoutBlite(PREFLIGHT, { terminalStore: terminal, infer }))
            .rejects.toThrow('DEV_STANDARD_ARCHIVE_UNAVAILABLE');
        expect(terminal.claim).not.toHaveBeenCalled();
        expect(infer).not.toHaveBeenCalled();
    });

    it('emits an inference failure only after a null result is durably failed', async () => {
        const terminal = {
            claim: vi.fn(async () => ({
                disposition: 'claimed' as const,
                leaseToken: LEASE,
                source,
                submittedAt,
                deadlineAt: '2026-08-13T00:01:00.000Z',
                followersCount: 1_200,
                followingCount: 900,
            })),
            complete: vi.fn(async () => true),
            fail: vi.fn(async () => true),
        };
        const telemetry = observability();

        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: terminal,
            geminiLeaseStore: sharedGeminiLeaseStore() as never,
            infer: vi.fn(async () => null),
            observability: telemetry,
            now: () => Date.parse(submittedAt) + 1_000,
        })).resolves.toBe('failed');

        expect(terminal.fail).toHaveBeenCalledWith({
            preflightId: PREFLIGHT,
            leaseToken: LEASE,
            reason: 'inference_response_invalid',
        });
        expect(telemetry.inferenceFailed).toHaveBeenCalledWith('invalid');
    });

    it.each([72_000, 86_000])('terminalizes at %s ms when there is too little inference time', async elapsedMs => {
        const terminal = {
            claim: vi.fn(async () => ({
                disposition: 'claimed' as const,
                leaseToken: LEASE,
                source,
                submittedAt,
                deadlineAt: '2026-08-13T00:01:00.000Z',
                followersCount: 1_200,
                followingCount: 900,
            })),
            complete: vi.fn(async () => true),
            fail: vi.fn(async () => true),
        };
        const infer = vi.fn();
        const telemetry = observability();

        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: terminal,
            infer,
            observability: telemetry,
            now: () => Date.parse(submittedAt) + elapsedMs,
        })).resolves.toBe('failed');
        expect(infer).not.toHaveBeenCalled();
        expect(terminal.fail).toHaveBeenCalledWith({
            preflightId: PREFLIGHT,
            leaseToken: LEASE,
            reason: 'inference_timeout',
        });
        expect(telemetry.inferenceFailed).toHaveBeenCalledWith('timeout');
    });

    it('returns retryable capacity_pending after each durable rearm and eventually completes within T+86', async () => {
        const claims = [1, 2, 3].map((index) => ({
            disposition: 'claimed' as const,
            leaseToken: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${index}`,
            source,
            submittedAt,
            deadlineAt: '2026-08-13T00:01:00.000Z',
            followersCount: 1_200,
            followingCount: 900,
        }));
        const events: string[] = [];
        const terminal = {
            claim: vi.fn(async () => claims.shift() ?? { disposition: 'pending' as const }),
            complete: vi.fn(async () => {
                events.push('complete');
                return true;
            }),
            fail: vi.fn(async () => true),
            deferCapacity: vi.fn(async ({ leaseToken }: { leaseToken: string }) => {
                events.push(`defer:${leaseToken.slice(-1)}`);
                return true;
            }),
        };
        const geminiLeaseStore = {
            acquire: vi.fn()
                .mockRejectedValueOnce(new AnalysisV2AiCapacityPendingError())
                .mockRejectedValueOnce(new AnalysisV2AiCapacityPendingError())
                .mockResolvedValueOnce(GEMINI_LEASE),
            release: vi.fn(async () => {
                events.push('release');
            }),
        };
        const infer = vi.fn(async () => {
            events.push('infer');
            return dto;
        });

        const options = {
            terminalStore: terminal,
            geminiLeaseStore: geminiLeaseStore as never,
            infer,
            env: { ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true' },
            now: () => Date.parse(submittedAt) + 1_000,
        };
        await expect(runPrecheckoutBlite(PREFLIGHT, options)).resolves.toBe('capacity_pending');
        await expect(runPrecheckoutBlite(PREFLIGHT, options)).resolves.toBe('capacity_pending');
        await expect(runPrecheckoutBlite(PREFLIGHT, options)).resolves.toBe('complete');

        expect(terminal.deferCapacity).toHaveBeenCalledTimes(2);
        expect(infer).toHaveBeenCalledTimes(1);
        expect(terminal.complete).toHaveBeenCalledTimes(1);
        expect(geminiLeaseStore.release).toHaveBeenCalledOnce();
        expect(events).toEqual([
            'defer:1',
            'defer:2',
            'infer',
            'complete',
            'release',
        ]);
    });

    it('rearms the B-lite cache before releasing a slot after a budget rollback', async () => {
        const terminal = {
            claim: vi.fn().mockResolvedValue({ disposition: 'claimed', leaseToken: LEASE, source,
                submittedAt, deadlineAt: '2026-08-13T00:01:00.000Z', followersCount: 40, followingCount: 30 }),
            deferCapacity: vi.fn().mockResolvedValue(true),
            complete: vi.fn(), fail: vi.fn(),
        };
        const slots = sharedGeminiLeaseStore();
        const infer = vi.fn().mockRejectedValue(new DevLiveVertexBudgetReservationPendingError());
        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: terminal, geminiLeaseStore: slots as never, infer,
            now: () => Date.parse(submittedAt) + 1_000,
        })).resolves.toBe('capacity_pending');
        expect(terminal.deferCapacity).toHaveBeenCalledOnce();
        expect(slots.release).toHaveBeenCalledOnce();
        expect(terminal.deferCapacity.mock.invocationCallOrder[0]).toBeLessThan(slots.release.mock.invocationCallOrder[0]);
        expect(terminal.complete).not.toHaveBeenCalled();
        expect(terminal.fail).not.toHaveBeenCalled();
    });

    it('keeps the Gemini fence when complete returns false or throws an ambiguous persistence error', async () => {
        const makeTerminal = (complete: () => Promise<boolean>) => ({
            claim: vi.fn(async () => ({
                disposition: 'claimed' as const,
                leaseToken: LEASE,
                source,
                submittedAt,
                deadlineAt: '2026-08-13T00:01:00.000Z',
                followersCount: 1_200,
                followingCount: 900,
            })),
            complete: vi.fn(complete),
            fail: vi.fn(async () => true),
        });

        const falseTerminal = makeTerminal(async () => false);
        const falseStore = {
            acquire: vi.fn(async () => GEMINI_LEASE),
            release: vi.fn(async () => undefined),
        };
        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: falseTerminal,
            geminiLeaseStore: falseStore as never,
            infer: vi.fn(async () => dto),
            env: { ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true' },
            now: () => Date.parse(submittedAt) + 1_000,
        })).resolves.toBe('pending');
        expect(falseStore.release).not.toHaveBeenCalled();

        const persistenceError = new Error('unknown checkpoint response');
        const unknownTerminal = makeTerminal(async () => {
            throw persistenceError;
        });
        const unknownStore = {
            acquire: vi.fn(async () => GEMINI_LEASE),
            release: vi.fn(async () => undefined),
        };
        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: unknownTerminal,
            geminiLeaseStore: unknownStore as never,
            infer: vi.fn(async () => dto),
            env: { ANALYSIS_PROVIDER_ADMISSION_ENABLED: 'true' },
            now: () => Date.parse(submittedAt) + 1_000,
        })).rejects.toBe(persistenceError);
        expect(unknownStore.release).not.toHaveBeenCalled();
    });

    it('returns retryable pending and keeps the Gemini fence when failure CAS is ambiguous', async () => {
        const makeTerminal = (fail: () => Promise<boolean>) => ({
            claim: vi.fn(async () => ({
                disposition: 'claimed' as const,
                leaseToken: LEASE,
                source,
                submittedAt,
                deadlineAt: '2026-08-13T00:01:00.000Z',
                followersCount: 1_200,
                followingCount: 900,
            })),
            complete: vi.fn(async () => true),
            fail: vi.fn(fail),
        });

        const falseTerminal = makeTerminal(async () => false);
        const falseStore = {
            acquire: vi.fn(async () => GEMINI_LEASE),
            release: vi.fn(async () => undefined),
        };
        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: falseTerminal,
            geminiLeaseStore: falseStore as never,
            infer: vi.fn(async () => null),
            now: () => Date.parse(submittedAt) + 1_000,
        })).resolves.toBe('pending');
        expect(falseTerminal.fail).toHaveBeenCalledOnce();
        expect(falseStore.release).not.toHaveBeenCalled();

        const unknownTerminal = makeTerminal(async () => {
            throw new Error('unknown terminal persistence result');
        });
        const unknownStore = {
            acquire: vi.fn(async () => GEMINI_LEASE),
            release: vi.fn(async () => undefined),
        };
        await expect(runPrecheckoutBlite(PREFLIGHT, {
            terminalStore: unknownTerminal,
            geminiLeaseStore: unknownStore as never,
            infer: vi.fn(async () => null),
            now: () => Date.parse(submittedAt) + 86_000,
        })).resolves.toBe('pending');
        expect(unknownTerminal.fail).toHaveBeenCalledOnce();
        expect(unknownStore.release).not.toHaveBeenCalled();
    });
});
