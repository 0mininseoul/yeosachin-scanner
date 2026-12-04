import { describe, expect, it, vi } from 'vitest';
import { createRetainedBasicProfileRecovery } from '@/lib/services/analysis/v2-paid-coupon-media-recovery';
import { reverseLikeMaximumCharge } from '@/lib/services/analysis/v2-apify-operation-costs';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc } }));

const candidate = (index: number) => `candidate:${index.toString(16).padStart(40, '0')}`;
const request = {
    requestId: '00100000-0000-4000-8000-000000000001',
    jobKey: 'track:profile-ai:batch:2',
    claimToken: '00100000-0000-4000-8000-000000000002',
    jobInputHash: 'a'.repeat(64),
};
const media = () => createRetainedBasicProfileRecovery({
    persistBundle: vi.fn(),
    loadBundle: vi.fn(),
});
const payload = (virginCount: number, unavailableCount: number) => ({
    continuation: true,
    revisions: [],
    triage: [],
    featureOperations: [],
    resolverOperations: [],
    virginCandidates: Array.from({ length: virginCount }, (_, index) => candidate(index + 30)),
    unavailableCandidates: Array.from({ length: unavailableCount }, (_, index) => candidate(index)),
});

describe('01:03:51 Basic recovery contract rehearsal', () => {
    it('accepts the existing mixed virgin and unavailable continuation', async () => {
        rpc.mockResolvedValueOnce({ data: payload(1, 28), error: null });
        await expect(media().load(request)).resolves.toMatchObject({
            virginCandidates: new Set([candidate(30)]),
            unavailableCandidates: new Set(payload(1, 28).unavailableCandidates),
        });
    });

    it('rejects the wholly protected 29-profile B2 batch on the existing continuation contract', async () => {
        rpc.mockResolvedValueOnce({ data: payload(0, 29), error: null });
        await expect(media().load(request)).rejects.toMatchObject({ name: 'ZodError' });
    });

    it('accepts the protected batch only when the dedicated successor marks the proof', async () => {
        rpc.mockResolvedValueOnce({ data: { ...payload(0, 29), scope: 'paid-basic-010351' }, error: null });
        await expect(media().load(request)).resolves.toMatchObject({
            virginCandidates: new Set(),
            unavailableCandidates: new Set(payload(0, 29).unavailableCandidates),
        });
    });

    it('keeps the native first reverse-like collection within the current default bound', () => {
        expect(reverseLikeMaximumCharge(10, {})).toBe(1.55);
        expect(() => reverseLikeMaximumCharge(10, {
            APIFY_LIKERS_MAX_ESTIMATED_COST_USD_PER_OPERATION: '1.50',
        })).toThrow('ANALYSIS_V2_REVERSE_LIKE_BUDGET_EXCEEDED');
    });
});
