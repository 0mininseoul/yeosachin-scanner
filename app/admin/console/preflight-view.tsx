'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
    MAPPING_LABEL,
    PAGE_SIZE,
    PREFLIGHT_FAILURE_LABEL,
    errorMessage,
    formatCount,
    formatDateTime,
    leadInputsSchema,
    requestJson,
    type LeadInputRow,
    type Tone,
} from './console-data';
import { Chip, EmptyRow } from './console-ui';
import { TablePanel, TableTools, type ActiveFilter } from './table-panel';
import { dateRangeLabel, setKstDateRange, TableDateRange } from './table-date-range';
import { PreflightDistributionCard } from './preflight-distribution';
import { UNRESOLVED_REFERRER_LABEL } from '@/lib/services/identity/kakao-signup-attribution';
import { PREFLIGHT_BROWSER_KEY_DAYS, isPreflightBrowserKeyVisible } from '@/lib/contracts/admin-preflight-browser-key';

type MappingFilter = '' | LeadInputRow['mappingStatus'];
type StatusFilter = '' | 'completed' | 'failed' | 'restricted' | 'processing' | 'not_requested' | 'unknown';

const STATUS_FILTER_LABEL: Record<Exclude<StatusFilter, ''>, string> = {
    completed: '완료',
    failed: '실패',
    restricted: '제한',
    processing: '진행 중',
    not_requested: '연결 기록 없음',
    unknown: '결과 기록 없음',
};

const STAGE_LABEL: Record<string, string> = {
    request: '요청 단계',
    profile: '프로필 조회',
    exclusion: '제외 계정 확인',
    preflight: '사전 점검',
};

export function preflightStatusOf(row: LeadInputRow): { tone: Tone | 'restricted'; label: string } {
    if (row.preflightStatus === 'completed') return { tone: 'ok', label: '완료' };
    if (row.preflightStatus === 'failed' && row.preflightRestricted) return { tone: 'restricted', label: '제한' };
    if (row.preflightStatus === 'failed') return { tone: 'block', label: '실패' };
    if (row.preflightStatus === 'processing') return { tone: 'warn', label: '진행 중' };
    return { tone: 'none', label: '기록 없음' };
}

function ResultCell({ row }: { row: LeadInputRow }) {
    const screenLink = row.preflightScreenAvailable && row.preflightId
        ? <a className="ac-btn ac-btn--sm" href={`/admin0min/preflight/${row.preflightId}`} target="_blank" rel="noreferrer">유저가 본 화면 열기 ↗</a>
        : row.preflightScreenAvailable === null ? <span className="ac-muted">유저 화면 조회 실패</span> : null;
    if (row.preflightStatus === 'failed') {
        const code = row.preflightErrorCode ?? 'ANALYSIS_FAILED';
        return <>
            <b className="ac-strong">{PREFLIGHT_FAILURE_LABEL[code] ?? code}</b>
            <span className="ac-sub">{[row.preflightStage ? STAGE_LABEL[row.preflightStage] ?? row.preflightStage : null, code].filter(Boolean).join(' · ')}</span>
            {screenLink}
        </>;
    }
    if (row.preflightStatus === 'completed') {
        const facts = [
            row.preflightFollowersCount !== null ? `팔로워 ${formatCount(row.preflightFollowersCount)}` : null,
            row.preflightFollowingCount !== null ? `팔로잉 ${formatCount(row.preflightFollowingCount)}` : null,
            row.preflightRequiredPlanId ? `필요 요금제 ${row.preflightRequiredPlanId}` : null,
        ].filter(Boolean).join(' · ');
        return <>
            {screenLink ?? <span className="ac-muted">사전 점검 화면 기록 없음</span>}
            <span className="ac-sub">{facts || '수치 기록 없음'}</span>
        </>;
    }
    if (screenLink) return screenLink;
    if (row.preflightStatus === 'processing') return <span className="ac-muted">사전 점검 진행 중</span>;
    if (row.preflightId) return <span className="ac-muted">사전 점검 결과 기록 없음</span>;
    return <span className="ac-muted">사전 점검 연결 기록 없음</span>;
}


/** A recent signed-out row shows a short code for its browser, so inputs from one browser read alike. */
function UserCell({ row }: { row: LeadInputRow }) {
    const name = row.userName ?? (row.mappingStatus === 'authenticated_user' ? '이름 미상'
        : row.mappingStatus === 'anonymous_device' ? '비로그인'
        : row.mappingStatus === 'unlinked_after_deletion' ? '탈퇴한 사용자' : '미연결');
    if (row.mappingStatus !== 'anonymous_device') {
        return <><b className="ac-strong">{name}</b><span className="ac-sub">{MAPPING_LABEL[row.mappingStatus]}</span></>;
    }
    const hidden = !row.visitorKey && !isPreflightBrowserKeyVisible(row.inputAt);
    return <><b className="ac-strong">{name}</b><span className="ac-sub ac-tabular" title={`같은 브라우저에서 입력한 행은 같은 코드입니다. 기기 ID의 해시 앞 8자리이며 IP는 쓰지 않습니다. 입력 후 ${PREFLIGHT_BROWSER_KEY_DAYS}일이 지나면 코드를 보여 주지 않습니다.`}>
        {row.visitorKey ? `브라우저 ${row.visitorKey}` : hidden ? `브라우저 코드 숨김 (${PREFLIGHT_BROWSER_KEY_DAYS}일 지남)` : '브라우저 미상'}
    </span></>;
}

