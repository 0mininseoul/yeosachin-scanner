'use client';

import { useState } from 'react';
import { formatCount, formatKrw, formatUsd, type ConsoleOverview, type OverviewBucket } from './console-data';
import { Card, Loading, Segmented } from './console-ui';
import { TrendChart } from './trend-chart';

function kstDayLabel(start: string): string {
    const [, month, day] = start.split('-');
    return `${Number(month)}/${Number(day)}`;
}

function bucketLabels(buckets: readonly OverviewBucket[], weekly: boolean) {
    const last = buckets.length - 1;
    const axis = buckets.map((bucket, i) => {
        if (i === last) return weekly ? '이번 주' : '오늘';
        if (weekly) return kstDayLabel(bucket.start);
        return i % 3 === 0 && i < last - 1 ? kstDayLabel(bucket.start) : '';
    });
    const tooltip = buckets.map((bucket, i) => {
        const base = weekly ? `${kstDayLabel(bucket.start)} 주` : kstDayLabel(bucket.start);
        return i === last ? `${base} · ${weekly ? '이번 주' : '오늘'}` : base;
    });
    return { axis, tooltip };
}

function sum(values: readonly (number | null)[]): number | null {
    let total = 0;
    for (const value of values) {
        if (value === null) return null;
        total += value;
    }
    return total;
}

type MetricsProps = { overview: ConsoleOverview | null; cherry?: boolean };

export function OverviewKpis({ overview, cherry = false }: MetricsProps) {
    const since = overview && new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric',
    }).format(new Date(overview.conversionSince));
    return <div className="ac-kpis ac-kpis--main">
        <Card className="ac-kpi ac-kpi--main">
            <div className="ac-kpi-l">현재 접속 중인 유저<span className="ac-live"><i />실시간</span></div>
            <div className="ac-kpi-v">{overview ? formatCount(overview.activeUsersNow) : '…'}<small>명</small></div>
            <div className="ac-meta">{overview && overview.activeUsersNow === null ? '방문 데이터 조회 불가' : '직전 5분 구간 · Amplitude'}</div>
        </Card>
        <Card className="ac-kpi ac-kpi--main">
            <div className="ac-kpi-l">누적 가입자<span className="ac-kpi-tag">{cherry ? '체리에서 신규 가입' : '카카오 가입'}</span></div>
            <div className="ac-kpi-v">{overview ? formatCount(overview.signups.total) : '…'}<small>명</small></div>
            <div className="ac-meta">{overview ? `오늘 +${formatCount(overview.signups.today)} · 최근 7일 +${formatCount(overview.signups.last7Days)}` : '불러오는 중'}</div>
        </Card>
        <Card className="ac-kpi ac-kpi--main">
            <div className="ac-kpi-l">방문자 대비 결제전환율<span className="ac-kpi-tag">{since ? `${since} 이후` : '집계 기간'}</span></div>
            <div className="ac-kpi-v">{overview ? (overview.conversion.ratePercent === null ? '미상' : overview.conversion.ratePercent.toFixed(2)) : '…'}{overview?.conversion.ratePercent != null ? <small>%</small> : null}</div>
            <div className="ac-meta">{overview ? `결제자 ${formatCount(overview.conversion.payers)}명 / 순방문자 ${formatCount(overview.conversion.visitors)}명` : '불러오는 중'}</div>
        </Card>
    </div>;
}

