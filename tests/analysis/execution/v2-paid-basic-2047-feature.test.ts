import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { selectAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import { buildCarouselCaptionPolicy } from '@/lib/domain/analysis/carousel-caption-policy';
import {
    createFeatureAnalysisResultIdentity, createGenderTriageMicrobatchResultIdentity, createPaidBasic2047FeatureReplayIdentity,
    createPaidBasic2047TriageReplayIdentity, prepareGenderTriagePlanAccount,
    type FeatureAnalysisResult, type GenderTriageInput, type GenderTriageResult,
} from '@/lib/services/ai/v2-staged-analysis';
import { analysisV2MediaArtifactKey } from '@/lib/services/analysis/v2-media-artifact-store';
import { analysisV2CandidateId } from '@/lib/services/analysis/v2-candidate-identity';
import { paidBasic2047BeforeWireFailures, PAID_BASIC_2047_FEATURE_RECOVERY_JOB, runPaidBasic2047ApprovedFeatures } from '@/lib/services/analysis/v2-paid-basic-2047-feature-recovery';
import { runPaidBasic2047FirstTriage } from '@/lib/services/analysis/v2-paid-basic-2047-first-triage';
import type { AnalysisV2CheckpointProfile } from '@/lib/services/analysis/v2-profile-fetch-store';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));
vi.mock('@/lib/observability/server', () => ({ operationalLogger: { emit: vi.fn() } }));

const orderId = '00000000-0000-4000-8000-000000000001';
const claim = {
    requestId:'00000000-0000-4000-8000-000000000002',claimToken:'00000000-0000-4000-8000-000000000003',
    reservationToken:'00000000-0000-4000-8000-000000000004',inputHash:'a'.repeat(64),generation:1,attemptCount:1,
    jobKey:PAID_BASIC_2047_FEATURE_RECOVERY_JOB,kind:'approved_feature_recovery',track:'relationship_ai',batch:null,
};
const jpegFor = (id: string) => Buffer.from(`fixture:${id}`);
const archive = {
    loadBundle:vi.fn(async (params: { expectedSelectionIds: readonly string[] }) => params.expectedSelectionIds.map(selectionId => ({
        selectionId,normalizedJpeg:jpegFor(selectionId),
    }))),
    persistBundle:vi.fn(),
};
const policy = 'ai-stage-policy-v2.11';
const featureResult: FeatureAnalysisResult = {
    finalGenderDecision:'verified_female',analyzedSelectionIds:[],
    features:{
        gender:'female',genderConfidence:'high',ownerConsistency:'same_person',appearanceGrade:4,exposureScore:2,
        businessClassification:'personal',businessConfidence:'high',accountContext:'personal',marriageEvidence:'none',
        partnerEvidence:'none',partnerExclusionContext:'none',oneLineOverview:'여행 사진과 짧은 기록이 같은 방향을 봅니다.',
        evidenceSelectionIds:{gender:[],appearance:[],exposure:[],business:[],accountContext:[],marriagePartner:[]},
    },
};

