import Link from 'next/link';
import { CaseCard, Eyebrow, ghostCls, primaryCls } from '@/components/case-ui';

export function PaidAnalysisFailure({
    orderUrl,
    className = '',
}: {
    orderUrl?: string;
    className?: string;
}) {
    return (
        <CaseCard className={`p-7 text-center ${className}`} bracket="var(--color-blood)">
            <Eyebrow className="justify-center">정밀 분석 안내</Eyebrow>
            <h1 className="mt-3 text-[22px] font-extrabold tracking-tight text-fg">
                정밀 분석이 필요해요
            </h1>
            <p className="mt-3 text-[14px] leading-relaxed text-fg-dim">
                이 남자 어려운 남자네요.<br />
                조금 더 꼼꼼하게 살펴보고, 1영업일 이내에 분석 결과를 이메일로 보내드릴게요.
            </p>
            <div className="mt-6 grid gap-2">
                {orderUrl && <Link href={orderUrl} className={primaryCls}>구매 현황 보기</Link>}
                <a href="mailto:contact@ascentum.co.kr" className={ghostCls}>고객센터 문의</a>
            </div>
        </CaseCard>
    );
}
