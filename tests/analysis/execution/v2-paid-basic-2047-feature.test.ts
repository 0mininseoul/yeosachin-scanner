import { expect, it, vi } from 'vitest';
import { selectAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import { buildCarouselCaptionPolicy } from '@/lib/domain/analysis/carousel-caption-policy';
import {
    createFeatureAnalysisResultIdentity, createPaidBasic2047FeatureReplayIdentity, prepareGenderTriagePlanAccount,
    type FeatureAnalysisResult, type GenderTriageResult,
} from '@/lib/services/ai/v2-staged-analysis';
import { analysisV2MediaArtifactKey } from '@/lib/services/analysis/v2-media-artifact-store';
import { analysisV2CandidateId } from '@/lib/services/analysis/v2-candidate-identity';
import { paidBasic2047BeforeWireFailures, PAID_BASIC_2047_FEATURE_RECOVERY_JOB, runPaidBasic2047ApprovedFeatures } from '@/lib/services/analysis/v2-paid-basic-2047-feature-recovery';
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

function candidateFixture(index: number) {
    const username=`fixture${index}`;
    const candidateId=analysisV2CandidateId(username);
    const profile:AnalysisV2CheckpointProfile={
        username,fullName:'테스트',bio:'공개 여행 기록',profilePicUrl:'https://example.invalid/profile.jpg',
        followersCount:50,followingCount:50,postsCount:5,isPrivate:false,isVerified:false,
        latestPosts:Array.from({length:5},(_,i)=>({id:`${username}-${i}`,shortCode:`code-${i}`,type:'image',
            imageUrl:`https://example.invalid/feed-${i}.jpg`,caption:'여행 사진',likesCount:1,commentsCount:0,
            timestamp:new Date(Date.UTC(2026,11,i+1)).toISOString(),taggedUsers:[],mentionedUsers:[],})),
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
