'use client';

import type { PreflightStatusV1 } from '@/lib/contracts/analysis-v2';
import { AnalysisTargetCard } from '@/components/analysis-preflight-presentation';
import { AnalysisPlanCards, AnalysisPlanSection } from '@/components/analysis-plan-selection';
import { BliteProfileResultScreen, BliteResultScreen } from '@/components/blite-result';
import type { PrecheckoutBliteV1 } from '@/lib/services/precheckout/blite-contract';
import type { BliteViewedScreen } from '@/lib/services/precheckout/blite-status-contract';

type ReadyPreflight = Extract<PreflightStatusV1, { status: 'ready' }>;

/** Read-only replay of the preflight result the user saw on /analyze. No checkout actions. */
export function PreflightScreen({ preflight, viewedScreen, dto, postsCount, showProfileImage }: {
    preflight: ReadyPreflight;
    viewedScreen?: BliteViewedScreen;
    dto?: PrecheckoutBliteV1;
    /** Recorded post total; the empty-feed screen is replayed only when it is a known 0. */
    postsCount?: number;
    showProfileImage: boolean;
}) {
    if (viewedScreen === 'profile') {
        return <BliteProfileResultScreen targetUsername={preflight.target.username} profile={{
            followersCount: preflight.target.followersCount,
            followingCount: preflight.target.followingCount,
            ...(postsCount === undefined ? {} : { postsCount }),
        }} />;
    }
    if (viewedScreen === 'result' && dto) {
        return <BliteResultScreen targetUsername={preflight.target.username} targetProfileImage={showProfileImage ? preflight.target.profileImage : null} dto={dto} />;
    }
    return <>
        <p className="mt-4 text-[14px] text-fg-dim">
            {viewedScreen === 'result'
                ? 'B-lite 결과를 본 기록이 있습니다. 결과 보관 기간이 지난 경우 저장된 플랜 화면을 참고할 수 있습니다.'
                : '미리보기 화면 기록이 없어 저장된 플랜 화면을 표시합니다.'}
        </p>
        <AnalysisTargetCard target={preflight.target} />
        <AnalysisPlanSection>
            <AnalysisPlanCards plans={preflight.plans} requiredPlan={preflight.requiredPlan} selectedPlan={preflight.requiredPlan} />
        </AnalysisPlanSection>
    </>;
}