function candidateFixture(index: number, postsCount = 5) {
    const username=`fixture${index}`;
    const candidateId=analysisV2CandidateId(username);
    const carouselChildren = Array.from({length:4}, (_,i) => ({id:`album-${i}`,type:'image' as const,
        imageUrl:`https://example.invalid/album-${i}.jpg`,}));
    const profile:AnalysisV2CheckpointProfile={
        username,fullName:'테스트',bio:'공개 여행 기록',profilePicUrl:'https://example.invalid/profile.jpg',
        followersCount:50,followingCount:50,postsCount,isPrivate:false,isVerified:false,
        latestPosts:Array.from({length:postsCount},(_,i)=>({id:`${username}-${i}`,shortCode:`code-${i}`,type:'image',
            imageUrl:`https://example.invalid/feed-${i}.jpg`,caption:'여행 사진',likesCount:1,commentsCount:0,
            timestamp:new Date(Date.UTC(2026,11,i+1)).toISOString(),taggedUsers:[],mentionedUsers:[],
            ...(postsCount===8 && i===7 ? {type:'carousel' as const,mediaItems:carouselChildren,
                declaredMediaCount:carouselChildren.length,childrenComplete:true} : {}),})),
    };
    const plan=selectAnalysisMedia({profile:{id:username,imageUrl:profile.profilePicUrl},posts:profile.latestPosts!},{carouselDiversity:true});
    const asMedia=(row:typeof plan.feature.media[number])=>({selectionId:row.selectionId,
        kind:row.role==='profile'?'profile' as const:'feed' as const,
        normalizedJpegBase64:jpegFor(row.selectionId).toString('base64'),...(row.postId?{postId:row.postId}:{}),});
    const triageMedia=plan.triage.media.map(asMedia);
    const triage:GenderTriageResult={assessment:{inferredGender:'unknown',confidence:'low',ownerConsistency:'multiple_or_unclear',evidenceSelectionIds:[]},
        routingDecision:'route_to_feature_analysis',routingReason:'conserve_female_recall',analyzedSelectionIds:plan.triage.selectionIds,};
    const accountProfile={fullName:'테스트',hasProfileImage:true,bio:'공개 여행 기록'};
    const featureInput={triage,bio:profile.bio!,media:plan.feature.media.map(asMedia),accountProfile,
        captions:buildCarouselCaptionPolicy({targetUsername:username,profile,featureSelections:plan.feature.media,
            partnerSelections:plan.partnerSafetyContactSheetCandidates.media,}).featureCaptions,};
    const source=createFeatureAnalysisResultIdentity(featureInput,policy);
    const replay=createPaidBasic2047FeatureReplayIdentity(featureInput,source.operationKey);
    const remainder=plan.feature.selectionIds.filter(id=>!plan.triage.selectionIds.includes(id));
    return {orderId,candidateId,profile,triage,sourceOperationKey:source.operationKey,recoveryOperationKey:replay.operationKey,
        triageAccountId:prepareGenderTriagePlanAccount({media:triageMedia,accountProfile},policy).accountId,
        revisions:[{candidateId,stage:'triage',artifactKeys:plan.triage.selectionIds.map(analysisV2MediaArtifactKey),contentSha256:'b'.repeat(64)},
            {candidateId,stage:'feature_remainder',artifactKeys:remainder.map(analysisV2MediaArtifactKey),contentSha256:'c'.repeat(64)}],};
}
const inputs=Array.from({length:4},(_,i)=>candidateFixture(i));
const allOperations=new Set(inputs.map(input=>input.recoveryOperationKey));

