import { describe, expect, it, vi } from 'vitest';
import { createRetainedBasicProfileRecovery } from '@/lib/services/analysis/v2-paid-coupon-media-recovery';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc } }));

const candidate = 'candidate:' + 'a'.repeat(40);
const finalBatch = {
    requestId: '14202300-0000-4000-8000-000000000001',
    jobKey: 'track:profile-ai:batch:4',
    claimToken: '14202300-0000-4000-8000-000000000002',
    jobInputHash: 'b'.repeat(64),
};
const emptyFirstCalls = {
    continuation: true,
    revisions: [],
    triage: [],
    featureOperations: [],
    resolverOperations: [],
    legacyBundleRepairs: [],
    virginCandidates: [],
    unavailableCandidates: [candidate],
};
const recovery = () => createRetainedBasicProfileRecovery({ persistBundle: vi.fn(), loadBundle: vi.fn() });

describe('retained Basic profile continuation', () => {
    it('accepts the verified 14:20 final batch and keeps its candidate unavailable', async () => {
        rpc.mockResolvedValueOnce({ data: { ...emptyFirstCalls, scope: 'paid-basic-142023' }, error: null });
        await expect(recovery().load(finalBatch)).resolves.toMatchObject({
            virginCandidates: new Set(),
            unavailableCandidates: new Set([candidate]),
            acceptedAccountsByCandidate: new Map(),
            history: { retainedOnly: true, featureOperations: new Set(), resolverOperations: new Set() },
        });
    });

    it('keeps the ordinary continuation rule for an empty first-call batch', async () => {
        rpc.mockResolvedValueOnce({ data: emptyFirstCalls, error: null });
        await expect(recovery().load(finalBatch)).rejects.toMatchObject({ name: 'ZodError' });
    });

    it('rejects a scoped payload for another batch or one that contains a model operation', async () => {
        rpc.mockResolvedValueOnce({ data: { ...emptyFirstCalls, scope: 'paid-basic-142023' }, error: null });
        await expect(recovery().load({ ...finalBatch, jobKey: 'track:profile-ai:batch:3' }))
            .rejects.toThrow('PAID_BASIC_142023_PROFILE_BATCH_DRIFT');
        rpc.mockResolvedValueOnce({
            data: { ...emptyFirstCalls, scope: 'paid-basic-142023', featureOperations: ['feature-analysis:' + 'b'.repeat(64)] },
            error: null,
        });
        await expect(recovery().load(finalBatch)).rejects.toMatchObject({ name: 'ZodError' });
    });
});

describe('retained Standard profile continuation', () => {
    const protectedCandidates = ['c', 'd', 'e', 'f'].map(value => 'candidate:' + value.repeat(40));
    const payload = {
        ...emptyFirstCalls, scope: 'paid-standard-005408',
        unavailableCandidates: protectedCandidates,
    } as const;
    const protectedBatch = { ...finalBatch, jobKey: 'track:profile-ai:batch:6' };

    it('keeps all four Standard candidates unavailable without introducing model calls', async () => {
        rpc.mockResolvedValueOnce({ data: payload, error: null });
        await expect(recovery().load(protectedBatch)).resolves.toMatchObject({
            virginCandidates: new Set(),
            unavailableCandidates: new Set(protectedCandidates),
            history: { retainedOnly: true, featureOperations: new Set(), resolverOperations: new Set() },
        });
    });

    it('rejects a protected Standard payload in any new first-call batch', async () => {
        rpc.mockResolvedValueOnce({ data: payload, error: null });
        await expect(recovery().load({ ...protectedBatch, jobKey: 'track:profile-ai:batch:5' }))
            .rejects.toThrow('PAID_STANDARD_005408_PROFILE_BATCH_DRIFT');
    });
});
