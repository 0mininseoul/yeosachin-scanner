'use client';

import { useEffect, useState } from 'react';
import {
    COMMON_GENDERS, commonUserStatsSchema, type CommonAgeGender, type CommonGender, type CommonUserScope,
    type CommonUserService, type CommonUserStats,
} from '@/lib/contracts/admin-common-users';
import { CHERRY_AGE_GROUPS } from '@/lib/services/cherry/member-demographics';
import { errorMessage, requestJson } from './console-data';
import { Card, ErrorNotice, Loading, Segmented } from './console-ui';
import { SCOPE_OPTIONS, SERVICE_LABEL, count, pct, won } from './common-users-data';
import { TrendChart } from './trend-chart';

type Basis = 'signups' | 'payers';
type TrendKind = 'signups' | 'payers' | 'revenue';

const SCOPE_COLOR: Record<CommonUserScope, { color: string; fill: string }> = {
    all: { color: '#2e9e5b', fill: 'rgba(46,158,91,0.2)' },
    yeosachin: { color: '#e4132a', fill: 'rgba(228,19,42,0.14)' },
    cherry: { color: '#e8743b', fill: 'rgba(232,116,59,0.18)' },
};
const GENDER_STYLE: Record<CommonGender, { label: string; color: string }> = {
    female: { label: '여성', color: '#e0567a' },
    male: { label: '남성', color: '#2f5bea' },
    unknown: { label: '미상', color: '#9aa4b2' },
};
const BASIS_OPTIONS = [{ value: 'signups', label: '가입' }, { value: 'payers', label: '결제' }] as const;
const AGE_ROWS = [...CHERRY_AGE_GROUPS.map(({ key, label, range }) => ({ key, label, range })), { key: 'unknown', label: '미상', range: '출생연도 없음' }] as const;

const TREND_COPY: Record<TrendKind, { title: string; unit: string; note: Record<CommonUserScope, string> }> = {
    signups: {
        title: '전체 가입 추이', unit: '가입',
        note: {
            all: '처음 가입한 날 기준 · 두 서비스에 모두 가입한 사람은 먼저 가입한 날 1번만 셈',
            yeosachin: '판독기 회원이 된 날 기준',
            cherry: '체리에 처음 로그인한 날 기준',
        },
    },
    payers: {
        title: '전체 결제 추이', unit: '신규 결제 유저',
        note: {
            all: '처음 결제한 날 1번만 셈 · 두 서비스 모두 결제했으면 먼저 결제한 날 · 나중에 환불한 사람 포함 · 0원·테스트·무료 이용권 제외',
            yeosachin: '판독기에서 처음 결제한 날 · 나중에 환불한 사람 포함 · 0원·테스트 결제 제외',
            cherry: '체리 구독을 처음 결제한 날 · 정기 결제는 세지 않음 · 나중에 환불한 사람 포함 · 무료 이용권 제외',
        },
    },
    revenue: {
        title: '전체 매출 추이', unit: '매출',
        note: {
            all: '그날 결제된 금액 − 그중 환불된 금액 · 체리 정기 결제 포함 · 결제한 날 기준(나중에 환불되면 그날 값이 줄어듦)',
            yeosachin: '그날 결제된 분석 금액 − 그중 환불된 금액 · 결제한 날 기준',
            cherry: '그날 결제된 구독 금액(첫 결제·정기 결제) − 그중 환불된 금액 · 결제한 날 기준',
        },
    },
};

function seriesOf(stats: CommonUserStats, kind: TrendKind, scope: CommonUserScope): number[] {
    return stats.daily.map(day => kind === 'revenue'
        ? scope === 'all' ? day.revenue.yeosachin + day.revenue.cherry : day.revenue[scope]
        : day[kind][scope]);
}