export function OverviewTrends({ overview, overviewError, cherry = false }: MetricsProps & { overviewError: string | null }) {
    const [period, setPeriod] = useState<'daily' | 'weekly'>('daily');
    const [costView, setCostView] = useState<'all' | 'apify'>('all');
    const buckets = overview ? (period === 'daily' ? overview.daily : overview.weekly) : [];
    const hasApifyCosts = !cherry && buckets.length > 0
        && buckets.every(b => b.apifyKnownCostUsd !== undefined && b.apifyConservativeCostUsd !== undefined);
    const apifyOnly = hasApifyCosts && costView === 'apify';
    const labels = bucketLabels(buckets, period === 'weekly');
    const span = period === 'daily' ? '최근 14일' : '최근 8주';
    const visitors = buckets.map(bucket => bucket.visitors);
    const visitorTotal = sum(visitors);
    const signups = buckets.map(bucket => bucket.signups ?? null);
    const signupTotal = sum(signups);
    const preflightRequests = buckets.map(bucket => bucket.preflightRequests);
    const preflightTotal = sum(preflightRequests);
    const splitPlans = buckets.every(bucket => bucket.standardOnlyPayers !== undefined && bucket.plusPayers !== undefined);
    const knownCosts = buckets.map(bucket => apifyOnly ? bucket.apifyKnownCostUsd! : bucket.knownCostUsd);
    const estimatedCosts = buckets.map((bucket, index) => {
        const conservative = apifyOnly ? bucket.apifyConservativeCostUsd : bucket.conservativeCostUsd;
        return conservative === undefined ? null : Math.max(0, conservative - knownCosts[index]!);
    });
    return <Card
        title="추이"
        className={cherry ? undefined : 'ac-overview-trends'}
        description={`${span} · ${period === 'daily' ? '일간' : '주간 (월요일 시작)'} · KST · 마지막 지점은 진행 중인 기간`}
        actions={<Segmented label="차트 기간 단위" value={period} onChange={setPeriod} options={[{ value: 'daily', label: '일간' }, { value: 'weekly', label: '주간' }]} />}
    >
        {!overview ? <Loading label={overviewError ? '추이를 불러오지 못했습니다.' : '추이를 불러오는 중…'} /> : <div className="ac-charts">
            <TrendChart
                title="순방문자"
                total={visitorTotal === null ? '미상' : `${formatCount(visitorTotal)}명`}
                totalNote={`${span} 합계`}
                labels={labels.axis}
                tooltipLabels={labels.tooltip}
                series={[{ name: '순방문자', color: '#2f5bea', fill: 'rgba(47,91,234,0.2)', values: visitors }]}
                format={value => `${formatCount(value)}명`}
                note={overview.visitorSource === 'unavailable' ? '방문 데이터를 조회할 수 없어 미상으로 표시합니다.' : `${cherry ? '체리' : '판독기'} 페이지 방문·활동 기준 · ${period === 'daily' ? '일' : '주'} 안에서 중복 제거`}
            />
            {!cherry && <TrendChart
                title="가입자"
                total={signupTotal === null ? '미상' : `${formatCount(signupTotal)}명`}
                totalNote={`${span} 합계`}
                labels={labels.axis}
                tooltipLabels={labels.tooltip}
                series={[{ name: '가입자', color: '#a43a78', fill: 'rgba(164,58,120,0.18)', values: signups }]}
                format={value => `${formatCount(value)}명`}
                note={signupTotal === null ? '가입자 데이터를 불러오지 못했습니다.' : '가입일 기준 · 탈퇴 계정 포함'}
            />}
            <TrendChart
                title="결제자"
                total={`${formatCount(buckets.reduce((t, b) => t + b.payers, 0))}명`}
                totalNote={`${span} 합계`}
                labels={labels.axis}
                tooltipLabels={labels.tooltip}
                series={cherry ? [
                    { name: '체리 결제자', color: '#2e9e5b', fill: 'rgba(46,158,91,0.24)', values: buckets.map(b => b.payers) },
                ] : [
                    { name: 'Basic', color: '#8ccba5', fill: 'rgba(140,203,165,0.24)', values: buckets.map(b => b.basicPayers) },
                    {
                        name: splitPlans ? 'Standard' : 'Standard · Plus',
                        color: '#2e9e5b', fill: 'rgba(46,158,91,0.24)',
                        values: buckets.map(b => splitPlans ? b.standardOnlyPayers ?? null : b.standardPayers),
                    },
                    ...(splitPlans ? [{ name: 'Plus', color: '#6b49bf', fill: 'rgba(107,73,191,0.24)', values: buckets.map(b => b.plusPayers ?? null) }] : []),
                ]}
                format={value => `${formatCount(value)}명`}
                pointTotal={cherry ? undefined : { label: '전체 결제자', values: buckets.map(b => b.payers) }}
                note={cherry ? '실결제 잔액이 있는 구독자 · 무료 이용권과 전액 환불 제외 · 기간 내 중복 제거' : '실결제일 기준 · 결제 후 환불·취소 포함 · 전체 결제자는 일·주 안에서 중복 제거'}
            />
            {!cherry && <TrendChart
                title="사전 분석 요청 건수"
                total={preflightTotal === null ? '미상' : `${formatCount(preflightTotal)}건`}
                totalNote={`${span} 합계`}
                labels={labels.axis}
                tooltipLabels={labels.tooltip}
                series={[{ name: '사전 분석 요청', color: '#7c4dcc', fill: 'rgba(124,77,204,0.2)', values: preflightRequests }]}
                format={value => `${formatCount(value)}건`}
                note={preflightTotal === null ? '사전 분석 요청 건수를 불러오지 못했습니다.' : '사전 분석 기록이 확인되는 대상 입력 · 입력일 기준'}
            />}
            {!cherry && <TrendChart
                title="매출"
                total={formatKrw(overview.revenue?.totalKrw)}
                totalNote={overview.revenue ? `${kstDayLabel(overview.revenue.since)}부터 누적` : '누적 매출'}
                labels={labels.axis}
                tooltipLabels={labels.tooltip}
                series={[{ name: '매출', color: '#087c8c', fill: 'rgba(8,124,140,0.22)', values: buckets.map(bucket => bucket.revenueKrw) }]}
                format={formatKrw}
                note={overview.revenue ? '결제일 기준 · 환불·취소 및 환불 예정 제외 · 부분 환불액 차감' : '매출 데이터를 불러오지 못했습니다.'}
            />}
            <TrendChart
                title="지출된 원가"
                actions={hasApifyCosts && <Segmented label="원가 범위" value={costView} onChange={setCostView} options={[
                    { value: 'all', label: '전체' }, { value: 'apify', label: 'Apify' },
                ]} />}
                total={formatUsd(sum(knownCosts))}
                totalNote={`${span} 합계 · ${cherry ? '사용량 기준 추정' : '확정'}`}
                labels={labels.axis}
                tooltipLabels={labels.tooltip}
                series={[
                    { name: cherry ? '사용량 기준 추정 원가' : '확정 원가', color: '#c47a06', fill: 'rgba(217,139,11,0.24)', values: knownCosts },
                    { name: '미확정 추정분', color: '#edbe6e', fill: 'rgba(237,190,110,0.24)', values: estimatedCosts },
                ]}
                format={formatUsd}
                note={cherry ? '체리 Apify 수집량과 AI 토큰 기준 · 사용량 미확인 호출은 예약액으로 표시 · 알림 발송비와 인프라 제외'
                    : apifyOnly ? '사전 분석·본 분석의 Apify 호출 · 예약 상한은 추정분에 포함'
                        : '결제하지 않은 preflight를 포함한 모든 Apify·AI 호출 · 인프라 비용 제외'}
            />
        </div>}
    </Card>;
}