/** The one referrer label the proxy cannot name opens its stored origin in a popup. */
function originHost(origin: string): string {
    try { return new URL(origin).hostname; } catch { return origin; }
}

function AttributionCell({ row, onOpenOrigin }: { row: LeadInputRow; onOpenOrigin: (row: LeadInputRow) => void }) {
    if (!row.attributionLabel) return <span className="ac-muted">미상</span>;
    if (row.attributionLabel !== UNRESOLVED_REFERRER_LABEL) return <>{row.attributionLabel}</>;
    return <button type="button" className="ac-link" aria-haspopup="dialog" onClick={() => onOpenOrigin(row)}>
        {row.attributionLabel}
    </button>;
}

function ReferrerOriginDialog({ row, onClose }: { row: LeadInputRow; onClose: () => void }) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const pressedBackdrop = useRef(false);

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const opener = document.activeElement;
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
        return () => {
            if (typeof dialog.close === 'function') dialog.close();
            else dialog.removeAttribute('open');
            if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
        };
    }, []);

    const origin = row.attributionOrigin ?? null;
    return <dialog
        ref={dialogRef}
        className="ac-origin-dialog"
        aria-modal="true"
        aria-labelledby="preflight-origin-title"
        onCancel={event => { event.preventDefault(); onClose(); }}
        onPointerDown={event => { pressedBackdrop.current = event.button === 0 && event.target === event.currentTarget; }}
        onPointerCancel={() => { pressedBackdrop.current = false; }}
        onPointerUp={event => {
            if (pressedBackdrop.current && event.target === event.currentTarget) onClose();
            pressedBackdrop.current = false;
        }}
    >
        <header>
            <h2 id="preflight-origin-title">외부 참조: 기타 · 원본 경로</h2>
            <button type="button" className="ac-btn ac-btn--sm" onClick={onClose} aria-label="원본 경로 닫기">닫기</button>
        </header>
        <div className="ac-origin-dialog-body">
            {origin ? <>
                <p className="ac-origin-host">{originHost(origin)}</p>
                <p className="ac-muted">{origin}</p>
                <p className="ac-sub">방문 직전 페이지의 도메인입니다. 경로와 검색어는 저장하지 않습니다.</p>
            </> : <>
                <p>이 입력에는 원본 경로가 저장되어 있지 않습니다.</p>
                <p className="ac-sub">원본 도메인은 2026년 12월 14일부터 웹 주소(http·https)로 들어온 방문에만 남습니다. 그 이전 방문, 앱에서 연 링크처럼 웹 주소가 아닌 참조, 가입 기록의 유입 경로가 다른 경우에는 비어 있습니다.</p>
            </>}
            <p className="ac-sub">@{row.targetInstagramId} · {formatDateTime(row.inputAt)} 입력</p>
        </div>
    </dialog>;
}