it('runs only the approved triage alias once and blocks before any call on avatar or original-key drift', async () => {
    const profile = candidateFixture(6, 0).profile;
    const id = analysisV2CandidateId(profile.username);
    const [avatar] = selectAnalysisMedia({
        profile: { id: profile.username, imageUrl: profile.profilePicUrl! }, posts: [],
    }, { carouselDiversity: true }).triage.media;
    const input: GenderTriageInput = {
        media: [{selectionId:avatar!.selectionId,kind:'profile', normalizedJpegBase64:jpegFor(avatar!.selectionId).toString('base64')}],
        accountProfile: { fullName:profile.fullName??null, bio:profile.bio??null, hasProfileImage:true },
    };
    const accounts = [{ accountId:prepareGenderTriagePlanAccount(input,policy).accountId,input }];
    const sourceOperationKey = createGenderTriageMicrobatchResultIdentity(accounts,policy).operationKey;
    const recoveryOperationKey = createPaidBasic2047TriageReplayIdentity(accounts,sourceOperationKey).operationKey;
    const row = { orderId, candidateId:id, profile, sourceOperationKey, recoveryOperationKey,
        avatarSha: createHash('sha256').update(jpegFor(avatar!.selectionId)).digest('hex') };
    const runTriage = vi.fn().mockResolvedValue([]);
    const createAudit = vi.fn();
    const avatarArchive = { ...archive, persistBundle: vi.fn().mockResolvedValue('e'.repeat(64)) };
    const dependencies = {
        archive:avatarArchive,budget:{} as never,runTriage,createAudit,unsentOperations:new Set([recoveryOperationKey]),
        normalize:vi.fn(async (selected:{selectionId:string})=>jpegFor(selected.selectionId)),
    };
    const g6 = { ...claim,generation:6 };
    await expect(runPaidBasic2047FirstTriage(g6,[row],1234,{
        ...dependencies,normalize:vi.fn(async()=>Buffer.from('changed-avatar')),
    })).rejects.toThrow('PAID_BASIC_2047_FIRST_TRIAGE_AVATAR_DRIFT');
    await expect(runPaidBasic2047FirstTriage(g6,[row],1234,{
        ...dependencies,unsentOperations:new Set([sourceOperationKey]),
    })).rejects.toThrow('PAID_BASIC_2047_FIRST_TRIAGE_SCOPE_DRIFT');
    expect(createAudit).not.toHaveBeenCalled();
    expect(runTriage).not.toHaveBeenCalled();
    expect(avatarArchive.persistBundle).not.toHaveBeenCalled();
    await expect(runPaidBasic2047FirstTriage(g6,[row],1234,dependencies)).resolves.toHaveLength(1);
    expect(runTriage).toHaveBeenCalledTimes(1);
    expect(avatarArchive.persistBundle).toHaveBeenCalledTimes(1);
    expect(createAudit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        singleProviderCall:true,resultIdentity:expect.objectContaining({stage:'genderTriage',operationKey:recoveryOperationKey}),
    }));
    expect(runTriage.mock.calls[0]![2].paidBasic2047Replay).toEqual({sourceOperationKey,recoveryOperationKey});
});

it('runs each of the exact four identities once and retains successes when one mocked provider call fails', async () => {
    const runFeature=vi.fn().mockResolvedValue(featureResult);
    runFeature.mockRejectedValueOnce(new Error('provider unavailable'));
    const createAudit=vi.fn();
    const results=await runPaidBasic2047ApprovedFeatures(claim,inputs,1234,{
        archive,budget:{} as never,runFeature,createAudit,unsentOperations:allOperations,
    });
    expect(results.filter(result=>result.outcome.status==='fulfilled')).toHaveLength(3);
    expect(results.filter(result=>result.outcome.status==='rejected')).toHaveLength(1);
    expect(runFeature).toHaveBeenCalledTimes(4);
    expect(createAudit.mock.calls.map(([options])=>options.resultIdentity.operationKey)).toEqual(inputs.map(r=>r.recoveryOperationKey));
    expect(createAudit.mock.calls.every(([options])=>options.singleProviderCall && options.budgetOrderId===orderId)).toBe(true);
    expect(archive.persistBundle).not.toHaveBeenCalled();
});

