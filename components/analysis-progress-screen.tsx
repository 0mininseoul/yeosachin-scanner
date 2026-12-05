'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { Archive, ChevronRight, Mail, ShieldCheck } from 'lucide-react';
import { PaidAnalysisFailure } from '@/components/paid-analysis-failure';
import { ProgressFaces } from '@/components/progress-faces';
import { TopBar, CaseCard, Eyebrow, PrimaryButton } from '@/components/case-ui';
import { ANALYSIS_PROGRESS_STEPS } from '@/lib/services/analysis/progress-retry';
import {
    analysisDurationProgressCopy,
    analysisV2EventCopy,
    analysisV2MutualReviewProgressCopy,
} from '@/lib/services/analysis/owner-view-presentation';
import { type AnalysisProgress } from '@/lib/services/analysis/progress-screen-state';
import { preferredProgressNarration } from '@/lib/services/analysis/v2-progress-client-state';

const V2_TRACK_PRESENTATION = [
    { key: 'relationshipAi', label: '맞팔·AI 판독' },
    { key: 'interactions', label: '위험 단서 수집' },
    { key: 'finalization', label: '위험도·총평 정리' },
] as const;

const ARCHIVE_LINK = 'mt-3 flex min-h-12 items-center justify-center gap-3 border border-blood px-4 py-3 text-[16px] font-bold text-blood-2 transition-colors';
const archiveLinkContent = <>
    <Archive aria-hidden="true" className="h-5 w-5" />
    보관함으로 이동
    <ChevronRight aria-hidden="true" className="h-5 w-5" />
</>;

const ARCHIVE_RESULT_GUIDANCE = '끝나면 보관함에서 결과를 확인할 수 있어요.';

/** `resultEmail` is null until the server answers; the guidance line stays reserved but hidden. */
function BackgroundAnalysisNotice({ resultEmail }: { resultEmail: boolean | null }) {
    const Icon = resultEmail ? Mail : ShieldCheck;
    return (
        <section aria-labelledby="background-analysis-notice-title"
            className="grid grid-cols-[36px_minmax(0,1fr)] gap-3 border border-line-2 bg-panel p-4">
            <span aria-hidden="true" className="grid h-9 w-9 place-items-center border border-line-2 bg-ink text-blood-2">
                <Icon className={`h-[19px] w-[19px] ${resultEmail === null ? 'invisible' : ''}`} />
            </span>
            <div>
                <h2 id="background-analysis-notice-title" className="text-[16px] font-extrabold leading-snug tracking-tight text-fg">
                    화면을 닫아도 괜찮아요
                </h2>
                <p className="mt-1 break-keep text-[14px] leading-relaxed text-fg-dim">
                    분석은 서버에서 계속 진행돼요.
                    <br />
                    {resultEmail === null
                        ? <span aria-hidden="true" className="invisible">{ARCHIVE_RESULT_GUIDANCE}</span>
                        : resultEmail
                            ? <>끝나면 <span className="font-semibold text-fg">결제할 때 입력한 이메일</span>로 결과 링크를 보내드릴게요.</>
                            : ARCHIVE_RESULT_GUIDANCE}
                </p>
            </div>
        </section>
    );
}

