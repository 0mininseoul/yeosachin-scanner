'use client';

import type { PreflightStatusV1 } from '@/lib/contracts/analysis-v2';
import { AnalysisTargetCard } from '@/components/analysis-preflight-presentation';
import { AnalysisPlanCards, AnalysisPlanSection } from '@/components/analysis-plan-selection';
import { BliteProfileResultScreen, BliteResultScreen, PrecheckoutFallbackScreen } from '@/components/blite-result';
import type { PrecheckoutBliteV1 } from '@/lib/services/precheckout/blite-contract';
import type { BliteViewedScreen } from '@/lib/services/precheckout/blite-status-contract';

type ReadyPreflight = Extract<PreflightStatusV1, { status: 'ready' }>;

/** Read-only replay of the preflight result the user saw on /analyze. No checkout actions. */
export function PreflightScreen({ preflight, viewedScreen, dto }: {
    preflight: ReadyPreflight;
    viewedScreen?: BliteViewedScreen;
    dto?: PrecheckoutBliteV1;
}) {
    if (viewedScreen === 'fallback_plans' || viewedScreen === 'fallback_retry') {
        return <PrecheckoutFallbackScreen action={viewedScreen === 'fallback_retry' ? 'retry' : 'plans'} />;
    }
    if (viewedScreen === 'profile') {
        return <BliteProfileResultScreen profile={{
            followersCount: preflight.target.followersCount,
            followingCount: preflight.target.followingCount,
        }} />;
    }
    if (viewedScreen === 'result') {
        return dto
            ? <BliteResultScreen targetUsername={preflight.target.username} targetProfileImage={preflight.target.profileImage} dto={dto} />
            : <p className="mt-4 text-[14px] text-fg-dim">B-lite 결과를 본 기록이 있습니다. 저장된 결과는 현재 조회할 수 없습니다.</p>;
    }
    return <>
        <p className="mt-4 text-[14px] text-fg-dim">미리보기 화면 기록이 없어 저장된 플랜 화면을 표시합니다.</p>
        <AnalysisTargetCard target={preflight.target} />
        <AnalysisPlanSection>
            <AnalysisPlanCards plans={preflight.plans} requiredPlan={preflight.requiredPlan} selectedPlan={preflight.requiredPlan} />
        </AnalysisPlanSection>
    </>;
}
