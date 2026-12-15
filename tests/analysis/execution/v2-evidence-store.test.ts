import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
    PAID_RELATIONSHIP_COVERAGE_POLICY,
    RELATIONSHIP_COVERAGE_POLICY,
} from '@/lib/analysis/relationship-coverage-policy';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));

import {
    AnalysisV2EvidenceConflictError,
    AnalysisV2EvidenceFenceError,
    AnalysisV2RelationshipIncompleteError,
    ANALYSIS_V2_EVIDENCE_DATABASE_NAMES,
    ANALYSIS_V2_EVIDENCE_PURGE_DESIGN,
    canonicalizeAnalysisV2TargetEvidenceRows,
    canonicalizeAnalysisV2TargetEvidenceSource,
    createAnalysisV2EvidenceStore,
    createAnalysisV2RelationshipNotApplicableInputHash,
    createAnalysisV2RelationshipResultHash,
    createAnalysisV2TargetEvidenceResultHash,
    deriveAnalysisV2MutualRows,
    type AnalysisV2EvidenceSupabaseClient,
    type AnalysisV2RelationshipRowInput,
    type AnalysisV2TargetEvidenceSourceInput,
    type AnalysisV2TargetEvidenceRowInput,
} from '../../../lib/services/analysis/v2-evidence-store';

// gitleaks:allow -- deterministic UUID fixtures
const requestId = '11111111-1111-4111-8111-111111111111';
const claimToken = '22222222-2222-4222-8222-222222222222';
const relationshipJobKey = 'track:relationships:collect';
const targetJobKey = 'track:target-evidence:collect';
const inputHash = 'a'.repeat(64);
const jobInputHash = 'e'.repeat(64);

function relationshipRows(count: number): AnalysisV2RelationshipRowInput[] {
    return Array.from({ length: count }, (_, index) => ({
        username: `user_${index.toString().padStart(4, '0')}`,
        isPrivate: false,
        isVerified: index % 10 === 0,
    }));
}

function rpcClient() {
    const rpc = vi.fn();
    return {
        rpc,
        client: { rpc } as AnalysisV2EvidenceSupabaseClient,
    };
}

function validOperationKey(side: 'followers' | 'following'): string {
    return `relationship-${side}:${side === 'followers' ? 'b'.repeat(64) : 'c'.repeat(64)}`;
}

function sideResponse(
    side: 'followers' | 'following',
    rows: readonly AnalysisV2RelationshipRowInput[],
    declaredCount = rows.length
) {
    return {
        side,
        sourceStatus: declaredCount === 0 ? 'not_applicable' : 'collected',
        revision: 1,
        declaredCount,
        collectedCount: rows.length,
        coverageBps: declaredCount === 0
            ? 10_000
            : Math.floor(rows.length * 10_000 / declaredCount),
        inputHash: declaredCount === 0
            ? createAnalysisV2RelationshipNotApplicableInputHash(side)
            : inputHash,
        resultHash: createAnalysisV2RelationshipResultHash(side, rows),
    };
}

function targetRows(): AnalysisV2TargetEvidenceRowInput[] {
    return [
        {
            actorUsername: 'candidate.one',
            postId: 'post-1',
            signal: 'target_post_like',
            sourceInteractionId: 'like-1',
        },
        {
            actorUsername: 'candidate.two',
            postId: 'post-2',
            signal: 'target_post_comment',
            sourceInteractionId: 'comment-1',
            occurredAt: '2026-07-13T12:00:00.000Z',
            content: '  <b>hello</b>\u0000   world  ',
        },
    ];
}

function targetSourceInputs(
    rows: readonly AnalysisV2TargetEvidenceRowInput[]
): {
    likerSource: AnalysisV2TargetEvidenceSourceInput;
    commentSource: AnalysisV2TargetEvidenceSourceInput;
} {
    function source(
        signal: 'target_post_like' | 'target_post_comment'
    ): AnalysisV2TargetEvidenceSourceInput {
        const requestedLimit = signal === 'target_post_like' ? 150 : 15;
        const counts = new Map<string, number>();
        rows.filter(row => row.signal === signal).forEach((row) => {
            counts.set(row.postId, (counts.get(row.postId) ?? 0) + 1);
        });
        if (counts.size === 0) return { status: 'not_applicable', inputHash };
        const operationKind = signal === 'target_post_like'
            ? 'target-likers'
            : 'target-comments';
        return {
            status: 'collected',
            inputHash,
            provider: 'apify',
            providerRunId: signal === 'target_post_like' ? 'LikerRun1234' : 'CommentRun12',
            providerOperationKey: `${operationKind}:${signal === 'target_post_like'
                ? '6'.repeat(64)
                : '7'.repeat(64)}`,
            providerCredentialSlot: 'secondary',
            coverage: [...counts].map(([postId, returnedCount]) => ({
                postId,
                declaredCount: returnedCount,
                returnedCount,
                requestedLimit,
            })),
        };
    }
    return {
        likerSource: source('target_post_like'),
        commentSource: source('target_post_comment'),
    };
}

function canonicalTargetSources(rows: readonly AnalysisV2TargetEvidenceRowInput[]) {
    const sources = targetSourceInputs(rows);
    return {
        likerSource: canonicalizeAnalysisV2TargetEvidenceSource(
            'target_post_like', sources.likerSource
        ),
        commentSource: canonicalizeAnalysisV2TargetEvidenceSource(
            'target_post_comment', sources.commentSource
        ),
    };
}

