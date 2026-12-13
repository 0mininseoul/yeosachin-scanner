'use client';

import { useEffect, useId, useState } from 'react';
import {
    adminPreflightDistributionSchema,
    type AdminPreflightDistribution,
} from '@/lib/contracts/admin-preflight-distribution';
import {
    MAPPING_LABEL,
    PREFLIGHT_FAILURE_LABEL,
    errorMessage,
    formatCount,
    requestJson,
    type LeadInputRow,
} from './console-data';
import { ErrorNotice, Loading } from './console-ui';
import { dateRangeLabel, setKstDateRange } from './table-date-range';

type SegmentKey = 'completed' | 'private' | 'notFound' | 'capacity' | 'other';
type ExcludedReason = AdminPreflightDistribution['excluded'][number]['reason'];

// Categorical slots 1-5 in fixed order, validated together (dataviz validator, light surface).
// A color follows its outcome, so filtering never repaints the remaining segments.
const SEGMENTS: readonly { key: SegmentKey; label: string; color: string }[] = [
    { key: 'completed', label: '완료', color: '#257de0' },
    { key: 'private', label: '비공개 계정', color: '#f47230' },
    { key: 'notFound', label: '존재하지 않는 계정', color: '#00b894' },
    { key: 'capacity', label: '수용 한도 초과', color: '#f2a600' },
    { key: 'other', label: '그 외 실패', color: '#ee7fac' },
];

const SEGMENT_BY_CODE: Readonly<Record<string, SegmentKey>> = {
    TARGET_PRIVATE: 'private',
    TARGET_NOT_FOUND: 'notFound',
    PLAN_CAPACITY_EXCEEDED: 'capacity',
    OVER_PLUS_CAPACITY: 'capacity',
};

const EXCLUDED: readonly { reason: ExcludedReason; label: string }[] = [
    { reason: 'notRequested', label: '연결 기록 없음' },
    { reason: 'requestRejected', label: '요청 단계 차단' },
    { reason: 'notStarted', label: '점검 미시작(장애)' },
    { reason: 'noResult', label: '결과 기록 없음' },
    { reason: 'processing', label: '진행 중' },
];

type Count = { label: string; count: number };

export type PreflightDistributionSummary = {
    total: number;
    inputs: number;
    segments: { key: SegmentKey; label: string; count: number; detail: Count[] }[];
    excluded: Count[];
    excludedTotal: number;
};

/** Folds the RPC rows into the chart's fixed segments; empty segments and reasons are dropped. */
export function summarizePreflightDistribution(data: AdminPreflightDistribution): PreflightDistributionSummary {
    const counts = new Map<SegmentKey, number>();
    const other: Count[] = [];
    let total = 0;
    let inputs = 0;
    for (const row of data.checked) {
        total += row.count;
        inputs += row.inputs;
        const code = row.code ?? 'ANALYSIS_FAILED';
        const key = row.status === 'completed' ? 'completed' : SEGMENT_BY_CODE[code] ?? 'other';
        counts.set(key, (counts.get(key) ?? 0) + row.count);
        if (key === 'other' && row.count > 0) other.push({ label: PREFLIGHT_FAILURE_LABEL[code] ?? code, count: row.count });
    }
    other.sort((a, b) => b.count - a.count);
    const excludedCounts = new Map(data.excluded.map(row => [row.reason, row.count]));
    const excluded = EXCLUDED.flatMap(({ reason, label }) => {
        const count = excludedCounts.get(reason) ?? 0;
        return count > 0 ? [{ label, count }] : [];
    });
    return {
        total,
        inputs,
        segments: SEGMENTS.flatMap(({ key, label }) => {
            const count = counts.get(key) ?? 0;
            return count > 0 ? [{ key, label, count, detail: key === 'other' ? other : [] }] : [];
        }),
        excluded,
        excludedTotal: excluded.reduce((sum, row) => sum + row.count, 0),
    };
}

function share(count: number, total: number): string {
    const percent = (count / total) * 100;
    return percent > 0 && percent < 0.05 ? '<0.1%' : `${percent.toFixed(1)}%`;
}

const COLOR = Object.fromEntries(SEGMENTS.map(segment => [segment.key, segment.color])) as Record<SegmentKey, string>;

type Loaded = { key: string; summary: PreflightDistributionSummary | null; error: string | null };