function ScopeSelect({ label, value, onChange }: { label: string; value: CommonUserScope; onChange: (value: CommonUserScope) => void }) {
    return <label className="ac-field ac-field--inline ac-cu-scope">
        <span className="ac-sr">{label}</span>
        <select value={value} onChange={event => onChange(event.target.value as CommonUserScope)}>
            {SCOPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
    </label>;
}

function Trend({ stats, kind }: { stats: CommonUserStats; kind: TrendKind }) {
    const [scope, setScope] = useState<CommonUserScope>('all');
    const values = seriesOf(stats, kind, scope);
    const days = stats.daily.map(day => { const [, month, date] = day.day.split('-'); return `${Number(month)}/${Number(date)}`; });
    const last = days.length - 1;
    const scopeName = SCOPE_OPTIONS.find(option => option.value === scope)!.label;
    const copy = TREND_COPY[kind];
    const format = kind === 'revenue' ? won : (value: number) => `${count(value)}명`;
    return <TrendChart
        title={copy.title}
        total={format(values.reduce((sum, value) => sum + value, 0))}
        totalNote={`최근 ${days.length}일 · ${scopeName}`}
        labels={days.map((day, index) => (index === last ? '오늘' : index % 7 === 0 && index < last - 2 ? day : ''))}
        tooltipLabels={days.map((day, index) => (index === last ? `${day} · 오늘` : day))}
        series={[{ name: `${scopeName} ${copy.unit}`, ...SCOPE_COLOR[scope], values }]}
        format={format}
        note={copy.note[scope]}
        actions={<ScopeSelect label={`${copy.title} 범위`} value={scope} onChange={setScope} />}
    />;
}

function GenderCard({ data }: { data: Record<Basis, CommonAgeGender> }) {
    const [basis, setBasis] = useState<Basis>('signups');
    const totals = COMMON_GENDERS.map(gender => ({
        gender, ...GENDER_STYLE[gender],
        value: Object.values(data[basis]).reduce((sum, row) => sum + row[gender], 0),
    }));
    const sum = totals.reduce((total, row) => total + row.value, 0);
    const max = Math.max(1, ...totals.map(row => row.value));
    return <Card title="성별" description={`카카오 동의항목 기준 · ${basis === 'signups' ? '가입 유저' : '결제 유저'} ${count(sum)}명`}
        actions={<Segmented label="성별 차트 기준" value={basis} options={BASIS_OPTIONS} onChange={setBasis} />}>
        <ul className="ac-hbars">
            {totals.map(row => <li key={row.gender}>
                <span className="ac-hbar-label">{row.label}</span>
                <span className="ac-hbar-track"><span style={{ width: `${(row.value / max) * 100}%`, background: row.color }} /></span>
                <span className="ac-hbar-value">{pct(row.value, sum)}<small>{count(row.value)}명</small></span>
            </li>)}
        </ul>
    </Card>;
}

function AgeCard({ data, year }: { data: Record<Basis, CommonAgeGender>; year: number }) {
    const [basis, setBasis] = useState<Basis>('signups');
    const rows = AGE_ROWS.map(group => {
        const cell = data[basis][group.key];
        return { ...group, cell, total: COMMON_GENDERS.reduce((sum, gender) => sum + cell[gender], 0) };
    });
    const sum = rows.reduce((total, row) => total + row.total, 0);
    const max = Math.max(1, ...rows.map(row => row.total));
    return <Card title="연령" description={`체리 콘솔 연령대 · ${year}년 − 출생연도 · ${basis === 'signups' ? '가입 유저' : '결제 유저'} ${count(sum)}명`}
        actions={<Segmented label="연령 차트 기준" value={basis} options={BASIS_OPTIONS} onChange={setBasis} />}>
        <div className="ac-legend ac-pad">{COMMON_GENDERS.map(gender => <span key={gender}><i style={{ background: GENDER_STYLE[gender].color }} />{GENDER_STYLE[gender].label}</span>)}</div>
        <ul className="ac-hbars ac-cu-age">
            {rows.map(row => <li key={row.key} className={row.key === 'unknown' ? 'is-unknown' : undefined}>
                <span className="ac-hbar-label" title={row.range}>{row.label}<small>{row.range}</small></span>
                <span className="ac-hbar-track" role="img" aria-label={`${row.label} ${COMMON_GENDERS.map(gender => `${GENDER_STYLE[gender].label} ${row.cell[gender]}명`).join(', ')}`}>
                    {COMMON_GENDERS.map(gender => row.cell[gender] > 0
                        ? <span key={gender} title={`${GENDER_STYLE[gender].label} ${row.cell[gender]}명`}
                            style={{ width: `${(row.cell[gender] / max) * 100}%`, background: GENDER_STYLE[gender].color }} />
                        : null)}
                </span>
                <span className="ac-hbar-value">{pct(row.total, sum)}<small>{count(row.total)}명</small></span>
            </li>)}
        </ul>
    </Card>;
}

function ServiceStats({ stats, service }: { stats: CommonUserStats; service: CommonUserService }) {
    const totals = stats.totals;
    const own = totals[service];
    const recent = stats.daily.reduce((sum, day) => sum + day.signups[service], 0);
    return <section className="ac-cu-service" aria-label={`${SERVICE_LABEL[service]} 지표`}>
        <h2 className={`ac-cu-service-h is-${service}`}><i aria-hidden="true" />{SERVICE_LABEL[service]}</h2>
        <div className="ac-kpis ac-cu-kpis-2">
            <Card className="ac-kpi">
                <div className="ac-kpi-l">가입 유저</div>
                <div className="ac-kpi-v">{count(own.signups)}<small>명</small></div>
                <div className="ac-meta">최근 {stats.daily.length}일 +{count(recent)}명</div>
                <div className="ac-meta">{service === 'yeosachin' ? '체리에도' : '판독기에도'} 가입 {count(totals.overlap.signups)}명</div>
            </Card>
            <Card className="ac-kpi">
                <div className="ac-kpi-l">결제 유저</div>
                <div className="ac-kpi-v">{count(own.payers)}<small>명</small></div>
                <div className="ac-meta">가입 대비 {pct(own.payers, own.signups)}</div>
                <div className="ac-meta">{service === 'yeosachin'
                    ? `환불·취소 ${count(totals.yeosachin.reversedPayers)}명 포함 · 0원·테스트 제외`
                    : `이용 중 ${count(totals.cherry.activePayers)} · 해지 예정 ${count(totals.cherry.cancelScheduledPayers)} · 환불 ${count(totals.cherry.refundedPayers)}명 · 무료 이용권 제외`}</div>
            </Card>
        </div>
        <GenderCard data={stats.services[service]} />
        <AgeCard data={stats.services[service]} year={stats.year} />
    </section>;
}

export function CommonUsersStats({ refreshVersion }: { refreshVersion: number }) {
    const [state, setState] = useState<{ version: number; stats: CommonUserStats | null; error: string | null } | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        const version = refreshVersion * 1000 + attempt;
        void requestJson('/api/admin/common-users/stats', commonUserStatsSchema, { signal: controller.signal })
            .then(stats => { if (!controller.signal.aborted) setState({ version, stats, error: null }); })
            .catch(caught => {
                if (!controller.signal.aborted) setState(previous => ({ version, stats: previous?.stats ?? null, error: errorMessage(caught, '유저 통계를 불러오지 못했습니다.') }));
            });
        return () => controller.abort();
    }, [attempt, refreshVersion]);

    const stats = state?.stats;
    if (!state) return <Loading label="유저 통계를 불러오는 중…" />;
    if (!stats) return <ErrorNotice message={state.error} onRetry={() => setAttempt(value => value + 1)} />;
    const totals = stats.totals;
    return <div className="ac-stack">
        <ErrorNotice message={state.error} onRetry={() => setAttempt(value => value + 1)} />
        <div className="ac-kpis ac-kpis--main">
            <Card className="ac-kpi ac-kpi--main">
                <div className="ac-kpi-l">전체 가입 유저<span className="ac-kpi-tag">중복 제거</span></div>
                <div className="ac-kpi-v">{count(totals.all.signups)}<small>명</small></div>
                <div className="ac-meta">판독기 {count(totals.yeosachin.signups)} + 체리 {count(totals.cherry.signups)} − 둘 다 {count(totals.overlap.signups)}명</div>
            </Card>
            <Card className="ac-kpi ac-kpi--main">
                <div className="ac-kpi-l">전체 결제 유저<span className="ac-kpi-tag">중복 제거</span></div>
                <div className="ac-kpi-v">{count(totals.all.payers)}<small>명</small></div>
                <div className="ac-meta">판독기 {count(totals.yeosachin.payers)} + 체리 {count(totals.cherry.payers)} − 둘 다 {count(totals.overlap.payers)}명 · 가입 대비 {pct(totals.all.payers, totals.all.signups)}</div>
            </Card>
        </div>
        <Card title="가입 · 결제 · 매출 추이" description={`최근 ${stats.daily.length}일 · KST · 마지막 지점은 오늘 · 차트마다 범위를 바꿀 수 있습니다`}>
            <div className="ac-charts ac-cu-charts-3">
                <Trend stats={stats} kind="signups" />
                <Trend stats={stats} kind="payers" />
                <Trend stats={stats} kind="revenue" />
            </div>
        </Card>
        <div className="ac-cu-services">
            <ServiceStats stats={stats} service="yeosachin" />
            <ServiceStats stats={stats} service="cherry" />
        </div>
    </div>;
}
