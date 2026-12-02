'use client';

import { useMemo } from 'react';
import type { ApifyAccountCreditInventoryRow } from '@/lib/contracts/apify-account-credit-inventory';
import { APIFY_FREE_CREDENTIAL_SLOTS } from '@/lib/services/instagram/providers/types';
import {
    accountTone,
    adminOrderStatus,
    formatCount,
    formatUsd,
    remainingRatio,
    type AdminOrderRow,
    type ConsoleOverview,
} from './console-data';
import { Card, Chip, ErrorNotice, Loading, Meter } from './console-ui';
import { OverviewKpis, OverviewTrends } from './overview-metrics';

type AttentionItem = {
    key: string;
    tone: 'warn' | 'block';
    title: string;
    detail: string;
    action: string;
    onOpen: () => void;
};

function formatWaitDuration(seconds: number | null): string {
    if (seconds === null) return '미상';
    const minutes = Math.floor(seconds / 60);
    if (minutes === 0) return '1분 미만';
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes / 60) % 24;
    const remainder = minutes % 60;
    return [days > 0 && `${formatCount(days)}일`, hours > 0 && `${hours}시간`, remainder > 0 && `${remainder}분`]
        .filter(Boolean).join(' ');
}

export function OverviewView({
    overview, overviewError, onRetryOverview,
    inventory, inventoryError, orders, ordersLoading,
    onOpenOrder, onOpenAccounts, onOpenOrders,
}: {
    overview: ConsoleOverview | null;
    overviewError: string | null;
    onRetryOverview: () => void;
    inventory: readonly ApifyAccountCreditInventoryRow[] | null;
    inventoryError: string | null;
    orders: readonly AdminOrderRow[];
    ordersLoading: boolean;
    onOpenOrder: (row: AdminOrderRow) => void;
    onOpenAccounts: () => void;
    onOpenOrders: () => void;
}) {
    const paid = inventory?.find(row => row.credentialSlot === 'secondary');
    const free = APIFY_FREE_CREDENTIAL_SLOTS.map(slot => ({ slot, row: inventory?.find(row => row.credentialSlot === slot) }));
    const freeReady = free.filter(item => accountTone(item.row).tone === 'ok').length;
    const freeTones = free.map(item => accountTone(item.row).tone);

    const attention = useMemo<AttentionItem[]>(() => {
        const orderItems = orders.map(row => ({ row, status: adminOrderStatus(row) }))
            .filter(item => item.status.tone === 'warn' || item.status.tone === 'block')
            .map(item => {
                const gaps = item.row.bundle?.gapCodes ?? [];
                return {
                    key: `order:${item.row.orderId}`,
                    tone: item.status.tone === 'block' ? 'block' as const : 'warn' as const,
                    title: `주문 @${item.row.targetInstagramId} · ${item.status.label}`,
                    detail: gaps.length > 0 ? `${item.status.reason} · ${gaps.join(', ')}` : item.status.reason,
                    action: '주문 열기',
                    onOpen: () => onOpenOrder(item.row),
                };
            });
        const accountItems = inventory ? inventory
            .map(row => ({ row, tone: accountTone(row) }))
            .filter(item => item.tone.tone === 'warn' || item.tone.tone === 'block')
            .map(item => ({
                key: `account:${item.row.credentialSlot}`,
                tone: item.tone.tone as 'warn' | 'block',
                title: `${item.row.credentialSlot} 계정`,
                detail: item.tone.reason,
                action: '계정 보기',
                onOpen: onOpenAccounts,
            })) : [];
        return [...orderItems, ...accountItems].sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'block' ? -1 : 1));
    }, [inventory, onOpenAccounts, onOpenOrder, orders]);

    const today = overview?.today;
    const analysisWait = overviewError ? null : overview?.analysisWait;
    const waitLoading = !overview && !overviewError;

    return <div className="ac-stack">
        <ErrorNotice message={overviewError} onRetry={onRetryOverview} />
        <OverviewKpis overview={overview} />

        <div className="ac-kpis">
            <Card className="ac-kpi">
                <div className="ac-kpi-l">분석 대기</div>
                <div className="ac-kpi-v">{analysisWait ? <>{formatCount(analysisWait.orderCount)}<small>건</small></> : waitLoading ? '…' : '미상'}</div>
                <div className="ac-meta">결제 완료 · 분석 시작 전</div>
            </Card>
            <Card className="ac-kpi">
                <div className="ac-kpi-l">현재 대기 시간</div>
                <div className="ac-kpi-v ac-kpi-v--text">{analysisWait ? (analysisWait.orderCount === 0 ? '대기 없음' : formatWaitDuration(analysisWait.longestWaitSeconds)) : waitLoading ? '…' : '미상'}</div>
                <div className="ac-meta">결제 후 최장 대기{analysisWait?.averageWaitSeconds != null ? ` · 평균 ${formatWaitDuration(analysisWait.averageWaitSeconds)}` : ''}</div>
            </Card>
        </div>

        <div className="ac-kpis">
            <Card className="ac-kpi ac-kpi--alert">
                <div className="ac-kpi-l">확인 필요<Chip tone="block">조치</Chip></div>
                <div className="ac-kpi-v">{attention.length}<small>건</small></div>
                <div className="ac-meta">주문 {attention.filter(item => item.key.startsWith('order')).length} · 계정 {attention.filter(item => item.key.startsWith('account')).length} · 로드된 데이터 기준</div>
            </Card>
            <Card className="ac-kpi">
                <div className="ac-kpi-l">유료 계정 잔액<span className="ac-kpi-tag">secondary</span></div>
                <div className="ac-kpi-v">{paid && paid.freshnessState === 'fresh' ? formatUsd(paid.effectiveRemainingUsd) : '미상'}<small>/ {paid && paid.freshnessState === 'fresh' ? formatUsd(paid.monthlyLimitUsd) : '미상'}</small></div>
                <Meter ratio={remainingRatio(paid)} />
                <div className="ac-meta">{inventoryError ? '계정 상태를 불러오지 못했습니다' : `이번 주기 사용 ${paid && paid.freshnessState === 'fresh' ? formatUsd(paid.monthlyUsageUsd) : '미상'}`}</div>
            </Card>
            <Card className="ac-kpi">
                <div className="ac-kpi-l">Apify 사용 가능 무료 토큰<span className="ac-kpi-tag">무료 9개 중</span></div>
                <div className="ac-kpi-v">{inventory ? freeReady : '…'}<small>/ 9개</small></div>
                <div className="ac-meta">주의 {freeTones.filter(t => t === 'warn').length} · 차단 {freeTones.filter(t => t === 'block').length} · 제외 {freeTones.filter(t => t === 'none').length}</div>
            </Card>
            <Card className="ac-kpi">
                <div className="ac-kpi-l">오늘 총 원가<span className="ac-kpi-tag">모든 호출 · KST</span></div>
                <div className="ac-kpi-v">{today ? formatUsd(today.knownCostUsd) : '…'}<small>확정</small></div>
                <div className="ac-meta">{today ? `보수 추정 상한 ${formatUsd(today.conservativeCostUsd)} · 미정산 호출 ${formatCount(today.unsettledCalls)}건` : '불러오는 중'}</div>
                {today ? <div className="ac-meta">preflight {formatUsd(today.preflightCostUsd)} · 분석 수집 {formatUsd(today.analysisCostUsd)} · AI {formatUsd(today.aiCostUsd)}</div> : null}
            </Card>
        </div>

        <div className="ac-cols">
            <Card title="확인 필요" description="심각도 순 · 현재 로드된 주문과 계정에서만 계산" actions={<button type="button" className="ac-btn ac-btn--sm" onClick={onOpenOrders}>주문 전체 보기</button>}>
                {ordersLoading && orders.length === 0 ? <Loading label="확인 필요 항목을 계산하는 중…" /> : attention.length === 0
                    ? <p className="ac-empty">현재 로드된 데이터에서 확인이 필요한 항목이 없습니다.</p>
                    : <ul className="ac-attention">{attention.map(item => <li key={item.key}>
                        <Chip tone={item.tone}>{item.tone === 'block' ? '차단' : '주의'}</Chip>
                        <div className="ac-attention-body"><b>{item.title}</b><span>{item.detail}</span></div>
                        <button type="button" className="ac-link" onClick={item.onOpen}>{item.action} →</button>
                    </li>)}</ul>}
            </Card>
            <Card title="Apify 계정 풀" description="잔여 USD · 스냅샷 신선도 반영" actions={<button type="button" className="ac-btn ac-btn--sm" onClick={onOpenAccounts}>관리</button>}>
                {!inventory ? <Loading label={inventoryError ?? '계정 상태를 불러오는 중…'} /> : <div className="ac-pool">
                    <div className="ac-pool-item is-paid">
                        <div className="ac-pool-top"><span className="ac-pool-name">secondary <span className="ac-role">유료 · 우선순위 1</span></span><b>{paid && paid.freshnessState === 'fresh' ? formatUsd(paid.effectiveRemainingUsd) : '미상'}</b></div>
                        <Meter ratio={remainingRatio(paid)} />
                    </div>
                    {free.map(item => {
                        const tone = accountTone(item.row);
                        return <div key={item.slot} className="ac-pool-item">
                            <div className="ac-pool-top"><span className="ac-pool-name"><span className={`ac-sd ac-sd-${tone.tone}`} aria-label={tone.label} /> {item.slot}</span><b>{item.row && item.row.freshnessState === 'fresh' ? formatUsd(item.row.effectiveRemainingUsd) : '미상'}</b></div>
                            <Meter ratio={remainingRatio(item.row)} tone={tone.tone} />
                        </div>;
                    })}
                </div>}
            </Card>
        </div>

        <OverviewTrends overview={overview} overviewError={overviewError} />
    </div>;
}
