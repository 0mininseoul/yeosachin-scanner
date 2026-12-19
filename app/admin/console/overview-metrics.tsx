'use client';

import { useState } from 'react';
import { formatCount, formatKrw, formatUsd, type ConsoleOverview, type OverviewBucket } from './console-data';
import { Card, Loading, Segmented } from './console-ui';
import { OverviewChartGrid, type OverviewCharts } from './overview-chart-grid';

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

/** "12/8 21시" for a window that starts within a day, "11/19" for one that starts at KST midnight. */
export function conversionSinceLabel(iso: string): { label: string; withinDay: boolean } {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23',
    }).formatToParts(new Date(iso)).map(part => [part.type, part.value]));
    const hour = Number(parts.hour);
    return { label: `${parts.month}/${parts.day}${hour ? ` ${hour}시` : ''}`, withinDay: hour !== 0 };
}

export function OverviewKpis({ overview, cherry = false }: MetricsProps) {
    const since = overview ? conversionSinceLabel(overview.conversionSince) : null;
    return <div className="ac-kpis ac-kpis--main">
        <Card className="ac-kpi ac-kpi--main">
            <div className="ac-kpi-l">현재 접속 중인 유저<span className="ac-live"><i />실시간</span></div>
            <div className="ac-kpi-v">{overview ? formatCount(overview.activeUsersNow) : '…'}<small>명</small></div>
            <div className="ac-meta">{overview && overview.activeUsersNow === null ? '방문 데이터 조회 불가' : '직전 5분 구간 · Amplitude'}</div>
        </Card>
        <Card className="ac-kpi ac-kpi--main">
            <div className="ac-kpi-l">누적 가입자<span className="ac-kpi-tag">{cherry ? '체리 로그인 유저' : '카카오 가입'}</span></div>
            <div className="ac-kpi-v">{overview ? (overview.signups ? formatCount(overview.signups.total) : '미상') : '…'}{overview?.signups !== null ? <small>명</small> : null}</div>
            <div className="ac-meta">{overview
                ? (overview.signups ? `오늘 +${formatCount(overview.signups.today)} · 최근 7일 +${formatCount(overview.signups.last7Days)}` : '가입 유저 데이터 조회 불가')
                : '불러오는 중'}</div>
        </Card>
        {cherry && <Card className="ac-kpi ac-kpi--main">
            <div className="ac-kpi-l">유료 구독자<span className="ac-kpi-tag">현재 진행 중</span></div>
            <div className="ac-kpi-v">{overview ? (overview.subscribers ? formatCount(overview.subscribers.total) : '미상') : '…'}{!overview || overview.subscribers ? <small>명</small> : null}</div>
            <div className="ac-meta">{overview
                ? (overview.subscribers ? `해지 예정 ${formatCount(overview.subscribers.canceling)}명 포함` : '구독 데이터 조회 불가')
                : '불러오는 중'}</div>
        </Card>}
        <Card className="ac-kpi ac-kpi--main">
            <div className="ac-kpi-l">{overview?.conversion.base === 'plan_viewers' || (!overview && cherry) ? '결제전환율' : '방문자 대비 결제전환율'}<span className="ac-kpi-tag">{since ? `${since.label} 이후` : '집계 기간'}</span></div>
            <div className="ac-kpi-v">{overview ? (overview.conversion.ratePercent === null ? '미상' : overview.conversion.ratePercent.toFixed(2)) : '…'}{overview?.conversion.ratePercent != null ? <small>%</small> : null}</div>
            <div className="ac-meta" title={since?.withinDay ? 'Amplitude는 하루 단위로만 중복을 없애서, 시작일은 시간대별 방문자를 더했습니다. 순방문자가 실제보다 조금 많게 잡힐 수 있습니다.' : undefined}>
                {overview ? `결제자 ${formatCount(overview.conversion.payers)}명 / ${overview.conversion.base === 'plan_viewers'
                    ? `플랜 화면 조회자 ${formatCount(overview.conversion.planViewers)}명` : `순방문자 ${formatCount(overview.conversion.visitors)}명`}${since?.withinDay ? ' (시작일은 시간대별 합산)' : ''}` : '불러오는 중'}
            </div>
        </Card>
    </div>;
}