export function AnalysisProgressScreen({
    data, synthetic = false, devLive = false, onLogout, paidDuration, resultEmailNotificationAvailable = false,
    refreshError, retryButton,
}: {
    data: AnalysisProgress;
    synthetic?: boolean;
    devLive?: boolean;
    onLogout?: () => void;
    paidDuration: ReactNode;
    /** Only the server's paid-order check may enable the result email promise. Null while it loads. */
    resultEmailNotificationAvailable?: boolean | null;
    refreshError?: string | null;
    retryButton?: ReactNode;
}) {
    const mutualReviewProgress = analysisV2MutualReviewProgressCopy(data.events, data.mutualReview);
    const narration = preferredProgressNarration(data.progressStep, data.events);
    const activity = narration
        ? narration === data.progressStep ? narration : analysisV2EventCopy(narration)
        : '판독을 준비하고 있습니다.';
    const profilePrefix = data.activeProfile ? `@${data.activeProfile.maskedUsername} · ` : '';
    // Profile changes have their own visible label and do not change the stage announcement.
    const currentActivity = profilePrefix && activity.startsWith(profilePrefix)
        ? activity.slice(profilePrefix.length)
        : activity;

    const activeAnalysis = !synthetic && data.status === 'processing' && !data.publicationLagReset && (!data.demo || devLive);

    return (
        <div className="min-h-dvh">
            <TopBar
                home={Boolean(onLogout)}
                right={
                    <button
                        onClick={onLogout}
                        disabled={!onLogout}
                        className="text-[14px] font-medium text-fg-dim transition-colors hover:text-fg"
                    >
                        로그아웃
                    </button>
                }
            />

            <main className="mx-auto flex max-w-[460px] flex-col px-5 pb-8 pt-4">
                {refreshError && (
                    <div className="mb-5 border border-line-2 bg-panel px-4 py-3">
                        <p role="status" className="text-[14px] leading-relaxed text-fg">
                            {refreshError} 마지막으로 확인한 진행 상황을 표시하고 있어요.
                        </p>
                        <div className="mt-3">{retryButton}</div>
                    </div>
                )}

                <header className="mb-5 text-center">
                    <h1 className="text-balance break-keep text-[22px] font-extrabold leading-snug tracking-tight text-fg min-[380px]:text-[24px]"
                        aria-live={activeAnalysis ? undefined : 'polite'} aria-atomic={activeAnalysis ? undefined : true}>
                        {activeAnalysis ? '꼼꼼하게 정밀 분석 중이에요.' : currentActivity}
                    </h1>
                    <p className="mt-1.5 text-balance break-keep text-[14px] leading-relaxed text-fg-dim">
                        {activeAnalysis && data.pipelineVersion === 'v2'
                            ? paidDuration
                            : analysisDurationProgressCopy(synthetic)}
                    </p>
                    {activeAnalysis && <p role="status" aria-atomic="true" className="sr-only">{currentActivity}</p>}
                </header>

                <div
                    className="relative h-[184px] w-[184px] self-center"
                    role="progressbar"
                    aria-label="전체 진행률"
                    aria-valuenow={Math.round(data.progress)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                >
                    <div
                        aria-hidden="true"
                        className="anim-radar absolute inset-0 rounded-full motion-reduce:animate-none"
                        style={{ background: 'conic-gradient(from 0deg, transparent 0deg, rgba(228,19,42,0.30) 46deg, transparent 64deg)' }}
                    />
                    <div
                        aria-hidden="true"
                        className="absolute inset-0 rounded-full transition-[background] duration-500"
                        style={{
                            background: `conic-gradient(var(--color-blood) 0 ${data.progress}%, var(--color-line) ${data.progress}% 100%)`,
                            WebkitMask: 'radial-gradient(circle, transparent 0 80px, #000 80px)',
                            mask: 'radial-gradient(circle, transparent 0 80px, #000 80px)',
                        }}
                    />
                    <div aria-hidden="true" className="absolute inset-[24px] rounded-full border border-line" />
                    <div aria-hidden="true" className="absolute inset-[48px] rounded-full border border-line/70" />
                    <div aria-hidden="true" className="absolute inset-0 flex flex-col items-center justify-center">
                        <span className="mb-2 text-[14px] font-semibold text-fg-dim">전체 진행률</span>
                        <span className="num flex items-baseline text-fg">
                            <span className="text-[52px] font-bold leading-none tracking-[-0.03em]">{Math.round(data.progress)}</span>
                            <span className="ml-0.5 text-[22px] font-semibold leading-none text-fg-dim">%</span>
                        </span>
                    </div>
                </div>

                {data.pipelineVersion === 'v2' && (
                    <div data-amp-block>
                        <ProgressFaces
                            allowLocalAssets={synthetic}
                            key={data.id}
                            active={data.activeProfile}
                            candidateMedia={data.candidateMedia}
                            publicationLagReset={data.publicationLagReset}
                        />
                    </div>
                )}
                {(data.activeProfile || mutualReviewProgress) && (
                    <p data-amp-mask className="mt-3 break-all text-center text-[14px] leading-relaxed text-fg-dim">
                        {data.activeProfile && `@${data.activeProfile.maskedUsername}`}
                        {mutualReviewProgress && (
                            <span className="num block break-keep">{mutualReviewProgress}</span>
                        )}
                    </p>
                )}

                <ul aria-label="판독 작업 상태" className="mt-4 w-full">
                    {data.pipelineVersion === 'v2' && data.tracks
                        ? V2_TRACK_PRESENTATION.map(({ key, label }, index) => {
                            const track = data.tracks![key];
                            const isComplete = track.state === 'completed';
                            const isRunning = track.state === 'running';
                            return (
                                <li key={key} className={`flex min-h-12 items-center gap-3 py-3 ${index === V2_TRACK_PRESENTATION.length - 1 ? '' : 'border-b border-line'}`}>
                                    <span aria-hidden="true" className={`w-0.5 self-stretch ${isComplete ? 'bg-blood' : isRunning ? 'bg-blood-2' : 'bg-line-2'}`} />
                                    <span className={`text-[15px] ${isComplete || isRunning ? 'font-semibold text-fg' : 'text-fg-dim'}`}>{label}</span>
                                    <span className={`ml-auto whitespace-nowrap text-[14px] font-bold ${isComplete ? 'text-jade' : isRunning ? 'text-blood-2' : 'text-fg-dim'}`}>
                                        {isComplete ? '완료' : isRunning ? '진행 중' : '대기'}
                                    </span>
                                </li>
                            );
                        })
                        : ANALYSIS_PROGRESS_STEPS.map((step, index) => {
                            const isComplete = data.progress >= step.threshold;
                            const isCurrent = data.progress >= (ANALYSIS_PROGRESS_STEPS[index - 1]?.threshold || 0) && data.progress < step.threshold;
                            return (
                                <li key={step.label} className={`flex min-h-12 items-center gap-3 py-3 ${index === ANALYSIS_PROGRESS_STEPS.length - 1 ? '' : 'border-b border-line'}`}>
                                    <span aria-hidden="true" className={`w-0.5 self-stretch ${isComplete ? 'bg-blood' : isCurrent ? 'bg-blood-2' : 'bg-line-2'}`} />
                                    <span className={`text-[15px] ${isComplete || isCurrent ? 'font-semibold text-fg' : 'text-fg-dim'}`}>{step.label}</span>
                                    <span className={`ml-auto whitespace-nowrap text-[14px] font-bold ${isComplete ? 'text-jade' : isCurrent ? 'text-blood-2' : 'text-fg-dim'}`}>
                                        {isComplete ? '완료' : isCurrent ? '진행 중' : '대기'}
                                    </span>
                                </li>
                            );
                        })}
                </ul>

                {data.backgroundProcessing ? (
                    <div className="mt-4">
                        <BackgroundAnalysisNotice resultEmail={resultEmailNotificationAvailable} />
                        {onLogout ? <Link href="/mypage" className={`${ARCHIVE_LINK} hover:bg-blood/10`}>{archiveLinkContent}</Link>
                            : <span aria-disabled="true" className={ARCHIVE_LINK}>{archiveLinkContent}</span>}
                    </div>
                ) : (
                    <p className="mt-5 border border-blood/45 bg-blood/[0.09] px-4 py-3 text-center text-[14px] font-bold leading-relaxed text-blood-2">
                        판독이 끝날 때까지 이 페이지를 닫지 마세요
                    </p>
                )}
            </main>
        </div>
    );
}


export function AnalysisProgressFailureScreen({
    data, onStartAgain, refreshError,
}: {
    data: AnalysisProgress;
    onStartAgain?: () => void;
    refreshError?: string | null;
}) {
    return <div className="flex min-h-dvh flex-col items-center justify-center px-5">
        {refreshError && <p role="status" className="mb-4 text-fg-dim">{refreshError}</p>}
        {data.paidFailureOrder ? <PaidAnalysisFailure className="w-full max-w-[400px]" readOnly={!onStartAgain} /> : (
            <CaseCard bracket="var(--color-blood)" className="w-full max-w-[400px] p-8 text-center">
                <Eyebrow className="justify-center">판독 중단</Eyebrow>
                <h1 className="mt-4 text-[22px] font-extrabold tracking-tight text-fg">판독에 실패했습니다</h1>
                <p data-amp-mask className="mt-3 text-[14px] leading-relaxed text-fg-dim">
                    {data.errorMessage || '판독 중 오류가 발생했습니다.'}
                </p>
                <div className="mt-7">
                    <PrimaryButton onClick={onStartAgain} disabled={!onStartAgain}>새 분석 시작하기</PrimaryButton>
                </div>
            </CaseCard>
        )}
    </div>;
}
