import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { featureAnalysis, FeatureAnalysisInput, FeatureAnalysisResult, GenderTriageMicrobatchAccountInput } from '@/lib/services/ai/v2-staged-analysis';
import { analysisV2CandidateId } from '@/lib/services/analysis/v2-candidate-identity';
import {
    PAID_BASIC_010351_RECOVERY_JOB,
    paidBasic010351TriageGroups,
    preparePaidBasic010351Recovery,
    runPaidBasic010351Recovery,
} from '@/lib/services/analysis/v2-paid-basic-010351-recovery';
import { analysisV2MediaBundleArtifactKey, serializeAnalysisV2MediaBundle, type AnalysisV2MediaArtifactStore } from '@/lib/services/analysis/v2-media-artifact-store';
import type { AnalysisV2CheckpointProfile } from '@/lib/services/analysis/v2-profile-fetch-store';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));
vi.mock('@/lib/observability/server', () => ({ operationalLogger: { emit: vi.fn() } }));

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const claim = {
    requestId:'00000000-0000-4000-8000-000000000001', claimToken:'00000000-0000-4000-8000-000000000002',
    reservationToken:'00000000-0000-4000-8000-000000000003', inputHash:'a'.repeat(64), generation:1,
    attemptCount:1, jobKey:PAID_BASIC_010351_RECOVERY_JOB, kind:'approved_feature_recovery', track:'relationship_ai', batch:null,
};
function retained(index: number) {
    const username = `fixture${index}`;
    const candidateId = analysisV2CandidateId(username);
    const posts = index === 0 ? 0 : 8;
    const profile: AnalysisV2CheckpointProfile = {
        username, fullName:'테스트', bio:'공개 여행 사진 기록', profilePicUrl:'https://example.invalid/profile.jpg',
        followersCount:50, followingCount:50, postsCount:posts, isPrivate:false, isVerified:false,
        latestPosts:Array.from({length:posts},(_,n)=>({ id:`${username}-${n}`,shortCode:`test${n}`,
            type:n===7 ? 'carousel' : 'image', imageUrl:`https://example.invalid/post${n}.jpg`, caption:'여행 사진',
            likesCount:1, commentsCount:0,timestamp:new Date(Date.UTC(2026,0,n+1)).toISOString(),taggedUsers:[],mentionedUsers:[],
            ...(n===7 ? {declaredMediaCount:4,childrenComplete:true,mediaItems:Array.from({length:4},(_,item)=>({
                id:`album-${item}`, type:'image' as const, imageUrl:`https://example.invalid/album${item}.jpg`,
            }))} : {}),
        })),
    };
    return {candidateId,candidateSha:sha(candidateId),profile,triage:sha('triage'+index),featureRemainder:posts?sha('feature'+index):null,
        images:posts?11:1,originalOutcome:{ candidateId,instagramId:username,profile,status:'analysis_unavailable',
            unavailableReason:'ai_response',normalizedSelectionIds:[],captions:[],mediaCoverage:{selectedCount:0,normalizedCount:0,failures:[]},
            feature:null,triage:null,genderOperationKey:null,genderResultHash:null,featureOperationKey:null,featureResultHash:null,mediaBundlePersisted:false, }};
}
const scope = { orderId:'00000000-0000-4000-8000-000000000004', candidates:Array.from({length:7},(_,index)=>retained(index)) };
const fixtureJpeg = (id: string) => Buffer.concat([Buffer.from([255,216,255,219]),Buffer.from(id),Buffer.from([255,217])]);

function dependencies() {
    const loadBundle=vi.fn(async ({expectedSelectionIds}: {expectedSelectionIds:readonly string[]})=>
        expectedSelectionIds.map(selectionId=>({selectionId,normalizedJpeg:fixtureJpeg(selectionId)})));
    const archive={loadBundle,persistBundle:vi.fn()};
    const persisted = new Map<string, unknown>();
    const seal = vi.fn(async (operation:string,outcome:unknown)=>{persisted.set(operation,outcome);return true;});
    const bind=vi.fn(async ({identity}: {identity:{operationKey:string}})=>persisted.has(identity.operationKey)
        ? {action:'done',outcome:persisted.get(identity.operationKey)} : {action:'generate'});
    const runTriage=vi.fn(async (accounts:readonly GenderTriageMicrobatchAccountInput[]) => accounts.map(account=>({
        accountId:account.accountId,source:'checkpoint' as const,
        result:{ assessment:{inferredGender:'female' as const,confidence:'high' as const,ownerConsistency:'same_person' as const,evidenceSelectionIds:[]},
            routingDecision:'route_to_feature_analysis' as const,routingReason:'conserve_female_recall' as const,
            analyzedSelectionIds:account.input.media.map(item=>item.selectionId) },
    })).sort((left,right)=>left.accountId.localeCompare(right.accountId)));
    const runFeature=vi.fn<typeof featureAnalysis>(async (input:FeatureAnalysisInput):Promise<FeatureAnalysisResult> => ({
        finalGenderDecision:'verified_female',analyzedSelectionIds:input.media.map(value=>value.selectionId),
        features:{gender:'female',genderConfidence:'high',ownerConsistency:'same_person',appearanceGrade:4,exposureScore:2,
            businessClassification:'personal',businessConfidence:'high',accountContext:'personal',marriageEvidence:'none',
            partnerEvidence:'none',partnerExclusionContext:'none',oneLineOverview:'공개한 여행 사진에는 여행지의 풍경과 일상의 기록이 함께 담겨 있어요.',
            evidenceSelectionIds:{gender:[],appearance:[],exposure:[],business:[],accountContext:[input.media[0]!.selectionId],marriagePartner:[]}},
    }));
    const persistBundle=vi.fn(async (input:Parameters<AnalysisV2MediaArtifactStore['persistBundle']>[0])=>({
        requestId:claim.requestId,artifactKey:analysisV2MediaBundleArtifactKey(input.bundleId),
        artifactKind:'media_bundle' as const,contentSha256:sha(serializeAnalysisV2MediaBundle(input.media)),
        objectGeneration:'1',objectName:'synthetic',contentType:'application/octet-stream' as const,byteSize:77,
    }));
    return { archive,budget:{} as never,bind,seal,runTriage,runFeature,mediaStore:{persistBundle},createAudit:vi.fn() };
}