export function OverviewTrends({ overview, overviewError, cherry = false }: MetricsProps & { overviewError: string | null }) {
    const [period, setPeriod] = useState<'daily' | 'weekly'>('daily');
    const [costView, setCostView] = useState<'all' | 'apify'>('all');
    const [signupView, setSignupView] = useState<'new' | 'cumulative'>('new');
    const buckets = overview ? (period === 'daily' ? overview.daily : overview.weekly) : [];
    const hasApifyCosts = !cherry && buckets.length > 0
        && buckets.every(b => b.apifyKnownCostUsd !== undefined && b.apifyConservativeCostUsd !== undefined);
    const apifyOnly = hasApifyCosts && costView === 'apify';
    const labels = bucketLabels(buckets, period === 'weekly');
    const span = period === 'daily' ? '최근 14일' : '최근 8주';
    const visitors = buckets.map(bucket => bucket.visitors);
    const visitorTotal = sum(visitors);
    // Cherry can show its users as a running total since launch; the last point is everyone who has joined.
    const cumulativeSignups = cherry && signupView === 'cumulative';
    const signups = buckets.map(bucket => (cumulativeSignups ? bucket.cumulativeSignups : bucket.signups) ?? null);
    const signupTotal = cumulativeSignups ? signups.at(-1) ?? null : sum(signups);
    const signupName = cherry ? (cumulativeSignups ? '누적 가입 유저' : '가입 유저') : '가입자';
    const preflightRequests = buckets.map(bucket => bucket.preflightRequests);
    const preflightTotal = sum(preflightRequests);
    const splitPlans = buckets.every(bucket => bucket.standardOnlyPayers !== undefined && bucket.plusPayers !== undefined);
    // A separate Pro series: shown only with the split Standard/Plus series (otherwise the combined
    // 'Standard · Plus' series would double count Pro) and once every bucket returns proPayers.
    const showPro = splitPlans && buckets.length > 0 && buckets.every(bucket => bucket.proPayers !== undefined);
    const knownCosts = buckets.map(bucket => apifyOnly ? bucket.apifyKnownCostUsd! : bucket.knownCostUsd);
    const estimatedCosts = buckets.map((bucket, index) => {
        const conservative = apifyOnly ? bucket.apifyConservativeCostUsd : bucket.conservativeCostUsd;
        return conservative === undefined ? null : Math.max(0, conservative - knownCosts[index]!);
    });
    const chartLabels = { labels: labels.axis, tooltipLabels: labels.tooltip };
    const people = (value: number) => `${formatCount(value)}명`;
    const charts: OverviewCharts = {
        visitors: {
            ...chartLabels,
            title: '순방문자',
            total: visitorTotal === null ? '미상' : people(visitorTotal),
            totalNote: `${span} 합계`,
            series: [{ name: '순방문자', color: '#2f5bea', fill: 'rgba(47,91,234,0.2)', values: visitors }],
            format: people,
            note: overview?.visitorSource === 'unavailable' ? '방문 데이터를 조회할 수 없어 미상으로 표시합니다.'
                : `${cherry ? '체리' : '판독기'} 페이지 방문·활동 기준 · ${period === 'daily' ? '일' : '주'} 안에서 중복 제거`,
        },
        signups: {
            ...chartLabels,
            title: cherry ? '가입 유저' : '가입자',
            actions: cherry && <Segmented label="가입 유저 보기 방식" value={signupView} onChange={setSignupView} options={[
                { value: 'new', label: '신규' }, { value: 'cumulative', label: '누적' },
            ]} />,
            total: signupTotal === null ? '미상' : people(signupTotal),
            totalNote: cumulativeSignups ? '지금까지 누적' : `${span} 합계`,
            series: [{ name: signupName, color: '#a43a78', fill: 'rgba(164,58,120,0.18)', values: signups }],
            format: people,
            note: signupTotal === null ? `${cherry ? '가입 유저' : '가입자'} 데이터를 불러오지 못했습니다.`
                : cherry ? `체리 첫 로그인일 기준 · 판독기 회원 포함${cumulativeSignups ? ' · 체리 오픈 이후 각 기간 끝까지 누적' : ''}`
                    : '가입일 기준 · 탈퇴 계정 포함',
        },
        payers: {
            ...chartLabels,
            title: '결제자',
            total: people(buckets.reduce((total, bucket) => total + bucket.payers, 0)),
            totalNote: `${span} 합계`,
            series: cherry ? [
                { name: '체리 결제자', color: '#2e9e5b', fill: 'rgba(46,158,91,0.24)', values: buckets.map(b => b.payers) },
            ] : [
                { name: 'Basic', color: '#8ccba5', fill: 'rgba(140,203,165,0.24)', values: buckets.map(b => b.basicPayers) },
                {
                    name: splitPlans ? 'Standard' : 'Standard · Plus',
                    color: '#2e9e5b', fill: 'rgba(46,158,91,0.24)',
                    values: buckets.map(b => splitPlans ? b.standardOnlyPayers ?? null : b.standardPayers),
                },
                ...(splitPlans ? [{ name: 'Plus', color: '#6b49bf', fill: 'rgba(107,73,191,0.24)', values: buckets.map(b => b.plusPayers ?? null) }] : []),
                ...(showPro ? [{ name: 'Pro', color: '#d9822b', fill: 'rgba(217,130,43,0.24)', values: buckets.map(b => b.proPayers ?? null) }] : []),
            ],
            format: people,
            pointTotal: cherry ? undefined : { label: '전체 결제자', values: buckets.map(b => b.payers) },
            note: cherry ? '실결제일 기준 · 결제 후 환불 포함 · 무료 이용권 제외 · 기간 내 중복 제거'
                : '실결제일 기준 · 결제 후 환불·취소 포함 · 전체 결제자는 일·주 안에서 중복 제거',
        },
        preflight: {
            ...chartLabels,
            title: '사전 분석 요청 건수',
            total: preflightTotal === null ? '미상' : `${formatCount(preflightTotal)}건`,
            totalNote: `${span} 합계`,
            series: [{ name: '사전 분석 요청', color: '#7c4dcc', fill: 'rgba(124,77,204,0.2)', values: preflightRequests }],
            format: value => `${formatCount(value)}건`,
            note: preflightTotal === null ? '사전 분석 요청 건수를 불러오지 못했습니다.' : '사전 분석 기록이 확인되는 대상 입력 · 입력일 기준',
        },
        revenue: {
            ...chartLabels,
            title: '매출',
            total: formatKrw(overview?.revenue?.totalKrw),
            totalNote: overview?.revenue ? `${kstDayLabel(overview.revenue.since)}부터 누적` : '누적 매출',
            series: [{ name: '매출', color: '#087c8c', fill: 'rgba(8,124,140,0.22)', values: buckets.map(bucket => bucket.revenueKrw) }],
            format: formatKrw,
            note: !overview?.revenue ? '매출 데이터를 불러오지 못했습니다.'
                : cherry ? '결제일 기준 순매출 · 환불액 차감 (전액 환불·0원 처리한 테스트 결제는 0원)'
                    : '결제일 기준 · 환불·취소 및 환불 예정 제외 · 부분 환불액 차감',
        },
        cost: {
            ...chartLabels,
            title: '지출된 원가',
            actions: hasApifyCosts && <Segmented label="원가 범위" value={costView} onChange={setCostView} options={[
                { value: 'all', label: '전체' }, { value: 'apify', label: 'Apify' },
            ]} />,
            total: formatUsd(sum(knownCosts)),
            totalNote: `${span} 합계 · ${cherry ? '사용량 기준 추정' : '확정'}`,
            series: [
                { name: cherry ? '사용량 기준 추정 원가' : '확정 원가', color: '#c47a06', fill: 'rgba(217,139,11,0.24)', values: knownCosts },
                { name: '미확정 추정분', color: '#edbe6e', fill: 'rgba(237,190,110,0.24)', values: estimatedCosts },
            ],
            format: formatUsd,
            note: cherry ? '체리 Apify 수집량과 AI 토큰 기준 · 사용량 미확인 호출은 예약액으로 표시 · 알림 발송비와 인프라 제외'
                : apifyOnly ? '사전 분석·본 분석의 Apify 호출 · 예약 상한은 추정분에 포함'
                    : '결제하지 않은 preflight를 포함한 모든 Apify·AI 호출 · 인프라 비용 제외',
        },
    };
    return <Card
        title="추이"
        className={cherry ? undefined : 'ac-overview-trends'}
        description={`${span} · ${period === 'daily' ? '일간' : '주간 (월요일 시작)'} · KST · 마지막 지점은 진행 중인 기간`}
        actions={<Segmented label="차트 기간 단위" value={period} onChange={setPeriod} options={[{ value: 'daily', label: '일간' }, { value: 'weekly', label: '주간' }]} />}
    >
        {overview ? <OverviewChartGrid key={cherry ? 'cherry' : 'analyzer'} charts={charts} cherry={cherry} />
            : <Loading label={overviewError ? '추이를 불러오지 못했습니다.' : '추이를 불러오는 중…'} />}
    </Card>;
}