it('suppresses every provider call if one original identity or approved candidate drifts', async () => {
    const runFeature=vi.fn();
    const createAudit=vi.fn();
    const dependencies={archive,budget:{} as never,runFeature,createAudit,unsentOperations:allOperations};
    await expect(runPaidBasic2047ApprovedFeatures(claim,[...inputs.slice(0,3),{
        ...inputs[3],sourceOperationKey:inputs[0].sourceOperationKey,
    }],1234,dependencies)).rejects.toThrow('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    await expect(runPaidBasic2047ApprovedFeatures(claim,[...inputs,inputs[0]],1234,dependencies)).rejects.toThrow();
    expect(runFeature).not.toHaveBeenCalled();
    expect(createAudit).not.toHaveBeenCalled();
});

it('confines generation five to the single first feature while keeping the original four out of that delivery', async () => {
    const first = { ...candidateFixture(5), firstFeatureReplay: true };
    const runFeature = vi.fn().mockResolvedValue(featureResult);
    const dependencies = {
        archive, budget: {} as never, runFeature, createAudit: vi.fn(),
        unsentOperations: new Set([first.recoveryOperationKey]),
    };
    const followup = { ...claim, generation: 5, attemptCount: 5 };
    await expect(runPaidBasic2047ApprovedFeatures(followup, inputs, 1234, dependencies))
        .rejects.toThrow('PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH');
    await expect(runPaidBasic2047ApprovedFeatures(followup, [{...first, firstFeatureReplay: false}], 1234, dependencies))
        .rejects.toThrow('PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH');
    await expect(runPaidBasic2047ApprovedFeatures(claim, [first], 1234, dependencies))
        .rejects.toThrow('PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH');
    expect(runFeature).not.toHaveBeenCalled();
    await expect(runPaidBasic2047ApprovedFeatures(followup, [first], 1234, dependencies))
        .resolves.toEqual([{ operationKey: first.recoveryOperationKey, outcome: { status: 'fulfilled', value: featureResult } }]);
    expect(runFeature).toHaveBeenCalledTimes(1);
    expect(dependencies.createAudit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        singleProviderCall: true, budgetOrderId: orderId,
        resultIdentity: expect.objectContaining({ operationKey: first.recoveryOperationKey }),
    }));
});

it('accepts one archived avatar or eleven archived images only after the corresponding first triage', async () => {
    const [avatar, full] = [candidateFixture(8, 0), candidateFixture(9, 8)].map(row => {
        const media = selectAnalysisMedia({
            profile: { id: row.profile.username, imageUrl: row.profile.profilePicUrl },
            posts: row.profile.latestPosts!,
        }, { carouselDiversity: true }).triage.media;
        const input: GenderTriageInput = {
            media: media.map(item => ({
                selectionId: item.selectionId, kind: item.role === 'profile' ? 'profile' : 'feed',
                normalizedJpegBase64: jpegFor(item.selectionId).toString('base64'),
                ...(item.postId ? { postId: item.postId } : {}),
            })),
            accountProfile: { fullName: row.profile.fullName!, bio: row.profile.bio!, hasProfileImage: true },
        };
        return {
            ...row, firstFeatureReplay: true,
            revisions: row.profile.postsCount ? row.revisions : row.revisions.slice(0, 1),
            triageOperationKey: (() => {
                const accounts=[{accountId:row.triageAccountId,input}];
                const source=createGenderTriageMicrobatchResultIdentity(accounts,policy);
                return row.profile.postsCount ? source.operationKey : createPaidBasic2047TriageReplayIdentity(accounts,source.operationKey).operationKey;
            })(),
        };
    });
    const runFeature = vi.fn().mockResolvedValue(featureResult);
    const createAudit = vi.fn();
    const dependencies = {
        archive, budget: {} as never, runFeature, createAudit,
        unsentOperations: new Set([avatar!.recoveryOperationKey, full!.recoveryOperationKey]),
    };
    const g7 = { ...claim, generation: 7 };
    await expect(runPaidBasic2047ApprovedFeatures(g7, [avatar!, {
        ...full!, triageOperationKey: avatar!.triageOperationKey,
    }],1234,dependencies)).rejects.toThrow('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    await expect(runPaidBasic2047ApprovedFeatures(g7, [avatar!, {
        ...full!, triage: {
            ...full!.triage, assessment: { ...full!.triage.assessment, inferredGender: 'male', confidence: 'high', ownerConsistency: 'same_person' },
            routingDecision: 'exclude_high_confidence_male', routingReason: 'high_confidence_same_owner_male',
        },
    }],1234,dependencies)).rejects.toThrow('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    await expect(runPaidBasic2047ApprovedFeatures({ ...claim, generation: 6 }, [avatar!, full!],1234,dependencies))
        .rejects.toThrow('PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH');
    expect(runFeature).not.toHaveBeenCalled();
    expect(createAudit).not.toHaveBeenCalled();
    await expect(runPaidBasic2047ApprovedFeatures(g7, [avatar!, full!],1234,dependencies)).resolves.toHaveLength(2);
    expect(runFeature.mock.calls.map(([input]) => input.media.length)).toEqual([1, 11]);
    expect(createAudit.mock.calls.every(([options]) => options.singleProviderCall)).toBe(true);

    const repeatedIdentity = createPaidBasic2047FeatureReplayIdentity(
        runFeature.mock.calls[1][0], full!.sourceOperationKey, true,
    );
    const repeatRow = { ...full!, repeatFeatureReplay: true, recoveryOperationKey: repeatedIdentity.operationKey };
    const g8 = { ...claim, generation: 8 };
    runFeature.mockClear();
    createAudit.mockClear();
    await expect(runPaidBasic2047ApprovedFeatures(g8, [avatar!, repeatRow], 1234, dependencies))
        .rejects.toThrow('PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH');
    expect(runFeature).not.toHaveBeenCalled();
    await expect(runPaidBasic2047ApprovedFeatures(g8, [avatar!, repeatRow], 1234, {
        ...dependencies, unsentOperations: new Set([repeatedIdentity.operationKey]),
    })).resolves.toHaveLength(1);
    expect(runFeature.mock.calls.map(([input]) => input.media.length)).toEqual([11]);
    expect(createAudit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        singleProviderCall: true, resultIdentity: repeatedIdentity,
    }));
});

