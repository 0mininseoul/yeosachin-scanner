'use client';

import { useEffect, useId, useState } from 'react';
import { z } from 'zod';
import { CHERRY_AGE_GROUPS } from '@/lib/services/cherry/member-demographics';
import { errorMessage, requestJson } from './console-data';
import { ErrorNotice } from './console-ui';

const count = z.number().int().nonnegative();
const statsSchema = z.object({
    total: count,
    year: z.number().int(),
    averageAge: z.number().nonnegative().nullable(),
    gender: z.object({ female: count, male: count, unknown: count }),
    age: z.object(Object.fromEntries([...CHERRY_AGE_GROUPS.map(group => group.key), 'unknown'].map(key => [key, count]))),
});
type Stats = z.infer<typeof statsSchema>;

const COUNT = new Intl.NumberFormat('ko-KR');
const PERCENT = new Intl.NumberFormat('ko-KR', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });
const AGE = new Intl.NumberFormat('ko-KR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

type Share = { key: string; label: string; range?: string; count: number; unknown?: boolean };

function share(part: number, total: number): string {
    return PERCENT.format(total > 0 ? part / total : 0);
}

function Distribution({ title, shares, total }: { title: string; shares: readonly Share[]; total: number }) {
    // Bars run against the largest group so small groups stay readable; the percentage is of everyone.
    const largest = Math.max(1, ...shares.map(item => item.count));
    return <div className="ac-member-dist" role="group" aria-label={`${title} 분포`}>
        <b className="ac-member-dist-t">{title}</b>
        <dl>
            {shares.map(item => <div key={item.key} className={item.unknown ? 'is-unknown' : undefined}>
                <dt>{item.label}{item.range ? <small>{item.range}</small> : null}</dt>
                <dd>
                    <span className="ac-member-dist-bar" aria-hidden="true">
                        {item.count > 0 ? <span style={{ width: `${(item.count / largest) * 100}%` }} /> : null}
                    </span>
                    <b className="ac-tabular">{share(item.count, total)}</b>
                    <span className="ac-tabular">{COUNT.format(item.count)}명</span>
                </dd>
            </div>)}
        </dl>
    </div>;
}

export function genderShares(stats: Stats): Share[] {
    return [
        { key: 'female', label: '여성', count: stats.gender.female },
        { key: 'male', label: '남성', count: stats.gender.male },
        { key: 'unknown', label: '미상', range: '성별 정보 없음', count: stats.gender.unknown, unknown: true },
    ];
}

export function ageShares(stats: Stats): Share[] {
    return [
        ...CHERRY_AGE_GROUPS.map(group => ({ key: group.key, label: group.label, range: group.range, count: stats.age[group.key] ?? 0 })),
        { key: 'unknown', label: '미상', range: '출생연도 없음', count: stats.age.unknown ?? 0, unknown: true },
    ];
}

/** The line shown while the charts are folded: the gender split, the largest age group and the mean age. */
function Highlights({ stats }: { stats: Stats }) {
    // Ties go to the younger group, the order the chart lists them in.
    const top = ageShares(stats).reduce<Share | null>((best, item) => !item.unknown && item.count > (best?.count ?? 0) ? item : best, null);
    return <ul className="ac-pdist-list ac-member-sum" aria-label="핵심 지표">
        <li><span className="ac-muted">여성</span><b className="ac-pdist-share ac-tabular">{share(stats.gender.female, stats.total)}</b></li>
        <li><span className="ac-muted">남성</span><b className="ac-pdist-share ac-tabular">{share(stats.gender.male, stats.total)}</b></li>
        {stats.gender.unknown > 0 ? <li className="ac-muted"><span>성별 미상</span><span className="ac-tabular">{share(stats.gender.unknown, stats.total)}</span></li> : null}
        {top ? <li>
            <span className="ac-muted">최다 연령</span><b className="ac-pdist-share">{top.label}</b>
            <span className="ac-muted ac-tabular">{share(top.count, stats.total)}</span>
        </li> : null}
        {stats.averageAge !== null ? <li>
            <span className="ac-muted">평균 나이</span><b className="ac-pdist-share ac-tabular">{AGE.format(stats.averageAge)}세</b>
        </li> : null}
    </ul>;
}

/**
 * Gender and age of everyone in the 유저 list, from the Kakao profile they agreed to share. Folded to one line of key
 * figures by default; the charts open on demand.
 */
export function CherryMemberStats() {
    const titleId = useId();
    const detailId = useId();
    const [open, setOpen] = useState(false);
    const [stats, setStats] = useState<Stats | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        void requestJson('/api/admin/cherry?view=member-stats', statsSchema, { signal: controller.signal })
            .then(data => { if (!controller.signal.aborted) { setStats(data); setError(null); } })
            .catch(caught => { if (!controller.signal.aborted) setError(errorMessage(caught, '성별·연령 분포를 불러오지 못했습니다.')); });
        return () => controller.abort();
    }, [refresh]);
    const ready = stats !== null && stats.total > 0;
    return <section className="ac-card ac-pdist" aria-labelledby={titleId}>
        <div className="ac-pdist-row">
            <h2 id={titleId} className="ac-pdist-title">성별·연령 분포</h2>
            {!stats && !error ? <span className="ac-meta" role="status">분포를 불러오는 중…</span> : null}
            {stats?.total === 0 ? <span className="ac-meta">아직 체리 유저가 없습니다.</span> : null}
            {ready ? <>
                <span className="ac-pdist-total ac-tabular">유저 <b>{COUNT.format(stats.total)}</b>명</span>
                <Highlights stats={stats} />
                <button
                    type="button"
                    className="ac-link ac-pdist-toggle"
                    aria-expanded={open}
                    aria-controls={detailId}
                    onClick={() => setOpen(value => !value)}
                >{open ? '차트 접기' : '차트 보기'}</button>
            </> : null}
        </div>
        <ErrorNotice message={error} onRetry={() => setRefresh(value => value + 1)} />
        {ready ? <div id={detailId} className="ac-pdist-body" hidden={!open}>
            <div className="ac-member-dists">
                <Distribution title="성별" shares={genderShares(stats)} total={stats.total} />
                <Distribution title="연령" shares={ageShares(stats)} total={stats.total} />
            </div>
            <p className="ac-meta ac-tabular">
                체리 유저 {COUNT.format(stats.total)}명 기준 · 카카오 로그인 때 받은 성별·출생연도 · 나이는 {stats.year} − 출생연도
            </p>
        </div> : null}
    </section>;
}
