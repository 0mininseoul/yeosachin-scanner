'use client';

import type { AdminOrderFailureCause } from '@/lib/contracts/admin-order-failure-cause';
import {
    categorizeAnalysisFailureCode,
    rootAnalysisFailureCode,
    type AnalysisFailureRetryPolicy,
    type AnalysisFailureSeverity,
} from '@/lib/services/analysis/failure-categories';
import type { ChipTone } from './console-data';
import { Card, Chip } from './console-ui';

const POLICY_LABEL: Record<AnalysisFailureRetryPolicy, string> = {
    retry_bounded: '제한 횟수 재시도',
    wait: '대기 후 재개',
    fail_fast: '즉시 중단',
    drop: '중복 실행 무시',
};

const SEVERITY_TONE: Record<AnalysisFailureSeverity, ChipTone> = {
    info: 'info',
    warn: 'warn',
    error: 'block',
    critical: 'block',
};

const failedClock = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Why a paid order stopped: the stored root code, its category and how the pipeline treats it. */
export function OrderFailureCause({ cause }: { cause: AdminOrderFailureCause }) {
    const rootCode = rootAnalysisFailureCode(cause);
    if (!rootCode) return null;
    const category = categorizeAnalysisFailureCode(rootCode);
    const summaryOnly = !cause.failureErrorCode;
    return <Card title="실패 원인" description={category.description} actions={
        category.alertRoute === 'operator_urgent' ? <Chip tone="block">다른 주문도 영향 가능</Chip> : undefined
    }>
        <dl className="ac-order-failure-cause">
            <div><dt>분류</dt><dd><Chip tone={SEVERITY_TONE[category.severity]}>{category.label}</Chip></dd></div>
            <div><dt>처리 방식</dt><dd>{POLICY_LABEL[category.retryPolicy]}</dd></div>
            <div><dt>원인 코드</dt><dd><code>{rootCode}</code></dd></div>
            {cause.fulfillmentErrorCode && cause.fulfillmentErrorCode !== rootCode
                ? <div><dt>주문 요약 코드</dt><dd><code>{cause.fulfillmentErrorCode}</code></dd></div> : null}
            {cause.failedJobKey ? <div><dt>실패 단계</dt><dd><code>{cause.failedJobKey}</code></dd></div> : null}
            {cause.failedAt
                ? <div><dt>실패 시각</dt><dd><time dateTime={cause.failedAt}>{failedClock.format(new Date(cause.failedAt))}</time></dd></div>
                : null}
        </dl>
        {summaryOnly ? <p className="ac-empty">실패 영수증이 없어 주문 요약 코드로 분류했습니다.</p> : null}
    </Card>;
}