it('reuses three cached responses and emits the fourth wire request only after a known pre-dispatch failure', async () => {
    const failedKey=inputs[3].recoveryOperationKey;
    const cached=new Set<string>();
    const dispatch=vi.fn();
    let firstDelivery=true;
    const runFeature=vi.fn(async (_input, _audit, options)=>{
        const key=options.paidBasic2047Replay.recoveryOperationKey as string;
        if (cached.has(key)) return featureResult;
        if (firstDelivery && key===failedKey) throw new Error('AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR: fixture before wire');
        dispatch(key);
        cached.add(key);
        return featureResult;
    });
    const dependencies={archive,budget:{} as never,runFeature,createAudit:vi.fn(),unsentOperations:allOperations};
    const first=await runPaidBasic2047ApprovedFeatures(claim,inputs,1234,dependencies);
    const beforeWire=paidBasic2047BeforeWireFailures(first);
    expect(beforeWire).toEqual([failedKey]);
    expect(dispatch.mock.calls.flat()).toEqual(inputs.slice(0,3).map(row=>row.recoveryOperationKey));
    firstDelivery=false;
    runFeature.mockClear();
    const second=await runPaidBasic2047ApprovedFeatures({...claim,attemptCount:2},inputs,1234,{
        ...dependencies, unsentOperations:new Set(beforeWire),
    });
    expect(second.every(row=>row.outcome.status==='fulfilled')).toBe(true);
    expect(runFeature).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls.flat()).toEqual(inputs.map(row=>row.recoveryOperationKey));
});


it('does not invoke a previously reserved alias on a different candidate’s redelivery', async () => {
    const budgetOnly=inputs[2].recoveryOperationKey;
    const authorizedRetry=inputs[3].recoveryOperationKey;
    const runFeature=vi.fn().mockResolvedValue(featureResult);
    const createAudit=vi.fn();
    const results=await runPaidBasic2047ApprovedFeatures({...claim,attemptCount:2},inputs,1234,{
        archive,budget:{} as never,runFeature,createAudit,unsentOperations:new Set([authorizedRetry]),
    });
    expect(results).toHaveLength(1);
    expect(results[0].operationKey).toBe(authorizedRetry);
    expect(runFeature).toHaveBeenCalledOnce();
    expect(createAudit.mock.calls.map(([options])=>options.resultIdentity.operationKey)).not.toContain(budgetOnly);
});