export function PreflightView({ refreshVersion }: { refreshVersion: number }) {
    const [originRow, setOriginRow] = useState<LeadInputRow | null>(null);
    const [mapping, setMapping] = useState<MappingFilter>('');
    const [status, setStatus] = useState<StatusFilter>('');
    const [instagramId, setInstagramId] = useState('');
    const [debouncedId, setDebouncedId] = useState('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    const [rows, setRows] = useState<LeadInputRow[]>([]);
    const [nextCursor, setNextCursor] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const sequence = useRef(0);

    useEffect(() => {
        const timer = window.setTimeout(() => setDebouncedId(instagramId.trim().replace(/^@+/, '').toLowerCase()), 300);
        return () => window.clearTimeout(timer);
    }, [instagramId]);

    const invalidRange = Boolean(from && to && from > to);

    const load = useCallback(async (cursor: string | null) => {
        const current = sequence.current + 1;
        sequence.current = current;
        setLoading(true);
        setError(null);
        if (!cursor) { setRows([]); setNextCursor(null); }
        if (invalidRange) {
            setError('종료일은 시작일보다 빠를 수 없습니다.');
            setLoading(false);
            return;
        }
        const params = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
        if (mapping) params.set('mappingStatus', mapping);
        if (status) params.set('preflightStatus', status);
        if (debouncedId) params.set('instagramId', debouncedId);
        setKstDateRange(params, from, to);
        if (cursor) params.set('cursor', cursor);
        try {
            const body = await requestJson(`/api/admin/lead-inputs?${params.toString()}`, leadInputsSchema);
            if (sequence.current !== current) return;
            setRows(previous => (cursor ? [...previous, ...body.rows] : body.rows));
            setNextCursor(body.nextCursor);
        } catch (caught) {
            if (sequence.current !== current) return;
            setError(errorMessage(caught, 'Preflight 목록을 불러오지 못했습니다.'));
        } finally {
            if (sequence.current === current) setLoading(false);
        }
    }, [debouncedId, from, invalidRange, mapping, status, to]);

    useEffect(() => { void load(null); }, [load, refreshVersion]);

    const activeFilters: ActiveFilter[] = [
        ...(status ? [{ key: 'status', label: STATUS_FILTER_LABEL[status], onClear: () => setStatus('') }] : []),
        ...(from || to ? [{ key: 'period', label: dateRangeLabel(from, to), onClear: () => { setFrom(''); setTo(''); } }] : []),
        ...(mapping ? [{ key: 'mapping', label: MAPPING_LABEL[mapping], onClear: () => setMapping('') }] : []),
    ];

    return <>
    <PreflightDistributionCard mappingStatus={mapping} from={from} to={to} refreshVersion={refreshVersion} />
    <TablePanel
        tools={<TableTools
            summary={<><b>Preflight 입력</b><span className="ac-muted">입력 최신순 · 한국시간</span></>}
            search={{ value: instagramId, onChange: setInstagramId, label: '인스타 아이디 검색', placeholder: '대상 또는 제외 계정 아이디' }}
            activeFilters={activeFilters}
            filters={<>
                <label className="ac-field">Preflight 상태
                    <select value={status} onChange={event => setStatus(event.target.value as StatusFilter)}>
                        <option value="">전체</option>
                        {(Object.keys(STATUS_FILTER_LABEL) as Exclude<StatusFilter, ''>[]).map(value => <option key={value} value={value}>{STATUS_FILTER_LABEL[value]}</option>)}
                    </select>
                </label>
                <TableDateRange basis="입력" from={from} to={to} onChange={(start, end) => { setFrom(start); setTo(end); }} />
                <label className="ac-field">유저 구분
                    <select value={mapping} onChange={event => setMapping(event.target.value as MappingFilter)}>
                        <option value="">전체</option>
                        {Object.entries(MAPPING_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                </label>
                <span className="ac-meta">연결 기록이 없는 입력은 사전 점검 요청 여부를 확인할 수 없습니다.</span>
            </>}
        />}
        error={error}
        onRetry={invalidRange ? undefined : () => void load(null)}
        loading={loading}
        loadedLabel={`${rows.length}건 불러옴`}
        hasNext={!error && nextCursor !== null}
        onLoadMore={() => { if (nextCursor) void load(nextCursor); }}
    >
        <table className="ac-table">
            <caption className="ac-sr">Preflight 입력 기록</caption>
            <thead><tr><th scope="col">입력 일시</th><th scope="col">유저</th><th scope="col">유입 경로</th><th scope="col">분석 대상 · 제외 계정</th><th scope="col">Preflight 상태</th><th scope="col">결과 · 사유</th></tr></thead>
            <tbody>
                {rows.length === 0 && !loading ? <EmptyRow colSpan={6}>{error ? 'Preflight 목록을 확인할 수 없습니다.' : '조건에 맞는 입력이 없습니다.'}</EmptyRow> : null}
                {rows.map(row => {
                    const state = preflightStatusOf(row);
                    const rowClass = state.tone === 'block' || state.tone === 'restricted' ? `is-${state.tone}` : undefined;
                    return <tr key={`${row.inputAt}:${row.targetInstagramId}`} className={rowClass}>
                        <td className="ac-muted">{formatDateTime(row.inputAt)}</td>
                        <td><UserCell row={row} /></td>
                        <td><AttributionCell row={row} onOpenOrigin={setOriginRow} /></td>
                        <td><b className="ac-strong">@{row.targetInstagramId}</b><span className="ac-sub">{row.excludedInstagramId ? `제외 @${row.excludedInstagramId}` : '제외 계정 입력 안 함'}</span></td>
                        <td><Chip tone={state.tone}>{state.label}</Chip>{row.preflightOutcomeAt ? <span className="ac-sub">{formatDateTime(row.preflightOutcomeAt)}</span> : null}</td>
                        <td><ResultCell row={row} /></td>
                    </tr>;
                })}
            </tbody>
        </table>
    </TablePanel>
    {originRow ? <ReferrerOriginDialog row={originRow} onClose={() => setOriginRow(null)} /> : null}
    </>;
}