it('restores exactly thirteen immutable bundles and rejects missing inputs before binding an AI operation', async () => {
    const deps=dependencies();
    expect((await preparePaidBasic010351Recovery(claim.requestId,scope.candidates,deps.archive)).length).toBe(7);
    expect(deps.archive.loadBundle).toHaveBeenCalledTimes(13);
    deps.archive.loadBundle.mockResolvedValueOnce([]);
    await expect(runPaidBasic010351Recovery(claim,scope,1234,deps)).rejects.toThrow('ARCHIVE_INPUT_DRIFT');
    expect(deps.bind).not.toHaveBeenCalled();
    expect(deps.runTriage).not.toHaveBeenCalled();
    expect(deps.runFeature).not.toHaveBeenCalled();
});

it('uses only four ordered triage groups, seven features and stored results on redelivery', async () => {
    const deps=dependencies();
    await runPaidBasic010351Recovery(claim,scope,1234,deps);
    expect(deps.runTriage.mock.calls.map(([accounts])=>accounts.length)).toEqual([2,2,2,1]);
    const groups=deps.runTriage.mock.calls.map(([accounts])=>accounts.map(account=>account.accountId));
    expect(groups.some(([first,second])=>first && second && first.localeCompare(second)>0)).toBe(true);
    expect(deps.seal.mock.calls.slice(0,4).map(([,rows])=>
        (rows as {accountId:string}[]).map(row=>row.accountId))).toEqual(groups);
    expect(deps.runFeature).toHaveBeenCalledTimes(7);
    expect(deps.seal).toHaveBeenCalledTimes(11);
    expect(deps.createAudit.mock.calls.every(([input])=>input.singleProviderCall===true)).toBe(true);
    expect(deps.mediaStore.persistBundle).toHaveBeenCalledTimes(7);
    await runPaidBasic010351Recovery(claim,{...scope,candidates:[...scope.candidates].reverse()},1234,deps);
    expect(deps.runTriage).toHaveBeenCalledTimes(4);
    expect(deps.runFeature).toHaveBeenCalledTimes(7);
    expect(deps.seal).toHaveBeenCalledTimes(11);
});

it('retains settled peers when a feature provider returns 403 and denies that alias on redelivery', async () => {
    const deps = dependencies();
    const spent = new Set<string>();
    const bind = deps.bind;
    const runFeature = deps.runFeature;
    const invokeFeature = runFeature.getMockImplementation()!;
    const bindExisting = bind.getMockImplementation()!;
    const dispatches: string[] = [];
    bind.mockImplementation(async (operation) => spent.has(operation.identity.operationKey)
        ? { action: 'blocked' } : bindExisting(operation));
    runFeature.mockImplementation(async (input, _audit, options) => {
        const key = options?.paidBasic010351Replay?.recoveryOperationKey;
        if (!key) throw new Error('Fixture expected an approved alias');
        dispatches.push(key);
        if (dispatches.length === 1) {
            spent.add(key);
            throw new Error('Provider HTTP 403');
        }
        return invokeFeature(input, _audit, options);
    });

    await expect(runPaidBasic010351Recovery(claim, scope, 1234, deps)).rejects.toThrow('HTTP 403');
    expect(dispatches).toHaveLength(2);
    expect(deps.runTriage).toHaveBeenCalledTimes(4);
    expect(deps.mediaStore.persistBundle).toHaveBeenCalledTimes(1);
    expect(deps.seal).toHaveBeenCalledTimes(5);

    await runPaidBasic010351Recovery(claim, scope, 1234, deps);
    expect(dispatches).toHaveLength(7);
    expect(new Set(dispatches).size).toBe(7);
    expect(deps.runTriage).toHaveBeenCalledTimes(4);
    expect(deps.mediaStore.persistBundle).toHaveBeenCalledTimes(6);
    expect(deps.seal).toHaveBeenCalledTimes(10);
});


it('requires the stored native triage for a single portrait and calls only the missing feature', async () => {
    const single = { ...scope, candidates: [retained(0)] };
    const deps = dependencies();
    await expect(runPaidBasic010351Recovery(claim, single, 1234, deps))
        .rejects.toThrow('PAID_BASIC_1952_TRIAGE_RECEIPT_UNCONFIRMED');
    expect(deps.runTriage).not.toHaveBeenCalled();
    expect(deps.runFeature).not.toHaveBeenCalled();

    const candidates = await preparePaidBasic010351Recovery(claim.requestId, single.candidates, deps.archive);
    const [group] = paidBasic010351TriageGroups(candidates);
    const outcome = await deps.runTriage.getMockImplementation()!(group!.accounts);
    deps.bind.mockResolvedValueOnce({
        action: 'done',
        outcome,
        evidenceOperationKey: group!.source.operationKey,
    } as { action: string; outcome: unknown; evidenceOperationKey: string });
    await runPaidBasic010351Recovery(claim, single, 1234, deps);
    expect(deps.runTriage).not.toHaveBeenCalled();
    expect(deps.runFeature).toHaveBeenCalledTimes(1);
    expect(deps.seal).toHaveBeenCalledTimes(1);
    expect(deps.seal.mock.calls[0]?.[1]).toMatchObject({ triageOperationKey: group!.source.operationKey });
});
