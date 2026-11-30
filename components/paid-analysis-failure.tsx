import Link from 'next/link';
import { CaseCard, Eyebrow, ghostCls, primaryCls } from '@/components/case-ui';

export function PaidAnalysisFailure({
    outcome,
    orderUrl,
    className = '',
}: {
    outcome: 'refund_required' | 'no_charge' | null;
    orderUrl?: string;
    className?: string;
}) {
    return (
        <CaseCard className={`p-7 text-center ${className}`} bracket="var(--color-blood)">
            <Eyebrow className="justify-center">판독 중단</Eyebrow>
            <h1 className="mt-3 text-[22px] font-extrabold tracking-tight text-fg">
                판독을 완료하지 못했어요
            </h1>
            <p className="mt-3 text-[14px] leading-relaxed text-fg-dim">
                {outcome === null
                    ? '이 주문의 상태와 결제 안내는 구매 현황에서 확인해 주세요.'
                    : <>
                        죄송합니다 ㅠㅠ 이 남자 어려운 남자네요..<br />
                        열심히 분석해봤지만 위장여사친을 판독하지 못했어요.
                        {outcome === 'refund_required' && <><br />결제해 주신 건은 3영업일 이내에 환불해드릴게요.</>}
                    </>}
            </p>
            <div className="mt-6 grid gap-2">
                {orderUrl && <Link href={orderUrl} className={primaryCls}>구매 현황 보기</Link>}
                <a href="mailto:contact@ascentum.co.kr" className={ghostCls}>고객센터 문의</a>
            </div>
        </CaseCard>
    );
}