/** Outcome split of preflights that actually ran, for the Preflight view's period and user filter. */
export function PreflightDistributionCard({ mappingStatus, from, to, refreshVersion }: {
    mappingStatus: '' | LeadInputRow['mappingStatus'];
    from: string;
    to: string;
    refreshVersion: number;
}) {
    const titleId = useId();
    const [retry, setRetry] = useState(0);
    const [loaded, setLoaded] = useState<Loaded | null>(null);
    const invalidRange = Boolean(from && to && from > to);
    const params = new URLSearchParams();
    if (mappingStatus) params.set('mappingStatus', mappingStatus);
    setKstDateRange(params, from, to);
    const query = params.toString();
    const requestKey = `${query}#${refreshVersion}#${retry}`;

    useEffect(() => {
        if (invalidRange) return;
        const controller = new AbortController();
        const url = `/api/admin/lead-inputs/summary${query ? `?${query}` : ''}`;
        requestJson(url, adminPreflightDistributionSchema, { signal: controller.signal })
            .then(body => {
                if (!controller.signal.aborted) setLoaded({ key: requestKey, summary: summarizePreflightDistribution(body), error: null });
            })
            .catch(caught => {
                if (controller.signal.aborted) return;
                // Never keep an older split under the new filter's label.
                setLoaded({ key: requestKey, summary: null, error: errorMessage(caught, '사전 점검 결과 분포를 불러오지 못했습니다.') });
            });
        return () => controller.abort();
    }, [invalidRange, query, requestKey]);

    const loading = !invalidRange && loaded?.key !== requestKey;
    const summary = loaded?.summary ?? null;
    const scope = [
        from || to ? dateRangeLabel(from, to) : '전체 기간',
        mappingStatus ? MAPPING_LABEL[mappingStatus] : '전체 유저',
    ].join(' · ');

    return <section className="ac-card ac-pdist" aria-labelledby={titleId} aria-busy={loading}>
        <header className="ac-pdist-h">
            <h2 id={titleId}>사전 점검 결과 분포</h2>
            {!invalidRange && !loading && summary && summary.total > 0 ? <span className="ac-tabular">
                점검 <b>{formatCount(summary.total)}</b>건
                <span className="ac-muted"> · 중복 제외 전 입력 {formatCount(summary.inputs)}건</span>
            </span> : null}
            <span className="ac-meta">{scope} · 같은 아이디·같은 결과는 1건</span>
        </header>
        {invalidRange ? <p className="ac-meta">기간을 확인하면 분포를 다시 계산합니다.</p> : null}
        {!invalidRange && loaded?.error && !loading
            ? <ErrorNotice message={loaded.error} onRetry={() => setRetry(value => value + 1)} /> : null}
        {!invalidRange && !summary && loading ? <Loading label="분포를 불러오는 중…" /> : null}
        {!invalidRange && summary ? <div className="ac-pdist-body">
            {summary.total === 0 ? <p className="ac-meta">이 조건에 해당하는 사전 점검 기록이 없습니다.</p> : <>
                <div className="ac-pdist-bar" aria-hidden="true">
                    {summary.segments.map(segment => <span
                        key={segment.key}
                        style={{ flexGrow: segment.count, background: COLOR[segment.key] }}
                        title={`${segment.label} ${formatCount(segment.count)}건 (${share(segment.count, summary.total)})`}
                    />)}
                </div>
                <ul className="ac-pdist-list">
                    {summary.segments.map(segment => <li key={segment.key}>
                        <i style={{ background: COLOR[segment.key] }} aria-hidden="true" />
                        <span>{segment.label}</span>
                        <b className="ac-pdist-share ac-tabular">{share(segment.count, summary.total)}</b>
                        <span className="ac-muted ac-tabular">{formatCount(segment.count)}건</span>
                        {segment.detail.length > 0 ? <span className="ac-sub">
                            {segment.detail.map(item => `${item.label} ${formatCount(item.count)}`).join(' · ')}
                        </span> : null}
                    </li>)}
                </ul>
            </>}
            {summary.excludedTotal > 0 ? <p className="ac-meta ac-tabular">
                제외 {formatCount(summary.excludedTotal)}건 · {summary.excluded.map(item => `${item.label} ${formatCount(item.count)}`).join(' · ')}
            </p> : null}
        </div> : null}
    </section>;
}
