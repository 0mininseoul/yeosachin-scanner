import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
    createPaidBasic2047FeatureReplayIdentity, createFeatureAnalysisResultIdentity,
    type FeatureAnalysisInput, type FeatureAnalysisResult,
} from '@/lib/services/ai/v2-staged-analysis';
import { analysisV2CanonicalAiResultHash } from '@/lib/services/analysis/v2-ai-stage-runtime';
import { analysisV2CandidateId } from '@/lib/services/analysis/v2-candidate-identity';
import { analysisV2MediaBundleArtifactKey, serializeAnalysisV2MediaBundle, type AnalysisV2MediaArtifactStore } from '@/lib/services/analysis/v2-media-artifact-store';
import { preparePaidBasic2047FeatureMaterialization } from '@/lib/services/analysis/v2-paid-basic-2047-feature-materialization';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const claim = {requestId:'00000000-0000-4000-8000-000000000001',claimToken:'00000000-0000-4000-8000-000000000002',
    reservationToken:'00000000-0000-4000-8000-000000000003',inputHash:digest('job'),generation:7,attemptCount:1,
    jobKey:'track:approved-feature-recovery:2047',kind:'approved_feature_recovery',track:'relationship_ai',batch:null};

function kept(index: number) {
    const username = `fixture${index}`;
    const candidateId = analysisV2CandidateId(username);
    const avatar = `profile:${username}`;
    const profile = { username,fullName: '테스트',bio: '공개 여행 기록',profilePicUrl: 'https://example.invalid/profile.jpg',
        followersCount:10,followingCount:10,postsCount:0,isPrivate:false,isVerified:false,latestPosts:[] };
    const input: FeatureAnalysisInput = {
        triage: { assessment: {inferredGender:'unknown',confidence:'low',ownerConsistency:'not_visible',evidenceSelectionIds:[]},
            routingDecision:'route_to_feature_analysis',routingReason:'conserve_female_recall',analyzedSelectionIds:[avatar] },
        bio:profile.bio,captions:[],accountProfile:{fullName:profile.fullName,hasProfileImage:true,bio:profile.bio},
        media:[{selectionId:avatar,kind:'profile',normalizedJpegBase64:Buffer.from([255,216,255,219,index,255,217]).toString('base64')}],
    };
    const source = createFeatureAnalysisResultIdentity(input,'ai-stage-policy-v2.11');
    const alias = createPaidBasic2047FeatureReplayIdentity(input,source.operationKey);
    const raw:FeatureAnalysisResult['features'] = {
        gender:'female',genderConfidence:'medium',ownerConsistency:'same_person',appearanceGrade:3,exposureScore:1,
        businessClassification:'uncertain',businessConfidence:'low',accountContext:'personal',marriageEvidence:'none',
        partnerEvidence:'none',partnerExclusionContext:'none',oneLineOverview:'공개한 여행 사진에는 여행지의 풍경과 일상에서 남긴 짧은 기록이 담겨 있어요.',
        evidenceSelectionIds:{gender:[avatar],appearance:[avatar],exposure:[avatar],business:[],accountContext:[avatar],marriagePartner:[]},
    };
    const receipt = { candidateId,sourceOperationKey:source.operationKey,operationKey:alias.operationKey,
        triageOperationKey:`gender-triage:${digest('triage' + index)}`,resultHash:analysisV2CanonicalAiResultHash(raw),result:raw,
        triageOrigin:'checkpoint',historicalInput:index<5 ? {index} : null,
        originalOutcome:{candidateId,instagramId:username,profile,status:'analysis_unavailable',unavailableReason:'ai_response',
            normalizedSelectionIds:[],captions:[],mediaCoverage:{selectedCount:0,normalizedCount:0,failures:[]},
            feature:null,triage:null,genderOperationKey:null,genderResultHash:null,featureOperationKey:null,featureResultHash:null,mediaBundlePersisted:false} };
    return {input,receipt};
}

it('rebuilds seven typed results without a generator and registers only the selected bytes', async () => {
    const rows=Array.from({length:7},(_,index)=>kept(index));
    const raw=rows.map(row=>row.receipt);
    const followups=new Map(rows.slice(5).map((row,i)=>[row.receipt.operationKey,{index:i+5}]));
    const persistBundle=vi.fn(async (v:Parameters<AnalysisV2MediaArtifactStore['persistBundle']>[0])=>({
        requestId:claim.requestId,artifactKey:analysisV2MediaBundleArtifactKey(v.bundleId),artifactKind:'media_bundle' as const,
        contentSha256:digest(serializeAnalysisV2MediaBundle(v.media)),objectGeneration:'1',objectName:'synthetic',
        contentType:'application/octet-stream' as const,byteSize:77,
    }));
    const restoreInput=vi.fn(async (data:unknown)=>rows[(data as {index:number}).index].input);
    const run=(data:unknown)=>preparePaidBasic2047FeatureMaterialization(claim,data,followups,{restoreInput,mediaStore:{persistBundle}});
    const proofs=await run(raw);
    expect(proofs).toHaveLength(7);
    expect(persistBundle).toHaveBeenCalledTimes(7);
    expect(proofs.map(p=>p.evidence.operationKey)).toEqual(raw.map(r=>r.operationKey));
    vi.clearAllMocks();
    await expect(run(raw.slice(0,5))).rejects.toThrow();
    await expect(run([...raw.slice(0,6),raw[0]])).rejects.toThrow('MATERIALIZATION_SCOPE');
    await expect(run([{...raw[0],resultHash:digest('drift')},...raw.slice(1)])).rejects.toThrow('MATERIALIZATION_DRIFT');
    await expect(run([{...raw[0],triageOrigin:'safe_fallback'},...raw.slice(1)])).rejects.toThrow('EVIDENCE_DRIFT');
    const changed = {...raw[0].originalOutcome, profile: {...raw[0].originalOutcome.profile, bio: '다른 시점의 소개'}};
    await expect(run([{...raw[0], originalOutcome: changed},...raw.slice(1)])).rejects.toThrow('MATERIALIZATION_PROFILE_DRIFT');
    expect(persistBundle).not.toHaveBeenCalled();
});