describe('analysis V2 evidence store', () => {
    it('reads a one-name last profile batch with the current claim', async () => {
        const { client, rpc } = rpcClient();
        rpc.mockResolvedValue({ data: ['candidate.one'], error: null });
        const jobKey = 'track:profiles:batch:13';
        await expect(createAnalysisV2EvidenceStore(client).loadProfileBatchUsernames!({
            requestId, jobKey, claimToken, jobInputHash,
        })).resolves.toEqual(['candidate.one']);
        expect(rpc).toHaveBeenCalledWith('load_analysis_v2_profile_batch_usernames', {
            p_request_id: requestId, p_job_key: jobKey, p_claim_token: claimToken,
            p_job_input_hash: jobInputHash,
        });
        rpc.mockResolvedValue({ data: null, error: null });
        await expect(createAnalysisV2EvidenceStore(client).loadProfileBatchUsernames!({
            requestId, jobKey, claimToken, jobInputHash,
        })).rejects.toBeInstanceOf(AnalysisV2EvidenceFenceError);
    });

    it('preserves an extended V2 credential slot in target evidence', () => {
        expect(canonicalizeAnalysisV2TargetEvidenceSource('target_post_like', {
            status: 'collected',
            inputHash,
            provider: 'apify',
            providerRunId: 'LikerRun1234',
            providerOperationKey: `target-likers:${'6'.repeat(64)}`,
            providerCredentialSlot: 'quaternary',
            coverage: [{
                postId: 'post-1',
                declaredCount: 1,
                returnedCount: 1,
                requestedLimit: 150,
            }],
        })).toMatchObject({ providerCredentialSlot: 'quaternary' });
    });

    it('preserves a separate selfhosted_auth receipt as target evidence provenance', () => {
        expect(canonicalizeAnalysisV2TargetEvidenceSource('target_post_like', {
            status: 'collected',
            inputHash,
            provider: 'selfhosted_auth',
            providerRunId: '0123456789abcdef0123456789abcdef',
            providerOperationKey: `target-likers:${'6'.repeat(64)}`,
            providerCredentialSlot: 'primary',
            coverage: [{
                postId: 'post-1',
                declaredCount: 1,
                returnedCount: 1,
                requestedLimit: 150,
            }],
        })).toMatchObject({
            provider: 'selfhosted_auth',
            providerRunId: '0123456789abcdef0123456789abcdef',
            providerCredentialSlot: 'primary',
        });
    });

    it('preserves all 1200 mutuals while limiting only detailed public screening to 900', () => {
        const followers = relationshipRows(1_200);
        const following = [...followers].reverse();
        const mutual = deriveAnalysisV2MutualRows({
            followers,
            following,
            excludedUsername: null,
            detailedMutualLimit: 900,
        });

        expect(mutual).toHaveLength(1_200);
        expect(mutual.filter(row => row.detailedOrdinal !== null)).toHaveLength(900);
        expect(mutual[0]).toMatchObject({
            username: 'user_1199',
            mutualOrdinal: 1,
            followingOrdinal: 1,
            detailedOrdinal: 1,
        });
        expect(mutual[899]?.detailedOrdinal).toBe(900);
        expect(mutual[900]?.detailedOrdinal).toBeNull();
        expect(mutual.at(-1)?.username).toBe('user_0000');
    });

    it('preserves all 1500 mutuals while limiting detailed public screening to 1200', () => {
        const followers = relationshipRows(1_500);
        const following = [...followers].reverse();
        const mutual = deriveAnalysisV2MutualRows({
            followers,
            following,
            excludedUsername: null,
            detailedMutualLimit: 1_200,
        });

        expect(mutual).toHaveLength(1_500);
        expect(mutual.filter(row => row.detailedOrdinal !== null)).toHaveLength(1_200);
        expect(mutual.at(-1)).toMatchObject({ mutualOrdinal: 1_500, followingOrdinal: 1_500 });
        expect(mutual[1_199]?.detailedOrdinal).toBe(1_200);
        expect(mutual[1_200]?.detailedOrdinal).toBeNull();
    });

    it('applies girlfriend exclusion before freezing ordinals and keeps every private mutual', () => {
        const followers = relationshipRows(1_200);
        const following = followers.map((row, index) => ({
            ...row,
            isPrivate: index < 1_000,
        }));
        const mutual = deriveAnalysisV2MutualRows({
            followers,
            following,
            excludedUsername: 'USER_0500',
            detailedMutualLimit: 900,
        });

        expect(mutual).toHaveLength(1_199);
        expect(mutual.some(row => row.username === 'user_0500')).toBe(false);
        expect(mutual.filter(row => row.isPrivate)).toHaveLength(999);
        expect(mutual.filter(row => row.detailedOrdinal !== null)).toHaveLength(200);
        expect(mutual.every((row, index) => row.mutualOrdinal === index + 1)).toBe(true);
        expect(mutual.filter(row => row.isPrivate)
            .every(row => row.detailedOrdinal === null)).toBe(true);
    });

    it('creates deterministic ordered relationship hashes', () => {
        const rows = relationshipRows(3);
        const original = createAnalysisV2RelationshipResultHash('following', rows);
        const replay = createAnalysisV2RelationshipResultHash('following', rows);
        const reordered = createAnalysisV2RelationshipResultHash(
            'following',
            [...rows].reverse()
        );
        const otherSide = createAnalysisV2RelationshipResultHash('followers', rows);

        expect(original).toMatch(/^[0-9a-f]{64}$/);
        expect(replay).toBe(original);
        expect(reordered).not.toBe(original);
        expect(otherSide).not.toBe(original);
        expect(original).not.toContain('user_0000');
    });

    it('keeps sanitized private names and profile images inside the immutable result', () => {
        const followers: AnalysisV2RelationshipRowInput[] = [{
            username: 'private.friend',
            isPrivate: true,
            isVerified: false,
            fullName: '  Kim\u0000\u0091   Mina\u0085  ',
            profilePicUrl: 'https://cdn.example.com/private.jpg',
        }];
        const following: AnalysisV2RelationshipRowInput[] = [{
            username: 'private.friend',
            isPrivate: true,
            isVerified: false,
        }];
        const mutual = deriveAnalysisV2MutualRows({
            followers,
            following,
            excludedUsername: null,
            detailedMutualLimit: 300,
        });

        expect(mutual).toEqual([expect.objectContaining({
            username: 'private.friend',
            fullName: 'Kim Mina',
            profilePicUrl: 'https://cdn.example.com/private.jpg',
            isPrivate: true,
            detailedOrdinal: null,
        })]);
        expect(createAnalysisV2RelationshipResultHash('followers', followers)).not.toBe(
            createAnalysisV2RelationshipResultHash('followers', [{
                ...followers[0]!,
                fullName: 'Kim Minji',
            }])
        );
    });

    it('rejects duplicate, overflowing, and below-99-percent relationship sets before RPC', async () => {
        const { rpc, client } = rpcClient();
        const store = createAnalysisV2EvidenceStore(client);
        const base = {
            requestId,
            jobKey: relationshipJobKey,
            claimToken,
            jobInputHash,
            side: 'followers' as const,
            source: {
                status: 'collected' as const,
                inputHash,
                provider: 'apify' as const,
                providerRunId: 'ApifyRun1234',
                providerOperationKey: validOperationKey('followers'),
            },
        };

        await expect(store.checkpointRelationshipSide({
            ...base,
            declaredCount: 232,
            rows: relationshipRows(229),
        })).rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        await expect(store.checkpointRelationshipSide({
            ...base,
            declaredCount: 2,
            rows: [relationshipRows(1)[0]!, relationshipRows(1)[0]!],
        })).rejects.toThrow('duplicate relationship username');
        await expect(store.checkpointRelationshipSide({
            ...base,
            declaredCount: 1_200,
            rows: relationshipRows(1_201),
        })).rejects.toThrow();
        expect(rpc).not.toHaveBeenCalled();
    });

    it('requires the database policy marker before accepting a marked side below 99 percent', async () => {
        const { rpc, client } = rpcClient();
        const store = createAnalysisV2EvidenceStore(client);
        const rows = relationshipRows(90);
        const input = {
            requestId, jobKey: relationshipJobKey, claimToken, jobInputHash,
            side: 'followers' as const, declaredCount: 100, rows,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
            source: { status: 'collected' as const, inputHash, provider: 'apify' as const,
                providerRunId: 'ApifyRun1234', providerOperationKey: validOperationKey('followers') },
        };
        await expect(store.checkpointRelationshipSide({ ...input, rows: rows.slice(1) }))
            .rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        expect(rpc).not.toHaveBeenCalled();
        const response = sideResponse('followers', rows, 100);
        rpc.mockResolvedValueOnce({ data: response, error: null });
        await expect(store.checkpointRelationshipSide(input)).rejects.toThrow('invalid relationship side checkpoint response');
        rpc.mockResolvedValueOnce({
            data: { ...response, relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY }, error: null,
        });
        await expect(store.checkpointRelationshipSide(input)).resolves.toMatchObject({
            collectedCount: 90, coverageBps: 9000, relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
        });
    });

    it('accepts a side at the paid 95 percent floor without any waiver and rejects one below it', async () => {
        const { rpc, client } = rpcClient();
        const store = createAnalysisV2EvidenceStore(client);
        const rows = relationshipRows(950);
        const input = {
            requestId, jobKey: relationshipJobKey, claimToken, jobInputHash,
            side: 'followers' as const, declaredCount: 1_000, rows,
            relationshipCoveragePolicy: PAID_RELATIONSHIP_COVERAGE_POLICY,
            source: { status: 'collected' as const, inputHash, provider: 'apify' as const,
                providerRunId: 'ApifyRun1234', providerOperationKey: validOperationKey('followers') },
        };
        await expect(store.checkpointRelationshipSide({ ...input, rows: relationshipRows(949) }))
            .rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        // Under the old policy 950 of 1,000 is below the 990 floor.
        await expect(store.checkpointRelationshipSide({
            ...input, relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
        })).rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        expect(rpc).not.toHaveBeenCalled();
        const response = sideResponse('followers', rows, 1_000);
        expect(response.coverageBps).toBe(9_500);
        rpc.mockResolvedValueOnce({
            data: { ...response, relationshipCoveragePolicy: PAID_RELATIONSHIP_COVERAGE_POLICY }, error: null,
        });
        await expect(store.checkpointRelationshipSide(input)).resolves.toMatchObject({
            collectedCount: 950, coverageBps: 9_500, relationshipCoveragePolicy: PAID_RELATIONSHIP_COVERAGE_POLICY,
        });
        rpc.mockResolvedValueOnce({
            data: { ...sideResponse('followers', relationshipRows(949), 1_000),
                relationshipCoveragePolicy: PAID_RELATIONSHIP_COVERAGE_POLICY }, error: null,
        });
        await expect(store.checkpointRelationshipSide({ ...input, rows: rows.slice(0, 949) }))
            .rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
    });

    it('accepts a 1,500 declared side at the paid 95 percent floor and rejects one past the side limit', async () => {
        const { rpc, client } = rpcClient();
        const store = createAnalysisV2EvidenceStore(client);
        const rows = relationshipRows(1_425);
        const input = {
            requestId, jobKey: relationshipJobKey, claimToken, jobInputHash,
            side: 'followers' as const, declaredCount: 1_500, rows,
            relationshipCoveragePolicy: PAID_RELATIONSHIP_COVERAGE_POLICY,
            source: { status: 'collected' as const, inputHash, provider: 'apify' as const,
                providerRunId: 'ApifyRun1234', providerOperationKey: validOperationKey('followers') },
        };
        const response = sideResponse('followers', rows, 1_500);
        expect(response.coverageBps).toBe(9_500);
        rpc.mockResolvedValueOnce({
            data: { ...response, relationshipCoveragePolicy: PAID_RELATIONSHIP_COVERAGE_POLICY }, error: null,
        });
        await expect(store.checkpointRelationshipSide(input)).resolves.toMatchObject({
            declaredCount: 1_500, collectedCount: 1_425, coverageBps: 9_500,
        });
        await expect(store.checkpointRelationshipSide({ ...input, rows: relationshipRows(1_424) }))
            .rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        await expect(store.checkpointRelationshipSide({ ...input, declaredCount: 1_501 })).rejects.toThrow();
        await expect(store.checkpointRelationshipSide({
            ...input, declaredCount: 1_500, rows: relationshipRows(1_501),
        })).rejects.toThrow();
        expect(rpc).toHaveBeenCalledTimes(1);
    });

    describe('Pro-sized relationship staging snapshot', () => {
        function proSnapshot() {
            const base = (count: number) => relationshipRows(count).map(row => ({
                ...row, isPrivate: Number(row.username.slice(5)) >= 1_300, fullName: null, profilePicUrl: null,
            }));
            const followerRows = base(1_500);
            const followingRows = [...base(1_500)].reverse();
            const stagedSide = (side: 'followers' | 'following', rows: typeof followerRows) => ({
                ...sideResponse(side, rows, rows.length), rows, provider: 'apify',
                providerCredentialSlot: 'secondary', providerRunId: 'ApifyRun1234',
                providerOperationKey: validOperationKey(side),
            });
            const followers = stagedSide('followers', followerRows);
            const following = stagedSide('following', followingRows);
            const mutualRows = deriveAnalysisV2MutualRows({
                followers: followerRows, following: followingRows, excludedUsername: null, detailedMutualLimit: 1_200,
            });
            const digest = (value: string) => createHash('sha256').update(value).digest('hex');
            const exclusionDecisionHash = digest('analysis-v2-girlfriend-exclusion-v1\nskip');
            const lengthPrefixed = (value: string) => `${Buffer.byteLength(value, 'utf8')}:${value}`;
            const material = mutualRows.map(row => [
                row.mutualOrdinal, row.followingOrdinal, lengthPrefixed(row.username), row.isPrivate ? 1 : 0,
                row.isVerified ? 1 : 0, lengthPrefixed(row.fullName ?? ''), lengthPrefixed(row.profilePicUrl ?? ''),
                row.detailedOrdinal ?? '',
            ].join('|')).join('\n');
            const resultHash = digest(['analysis-v2-relationship-freeze-v2', followers.resultHash, following.resultHash,
                exclusionDecisionHash, 1_200, material].join('\n'));
            const privateRows = mutualRows.filter(row => row.isPrivate);
            return {
                requestId, jobKey: relationshipJobKey, excludedUsername: null, detailedMutualLimit: 1_200,
                followers, following, mutualRows, privateMutualRows: privateRows,
                privateMutualUsernames: privateRows.map(row => row.username),
                detailedPublicUsernames: mutualRows.filter(row => row.detailedOrdinal !== null).map(row => row.username),
                manifest: { revision: 1, resultHash, exclusionDecisionHash, followersResultHash: followers.resultHash,
                    followingResultHash: following.resultHash, mutualCount: 1_500, publicCount: 1_300, privateCount: 200,
                    detailedPublicCount: 1_200, unscreenedPublicCount: 100 },
            };
        }

        it('loads 1,500 mutual rows with 1,200 detailed usernames and rejects 1,501 rows', async () => {
            const { rpc, client } = rpcClient();
            const store = createAnalysisV2EvidenceStore(client);
            const key = { requestId, jobKey: relationshipJobKey };
            rpc.mockResolvedValueOnce({ data: proSnapshot(), error: null });
            await expect(store.loadRelationshipStaging(key)).resolves.toMatchObject({
                detailedMutualLimit: 1_200,
                manifest: { mutualCount: 1_500, detailedPublicCount: 1_200 },
            });
            const snapshot = proSnapshot();
            rpc.mockResolvedValueOnce({
                data: { ...snapshot, mutualRows: [...snapshot.mutualRows, snapshot.mutualRows[0]] }, error: null,
            });
            await expect(store.loadRelationshipStaging(key)).rejects.toThrow('invalid relationship staging load response');
            rpc.mockResolvedValueOnce({
                data: { ...snapshot, detailedPublicUsernames: [...snapshot.detailedPublicUsernames, 'extra_user'] },
                error: null,
            });
            await expect(store.loadRelationshipStaging(key)).rejects.toThrow('relationship staging');
        });

        it('freezes a 1,500 mutual manifest under the 1,200 detailed limit', async () => {
            const { rpc, client } = rpcClient();
            const response = {
                revision: 1, resultHash: '1'.repeat(64), exclusionDecisionHash: '2'.repeat(64),
                followersResultHash: '3'.repeat(64), followingResultHash: '4'.repeat(64),
                mutualCount: 1_500, publicCount: 1_300, privateCount: 200,
                detailedPublicCount: 1_200, unscreenedPublicCount: 100,
            };
            rpc.mockResolvedValueOnce({ data: response, error: null });
            const store = createAnalysisV2EvidenceStore(client);
            await expect(store.freezeRelationships({
                requestId, jobKey: relationshipJobKey, claimToken, jobInputHash, detailedMutualLimit: 1_200,
            })).resolves.toEqual(response);
            await expect(store.freezeRelationships({
                requestId, jobKey: relationshipJobKey, claimToken, jobInputHash, detailedMutualLimit: 1_000 as 900,
            })).rejects.toThrow();
        });
    });

    const approvedFollowerShortfalls = [
        { marker: 'paidBasic0251RetainedPair', declared: 380, collected: 376, coverageBps: 9894,
            followingDeclared: 357, followingCollected: 356 },
        { marker: 'paidBasic1850FollowerWaiver', declared: 193, collected: 191, coverageBps: 9896,
            followingDeclared: 343, followingCollected: 341 },
    ] as const;

    it.each(approvedFollowerShortfalls)(
        'requires the exact scoped follower count locally and in the database response ($marker)',
        async ({ marker, declared, collected, coverageBps }) => {
            const { rpc, client } = rpcClient();
            const store = createAnalysisV2EvidenceStore(client);
            const rows = relationshipRows(collected);
            const base = {
                requestId, jobKey: relationshipJobKey, claimToken, jobInputHash,
                side: 'followers' as const, declaredCount: declared, rows,
                source: { status: 'collected' as const, inputHash, provider: 'apify' as const,
                    providerRunId: 'ApifyRun1234', providerOperationKey: validOperationKey('followers') },
            };
            const permitted = { ...base, [marker]: true as const };
            await expect(store.checkpointRelationshipSide(base)).rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
            await expect(store.checkpointRelationshipSide({ ...permitted, rows: relationshipRows(collected - 1) }))
                .rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
            expect(rpc).not.toHaveBeenCalled();
            const response = sideResponse('followers', rows, declared);
            rpc.mockResolvedValueOnce({ data: response, error: null });
            await expect(store.checkpointRelationshipSide(permitted)).rejects.toThrow('invalid relationship side checkpoint response');
            rpc.mockResolvedValueOnce({ data: { ...response, [marker]: true }, error: null });
            await expect(store.checkpointRelationshipSide(permitted)).resolves.toMatchObject({
                collectedCount: collected, coverageBps, [marker]: true,
            });
            expect(rpc).toHaveBeenLastCalledWith(ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.checkpointRelationshipSideRpc,
                expect.objectContaining({ p_declared_count: declared, p_claim_token: claimToken }));
        },
    );

    it.each(approvedFollowerShortfalls)(
        'loads the authorized snapshot for downstream jobs without relaxing ordinary snapshots ($marker)',
        async ({ marker, declared, collected, coverageBps, followingDeclared, followingCollected }) => {
            const { rpc, client } = rpcClient();
            const store = createAnalysisV2EvidenceStore(client);
            const stagedSide = (side: 'followers' | 'following', count: number, declared: number) => {
                const rows = relationshipRows(count).map(row => ({ ...row, username: `${side}_${row.username}`,
                    fullName: null, profilePicUrl: null }));
                return { ...sideResponse(side, rows, declared), rows, provider: 'apify', providerCredentialSlot: 'secondary',
                    providerRunId: 'ApifyRun1234', providerOperationKey: validOperationKey(side) };
            };
            const followers = stagedSide('followers', collected, declared);
            const following = stagedSide('following', followingCollected, followingDeclared);
            const digest = (value: string) => createHash('sha256').update(value).digest('hex');
            const exclusionDecisionHash = digest('analysis-v2-girlfriend-exclusion-v1\nskip');
            const resultHash = digest(['analysis-v2-relationship-freeze-v2', followers.resultHash, following.resultHash,
                exclusionDecisionHash, 300, ''].join('\n'));
            const snapshot = {
                requestId, jobKey: relationshipJobKey, excludedUsername: null, detailedMutualLimit: 300,
                followers, following, mutualRows: [], detailedPublicUsernames: [], privateMutualUsernames: [], privateMutualRows: [],
                manifest: { revision: 1, resultHash, exclusionDecisionHash, followersResultHash: followers.resultHash,
                    followingResultHash: following.resultHash, mutualCount: 0, publicCount: 0, privateCount: 0,
                    detailedPublicCount: 0, unscreenedPublicCount: 0 },
            };
            const key = { requestId, jobKey: relationshipJobKey };
            rpc.mockResolvedValueOnce({ data: snapshot, error: null });
            await expect(store.loadRelationshipStaging(key)).rejects.toThrow('invalid relationship staging load response');
            rpc.mockResolvedValueOnce({
                data: { ...snapshot, followers: { ...followers, [marker]: true, providerCredentialSlot: 'primary' } },
                error: null,
            });
            await expect(store.loadRelationshipStaging(key)).rejects.toThrow('invalid relationship staging load response');
            rpc.mockResolvedValueOnce({ data: { ...snapshot, followers: { ...followers, [marker]: true } }, error: null });
            await expect(store.loadRelationshipStaging(key)).resolves.toMatchObject({
                followers: { collectedCount: collected, coverageBps }, following: { collectedCount: followingCollected },
            });
        },
    );

    it('accepts only the approved 193 of 209 following list locally and in the database response', async () => {
        const { rpc, client } = rpcClient();
        const store = createAnalysisV2EvidenceStore(client);
        const rows = relationshipRows(193);
        const base = {
            requestId, jobKey: relationshipJobKey, claimToken, jobInputHash,
            side: 'following' as const, declaredCount: 209, rows,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
            source: { status: 'collected' as const, inputHash, provider: 'apify' as const,
                providerRunId: 'ApifyRun1234', providerOperationKey: validOperationKey('following') },
        };
        const permitted = { ...base, paidBasic1843FollowingShortfall: true as const };
        const withoutPolicy = { ...permitted, relationshipCoveragePolicy: undefined };
        await expect(store.checkpointRelationshipSide(base)).rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        for (const drift of [
            { ...permitted, rows: relationshipRows(192) },
            { ...permitted, rows: relationshipRows(194) },
            { ...permitted, declaredCount: 210 },
            { ...permitted, side: 'followers' as const,
                source: { ...permitted.source, providerOperationKey: validOperationKey('followers') } },
            withoutPolicy,
            { ...permitted, paidBasic1850FollowerWaiver: true as const },
        ]) {
            await expect(store.checkpointRelationshipSide(drift)).rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        }
        expect(rpc).not.toHaveBeenCalled();
        const response = { ...sideResponse('following', rows, 209), relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY };
        rpc.mockResolvedValueOnce({ data: response, error: null });
        await expect(store.checkpointRelationshipSide(permitted)).rejects.toThrow('invalid relationship side checkpoint response');
        rpc.mockResolvedValueOnce({ data: { ...response, paidBasic1843FollowingShortfall: true }, error: null });
        await expect(store.checkpointRelationshipSide(permitted)).resolves.toMatchObject({
            collectedCount: 193, coverageBps: 9234, paidBasic1843FollowingShortfall: true,
        });
        expect(rpc).toHaveBeenLastCalledWith(ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.checkpointRelationshipSideRpc,
            expect.objectContaining({ p_declared_count: 209, p_claim_token: claimToken }));
    });

    it('commits a supplemented follower side through the two-receipt RPC', async () => {
        const rows = relationshipRows(2);
        const { rpc, client } = rpcClient();
        rpc.mockResolvedValueOnce({ data: sideResponse('followers', rows), error: null });
        const store = createAnalysisV2EvidenceStore(client);
        const primaryOperation = `relationship-followers:${'f'.repeat(64)}`;
        await expect(store.checkpointRelationshipSide({
            requestId, jobKey: relationshipJobKey, claimToken, jobInputHash,
            side: 'followers', declaredCount: 2, rows,
            source: {
                status: 'collected', inputHash, provider: 'apify',
                providerRunId: 'ApifyRun1234',
                providerOperationKey: validOperationKey('followers'),
                primaryProviderRun: { runId: 'PrimaryRun1234', operationKey: primaryOperation },
            },
        })).resolves.toEqual(sideResponse('followers', rows));
        expect(rpc).toHaveBeenCalledExactlyOnceWith(
            ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.checkpointSupplementedFollowersRpc,
            expect.objectContaining({
                p_provider_run_id: 'ApifyRun1234',
                p_primary_run_id: 'PrimaryRun1234',
                p_primary_operation_key: primaryOperation,
            })
        );
    });

    it('commits a merged relationship side through the two-run RPC and rejects a self-merge', async () => {
        const rows = relationshipRows(2);
        const { rpc, client } = rpcClient();
        rpc.mockResolvedValueOnce({ data: sideResponse('following', rows), error: null });
        const store = createAnalysisV2EvidenceStore(client);
        const earlierOperation = `relationship-following:${'e'.repeat(64)}`;
        const input = {
            requestId, jobKey: relationshipJobKey, claimToken, jobInputHash,
            side: 'following' as const, declaredCount: 2, rows,
            source: {
                status: 'collected' as const, inputHash, provider: 'apify' as const,
                providerRunId: 'ApifyRun1234',
                providerOperationKey: validOperationKey('following'),
                mergedProviderRun: { runId: 'EarlierRun1234', operationKey: earlierOperation },
            },
        };
        await expect(store.checkpointRelationshipSide(input)).resolves.toEqual(sideResponse('following', rows));
        expect(rpc).toHaveBeenCalledExactlyOnceWith(
            ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.checkpointMergedRelationshipRpc,
            expect.objectContaining({
                p_side: 'following',
                p_provider_run_id: 'ApifyRun1234',
                p_merged_run_id: 'EarlierRun1234',
                p_merged_operation_key: earlierOperation,
            })
        );
        for (const drift of [
            { ...input, source: { ...input.source, mergedProviderRun: { runId: 'ApifyRun1234', operationKey: earlierOperation } } },
            { ...input, source: { ...input.source, mergedProviderRun: { runId: 'EarlierRun1234', operationKey: input.source.providerOperationKey } } },
            { ...input, source: { ...input.source, primaryProviderRun: { runId: 'EarlierRun1234', operationKey: earlierOperation } } },
        ]) {
            await expect(store.checkpointRelationshipSide(drift)).rejects.toThrow();
        }
        await expect(store.checkpointRelationshipSide({
            ...input, source: { ...input.source, mergedProviderRun: {
                runId: 'EarlierRun1234', operationKey: `relationship-followers:${'e'.repeat(64)}`,
            } },
        })).rejects.toThrow('invalid provider operation key');
        expect(rpc).toHaveBeenCalledOnce();
    });

    it('checkpoints an exact side identity and verifies the database echo', async () => {
        const rows = relationshipRows(2);
        const { rpc, client } = rpcClient();
        rpc.mockResolvedValueOnce({ data: sideResponse('following', rows), error: null });
        const store = createAnalysisV2EvidenceStore(client);

        await expect(store.checkpointRelationshipSide({
            requestId,
            jobKey: relationshipJobKey,
            claimToken,
            jobInputHash,
            side: 'following',
            declaredCount: 2,
            source: {
                status: 'collected',
                inputHash,
                provider: 'apify',
                providerRunId: 'ApifyRun1234',
                providerOperationKey: validOperationKey('following'),
            },
            rows,
        })).resolves.toEqual(sideResponse('following', rows));

        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.checkpointRelationshipSideRpc,
            expect.objectContaining({
                p_claim_token: claimToken,
                p_job_input_hash: jobInputHash,
                p_side: 'following',
                p_declared_count: 2,
                p_input_hash: inputHash,
                p_result_hash: createAnalysisV2RelationshipResultHash('following', rows),
                p_provider: 'apify',
                p_provider_run_id: 'ApifyRun1234',
                p_provider_operation_key: validOperationKey('following'),
                p_rows: [
                    {
                        username: 'user_0000',
                        is_private: false,
                        is_verified: true,
                        full_name: null,
                        profile_pic_url: null,
                    },
                    {
                        username: 'user_0001',
                        is_private: false,
                        is_verified: false,
                        full_name: null,
                        profile_pic_url: null,
                    },
                ],
            })
        );
    });

    it('checkpoints selfhosted_auth relationship provenance without using a paid slot', async () => {
        const rows = relationshipRows(1);
        const { rpc, client } = rpcClient();
        rpc.mockResolvedValueOnce({ data: sideResponse('followers', rows), error: null });
        const store = createAnalysisV2EvidenceStore(client);

        await expect(store.checkpointRelationshipSide({
            requestId,
            jobKey: relationshipJobKey,
            claimToken,
            jobInputHash,
            side: 'followers',
            declaredCount: 1,
            source: {
                status: 'collected',
                inputHash,
                provider: 'selfhosted_auth',
                providerRunId: '0123456789abcdef0123456789abcdef',
                providerOperationKey: validOperationKey('followers'),
            },
            rows,
        })).resolves.toEqual(sideResponse('followers', rows));
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.checkpointRelationshipSideRpc,
            expect.objectContaining({
                p_provider: 'selfhosted_auth',
                p_provider_run_id: '0123456789abcdef0123456789abcdef',
            })
        );
    });

    it('checkpoints a deterministic zero side without any provider identity', async () => {
        const { rpc, client } = rpcClient();
        const zeroInputHash = createAnalysisV2RelationshipNotApplicableInputHash('followers');
        rpc.mockResolvedValueOnce({
            data: sideResponse('followers', [], 0),
            error: null,
        });
        const store = createAnalysisV2EvidenceStore(client);

        await expect(store.checkpointRelationshipSide({
            requestId,
            jobKey: relationshipJobKey,
            claimToken,
            jobInputHash,
            side: 'followers',
            declaredCount: 0,
            source: { status: 'not_applicable', inputHash: zeroInputHash },
            rows: [],
        })).resolves.toEqual(sideResponse('followers', [], 0));

        expect(zeroInputHash).toMatch(/^[0-9a-f]{64}$/);
        expect(zeroInputHash).not.toBe(
            createAnalysisV2RelationshipNotApplicableInputHash('following')
        );
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.checkpointRelationshipNotApplicableRpc,
            {
                p_request_id: requestId,
                p_job_key: relationshipJobKey,
                p_claim_token: claimToken,
                p_job_input_hash: jobInputHash,
                p_side: 'followers',
            }
        );
        expect(JSON.stringify(rpc.mock.calls[0])).not.toMatch(
            /provider|operation|run_id|p_rows/i
        );
    });

    it('rejects forged or non-empty not-applicable relationship proofs before RPC', async () => {
        const { rpc, client } = rpcClient();
        const store = createAnalysisV2EvidenceStore(client);
        const common = {
            requestId,
            jobKey: relationshipJobKey,
            claimToken,
            jobInputHash,
            side: 'followers' as const,
            declaredCount: 0,
            rows: [] as AnalysisV2RelationshipRowInput[],
        };

        await expect(store.checkpointRelationshipSide({
            ...common,
            source: { status: 'not_applicable', inputHash },
        })).rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        await expect(store.checkpointRelationshipSide({
            ...common,
            source: {
                status: 'not_applicable',
                inputHash: createAnalysisV2RelationshipNotApplicableInputHash('followers'),
            },
            rows: relationshipRows(1),
        })).rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        await expect(store.checkpointRelationshipSide({
            ...common,
            source: {
                status: 'not_applicable',
                inputHash: createAnalysisV2RelationshipNotApplicableInputHash('followers'),
                providerRunId: 'ForbiddenRun123',
            } as never,
        })).rejects.toThrow();
        await expect(store.checkpointRelationshipSide({
            ...common,
            source: {
                status: 'collected',
                inputHash,
                provider: 'apify',
                providerRunId: 'ApifyRun1234',
                providerOperationKey: validOperationKey('followers'),
            },
        })).rejects.toBeInstanceOf(AnalysisV2RelationshipIncompleteError);
        expect(rpc).not.toHaveBeenCalled();
    });

    it('rejects the wrong fixed job or missing job input fence before persistence', async () => {
        const rows = relationshipRows(1);
        const { rpc, client } = rpcClient();
        const store = createAnalysisV2EvidenceStore(client);
        const common = {
            requestId,
            claimToken,
            side: 'followers' as const,
            declaredCount: 1,
            source: {
                status: 'collected' as const,
                inputHash,
                provider: 'apify' as const,
                providerRunId: 'ApifyRun1234',
                providerOperationKey: validOperationKey('followers'),
            },
            rows,
        };

        await expect(store.checkpointRelationshipSide({
            ...common,
            jobKey: targetJobKey,
            jobInputHash,
        })).rejects.toBeInstanceOf(AnalysisV2EvidenceFenceError);
        await expect(store.checkpointRelationshipSide({
            ...common,
            jobKey: relationshipJobKey,
            jobInputHash: 'not-a-hash',
        })).rejects.toThrow('invalid job claim');
        expect(rpc).not.toHaveBeenCalled();
    });

    it('fails closed when an RPC replay echoes a different immutable result', async () => {
        const rows = relationshipRows(2);
        const { rpc, client } = rpcClient();
        rpc.mockResolvedValueOnce({
            data: { ...sideResponse('followers', rows), resultHash: 'd'.repeat(64) },
            error: null,
        });
        const store = createAnalysisV2EvidenceStore(client);

        await expect(store.checkpointRelationshipSide({
            requestId,
            jobKey: relationshipJobKey,
            claimToken,
            jobInputHash,
            side: 'followers',
            declaredCount: 2,
            source: {
                status: 'collected',
                inputHash,
                provider: 'apify',
                providerRunId: 'ApifyRun1234',
                providerOperationKey: validOperationKey('followers'),
            },
            rows,
        })).rejects.toThrow('relationship checkpoint drift');
    });

    it('freezes only a catalog detailed limit and returns a PII-free DAG manifest', async () => {
        const { rpc, client } = rpcClient();
        const response = {
            revision: 1,
            resultHash: '1'.repeat(64),
            exclusionDecisionHash: '2'.repeat(64),
            followersResultHash: '3'.repeat(64),
            followingResultHash: '4'.repeat(64),
            mutualCount: 1_200,
            publicCount: 1_000,
            privateCount: 200,
            detailedPublicCount: 900,
            unscreenedPublicCount: 100,
        };
        rpc.mockResolvedValueOnce({ data: response, error: null });
        const store = createAnalysisV2EvidenceStore(client);

        await expect(store.freezeRelationships({
            requestId,
            jobKey: relationshipJobKey,
            claimToken,
            jobInputHash,
            detailedMutualLimit: 900,
        })).resolves.toEqual(response);
        expect(JSON.stringify(response)).not.toMatch(/username|comment|caption/i);
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.freezeRelationshipsRpc,
            expect.objectContaining({ p_detailed_mutual_limit: 900 })
        );
    });

    it('filters the target and girlfriend before target evidence is hashed or persisted', () => {
        const canonical = canonicalizeAnalysisV2TargetEvidenceRows({
            targetUsername: 'target.account',
            excludedUsername: 'girlfriend.account',
            rows: [
                ...targetRows(),
                {
                    actorUsername: 'TARGET.ACCOUNT',
                    postId: 'post-1',
                    signal: 'target_post_like',
                    sourceInteractionId: 'target-like',
                },
                {
                    actorUsername: 'girlfriend.account',
                    postId: 'post-1',
                    signal: 'target_post_comment',
                    sourceInteractionId: 'girlfriend-comment',
                    content: 'exclude me',
                },
            ],
        });

        expect(canonical).toHaveLength(2);
        expect(canonical.map(row => row.actorUsername)).toEqual([
            'candidate.one',
            'candidate.two',
        ]);
        expect(canonical[1]?.content).toBe('hello world');
        expect(JSON.stringify(canonical)).not.toContain('girlfriend.account');
    });

    it('accepts the exact 4x150 plus 6x15 ceiling', () => {
        const rows: AnalysisV2TargetEvidenceRowInput[] = [];
        for (let post = 0; post < 4; post += 1) {
            for (let item = 0; item < 150; item += 1) {
                rows.push({
                    actorUsername: `like_${post}_${item}`,
                    postId: `like-post-${post}`,
                    signal: 'target_post_like',
                    sourceInteractionId: `like-${post}-${item}`,
                });
            }
        }
        for (let post = 0; post < 6; post += 1) {
            for (let item = 0; item < 15; item += 1) {
                rows.push({
                    actorUsername: `comment_${post}_${item}`,
                    postId: `comment-post-${post}`,
                    signal: 'target_post_comment',
                    sourceInteractionId: `comment-${post}-${item}`,
                    content: `comment ${item}`,
                });
            }
        }

        const canonical = canonicalizeAnalysisV2TargetEvidenceRows({
            rows,
            targetUsername: 'target',
            excludedUsername: null,
        });
        expect(canonical).toHaveLength(690);
        expect(createAnalysisV2TargetEvidenceResultHash(canonical, canonicalTargetSources(rows)))
            .toMatch(/^[0-9a-f]{64}$/);
    });

    it('rejects duplicate source IDs and per-signal post overflow', () => {
        const duplicate = targetRows();
        duplicate.push({ ...duplicate[0]! });
        expect(() => canonicalizeAnalysisV2TargetEvidenceRows({
            rows: duplicate,
            targetUsername: 'target',
            excludedUsername: null,
        })).toThrow('duplicate source interaction');

        const fiveLikerPosts = Array.from({ length: 5 }, (_, index) => ({
            actorUsername: `candidate_${index}`,
            postId: `post-${index}`,
            signal: 'target_post_like' as const,
            sourceInteractionId: `like-${index}`,
        }));
        expect(() => canonicalizeAnalysisV2TargetEvidenceRows({
            rows: fiveLikerPosts,
            targetUsername: 'target',
            excludedUsername: null,
        })).toThrow('target_post_like scope overflow');
    });

    it('does not accept interaction rows without a collected provider coverage source', async () => {
        const { rpc, client } = rpcClient();
        const store = createAnalysisV2EvidenceStore(client);
        await expect(store.checkpointTargetEvidence({
            requestId,
            jobKey: targetJobKey,
            claimToken,
            jobInputHash,
            targetUsername: 'target.account',
            excludedUsername: null,
            inputHash,
            likerSource: { status: 'not_applicable', inputHash },
            commentSource: { status: 'not_applicable', inputHash },
            rows: targetRows(),
        })).rejects.toThrow('evidence has no collected provider source');
        expect(rpc).not.toHaveBeenCalled();
    });

    it('checkpoints only sanitized bounded target evidence and verifies exact hashes', async () => {
        const rawRows = targetRows();
        const canonical = canonicalizeAnalysisV2TargetEvidenceRows({
            rows: rawRows,
            targetUsername: 'target.account',
            excludedUsername: 'girlfriend.account',
        });
        const sources = targetSourceInputs(rawRows);
        const canonicalSources = canonicalTargetSources(rawRows);
        const resultHash = createAnalysisV2TargetEvidenceResultHash(
            canonical,
            canonicalSources
        );
        const { rpc, client } = rpcClient();
        rpc.mockResolvedValueOnce({
            data: {
                revision: 1,
                resultHash,
                inputHash,
                interactorCount: 2,
                likerCount: 1,
                commentCount: 1,
            },
            error: null,
        });
        const store = createAnalysisV2EvidenceStore(client);

        await expect(store.checkpointTargetEvidence({
            requestId,
            jobKey: targetJobKey,
            claimToken,
            jobInputHash,
            targetUsername: 'TARGET.ACCOUNT',
            excludedUsername: 'GIRLFRIEND.ACCOUNT',
            inputHash,
            ...sources,
            rows: rawRows,
        })).resolves.toMatchObject({ interactorCount: 2, resultHash });

        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_EVIDENCE_DATABASE_NAMES.checkpointTargetEvidenceRpc,
            expect.objectContaining({
                p_target_username: 'target.account',
                p_excluded_username: 'girlfriend.account',
                p_job_input_hash: jobInputHash,
                p_result_hash: resultHash,
                p_liker_source: expect.objectContaining({
                    status: 'collected',
                    provider_run_id: 'LikerRun1234',
                    provider_credential_slot: 'secondary',
                    coverage: [expect.objectContaining({
                        post_id: 'post-1',
                        requested_limit: 150,
                    })],
                }),
                p_comment_source: expect.objectContaining({
                    status: 'collected',
                    provider_run_id: 'CommentRun12',
                    coverage: [expect.objectContaining({
                        post_id: 'post-2',
                        requested_limit: 15,
                    })],
                }),
                p_rows: [
                    expect.objectContaining({
                        actor_username: 'candidate.one',
                        signal: 'target_post_like',
                        content: null,
                    }),
                    expect.objectContaining({
                        actor_username: 'candidate.two',
                        signal: 'target_post_comment',
                        content: 'hello world',
                    }),
                ],
            })
        );
    });

    it('maps live-claim and immutable replay conflicts to typed errors', async () => {
        const rows = relationshipRows(1);
        const first = rpcClient();
        first.rpc.mockResolvedValueOnce({
            data: null,
            error: { code: 'P0001', message: 'ANALYSIS_V2_EVIDENCE_FENCE_MISMATCH' },
        });
        await expect(createAnalysisV2EvidenceStore(first.client)
            .checkpointRelationshipSide({
                requestId,
                jobKey: relationshipJobKey,
                claimToken,
                jobInputHash,
                side: 'followers',
                declaredCount: 1,
                source: {
                    status: 'collected',
                    inputHash,
                    provider: 'apify',
                    providerRunId: 'ApifyRun1234',
                    providerOperationKey: validOperationKey('followers'),
                },
                rows,
            })).rejects.toBeInstanceOf(AnalysisV2EvidenceFenceError);

        const second = rpcClient();
        second.rpc.mockResolvedValueOnce({
            data: null,
            error: { code: 'P0001', message: 'ANALYSIS_V2_RELATIONSHIP_SIDE_CONFLICT' },
        });
        await expect(createAnalysisV2EvidenceStore(second.client)
            .checkpointRelationshipSide({
                requestId,
                jobKey: relationshipJobKey,
                claimToken,
                jobInputHash,
                side: 'followers',
                declaredCount: 1,
                source: {
                    status: 'collected',
                    inputHash,
                    provider: 'apify',
                    providerRunId: 'ApifyRun1234',
                    providerOperationKey: validOperationKey('followers'),
                },
                rows,
            })).rejects.toBeInstanceOf(AnalysisV2EvidenceConflictError);
    });

    it('documents terminal PII cleanup without exposing an ad-hoc purge method', () => {
        expect(ANALYSIS_V2_EVIDENCE_PURGE_DESIGN.piiTables).toContain(
            'analysis_target_interactors'
        );
        expect(ANALYSIS_V2_EVIDENCE_PURGE_DESIGN.retainedLedgers).toEqual([
            'analysis_v2_provider_runs',
            'analysis_v2_ai_attempts',
        ]);
        expect(ANALYSIS_V2_EVIDENCE_DATABASE_NAMES).not.toHaveProperty('purgeRpc');
        expect(createAnalysisV2EvidenceStore({ rpc: vi.fn() })).not.toHaveProperty(
            'purgeTerminal'
        );
    });
});
