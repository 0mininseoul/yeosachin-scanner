'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { orderProviderCostsSchema, type OrderProviderCosts } from '@/lib/contracts/order-provider-costs';
import {
    orderAuditLoadPayloadSchema,
    type GenderAuditRow,
    type InteractionAuditRow,
    type MutualAuditRow,
    type OrderAuditLoadPayload,
    type OrderAuditSummary,
    type RiskAuditRow,
} from '@/lib/services/analysis/order-audit-bundle';
import { deriveEvidenceSteps, type EvidenceStep } from '@/lib/services/analysis/operator-console-model';
import { stageSpecs } from '../analysis-audit/workbench';
import {
    PAGE_SIZE,
    errorMessage,
    formatCount,
    formatDateTime,
    formatKrw,
    formatUsd,
    knownCostLabel,
    adminOrderStatus,
    loadOrderCustomers,
    orderCost,
    orderCustomerOf,
    orderStatus,
    publishedOrderStatus,
    requestJson,
    shortId,
    type AdminOrderRow,
    type OrderCustomer,
    type Tone,
} from './console-data';
import { Card, Chip, ErrorNotice, Loading, Segmented } from './console-ui';
import { GenderReviewActions, GenderReviewChoices, useGenderReview, type GenderReviewEditor } from './gender-review';

type StageSpec = ReturnType<typeof stageSpecs>[number];
type NumberedStage = StageSpec & { number: number };

const RETENTION_LABEL: Record<OrderAuditSummary['retention']['state'], string> = {
    retained: '영구 보관됨', pending: '보관 대기', fenced: '보관 차단', unknown: '보관 미상',
};
const RETENTION_TONE: Record<OrderAuditSummary['retention']['state'], Tone> = {
    retained: 'ok', pending: 'warn', fenced: 'block', unknown: 'none',
};
const COST_LABEL: Record<OrderAuditSummary['cost']['status'], string> = {
    complete: '완전', partial: '부분', unknown: '미상', not_available: '원장 없음',
};
const GENDER_LABEL: Record<NonNullable<GenderAuditRow['initial']['output']>, string> = {
    female: '여성', male: '남성', unknown: '불명', unavailable: '조회 불가',
};
const COMPONENT_LABEL: Record<string, string> = {
    candidateToTargetLikes: '상대 → 대상 좋아요',
    candidateToTargetComments: '상대 → 대상 댓글',
    candidateToTargetTagOrCaptionMention: '상대 → 대상 태그·멘션',
    targetToCandidateTagOrCaptionMention: '대상 → 상대 태그·멘션',
    targetToCandidateLike: '대상 → 상대 좋아요',
    recentMutual: '최근 맞팔 가산',
    appearanceExposure: '공개 프로필 특성',
    weakPartnerAdjustment: '관계 안전 조정',
};

/** How a step reads at a glance. "누락" = rows the pipeline should have produced and did not. */
function stepBadge(step: EvidenceStep): { tone: Tone; label: string } {
    if (step.state === 'missing') return { tone: 'block', label: `누락 ${formatCount(step.missing)}건` };
    if (step.accepted) return { tone: 'none', label: `허용 범위 · ${formatCount(step.missing)}건` };
    if (step.state === 'unknown') return { tone: 'none', label: '수 미상' };
    if (step.state === 'empty') return { tone: 'none', label: '대상 없음' };
    return { tone: 'ok', label: '누락 없음' };
}

function EvidenceRail({ steps, activeKey, onSelect }: {
    steps: readonly EvidenceStep[]; activeKey: string | undefined; onSelect: (key: string) => void;
}) {
    return <div className="ac-ev-scroll"><ol className="ac-ev-rail">
        {steps.map((step, index) => {
            const badge = stepBadge(step);
            const selected = step.key === activeKey;
            return <li key={step.key} className={`ac-ev-step is-${badge.tone}${selected ? ' is-sel' : ''}`}>
                <button type="button" aria-pressed={selected} onClick={() => onSelect(step.key)}>
                    <span className="ac-ev-dot" aria-hidden="true">{index + 1}</span>
                    <span className="ac-ev-t"><span className="ac-sr">{index + 1}단계 </span>{step.title}</span>
                    <span className="ac-ev-c">{formatCount(step.done)}<small> / {formatCount(step.expected)}</small></span>
                    <span className="ac-ev-m">{step.measure}</span>
                    <span className="ac-ev-b">{badge.label}</span>
                </button>
            </li>;
        })}
    </ol></div>;
}

function EvidenceStepNote({ step, number }: { step: EvidenceStep; number: number }) {
    const badge = stepBadge(step);
    return <div className={`ac-ev-note is-${badge.tone}`}>
        <div className="ac-ev-note-h"><b>{number}단계 · {step.title}</b><Chip tone={badge.tone}>{badge.label}</Chip></div>
        <p>{step.note}</p>
        {step.parts.length > 0 ? <dl>{step.parts.map(part => <div key={part.label}><dt>{part.label}</dt><dd>{formatCount(part.value)}</dd></div>)}</dl> : null}
    </div>;
}

function ledgerValue(value: unknown): string {
    if (typeof value === 'number' && Number.isFinite(value)) return value.toFixed(1);
    if (typeof value === 'string' && value.length <= 120) return value;
    return '미상';
}

function MutualTable({ rows }: { rows: readonly MutualAuditRow[] }) {
    return <table className="ac-table"><caption className="ac-sr">맞팔 계정 목록</caption>
        <thead><tr><th className="ac-num">#</th><th>계정</th><th>공개 여부</th><th>프로필</th><th>최종 상태</th><th>행 상태</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.candidateId} className={row.completeness === 'partial' ? 'is-flag' : undefined}>
            <td className="ac-num">{formatCount(row.mutualOrdinal)}</td>
            <td className="ac-strong">@{row.username}{row.isVerified ? <span className="ac-muted"> · 인증</span> : null}</td>
            <td>{row.isPrivate ? '비공개' : '공개'}</td>
            <td>{row.profileAvailable ? '수집됨' : <span className="ac-gap">{row.profileFailureCode ?? '미수집'}</span>}</td>
            <td className="ac-tabular">{row.finalInclusionState}</td>
            <td><Chip tone={row.completeness === 'complete' ? 'ok' : 'warn'}>{row.completeness === 'complete' ? '완전' : '부분'}</Chip></td>
        </tr>)}</tbody>
    </table>;
}

function GenderTable({ rows, phase, editor }: {
    rows: readonly GenderAuditRow[];
    phase: 'initial' | 'final';
    editor?: GenderReviewEditor;
}) {
    return <table className="ac-table"><caption className="ac-sr">{phase === 'initial' ? '1차' : '최종'} 성별 판정 목록</caption>
        <thead><tr><th>계정</th><th>공개 여부</th><th>판정</th><th className="ac-num">확신도</th><th>모델</th><th>근거</th><th>결과 해시</th></tr></thead>
        <tbody>{rows.map(row => {
            const result = row[phase];
            const manual = editor?.decisions.get(row.candidateId);
            const confirmedNonpersonal = phase === 'final' && row.nonpersonalEvidence !== undefined && manual === undefined;
            const output = manual ?? result.output;
            const tone: Tone = confirmedNonpersonal || output === 'female' ? 'ok' : output === null ? 'block' : 'none';
            const label = confirmedNonpersonal ? '비개인 확인' : output === null ? '판정 없음' : GENDER_LABEL[output];
            const instagramUrl = phase === 'final' && /^[a-z0-9._]{1,30}$/i.test(row.username)
                ? 'https://www.instagram.com/' + encodeURIComponent(row.username) + '/' : null;
            return <tr key={`${row.candidateId}:${phase}`} className={!confirmedNonpersonal && output === null ? 'is-block' : undefined}>
                <td className="ac-strong">{instagramUrl
                    ? <a className="ac-link" href={instagramUrl} target="_blank" rel="noopener noreferrer">@{row.username}</a>
                    : <>@{row.username}</>}</td>
                <td>{row.isPrivate ? '비공개' : '공개'}</td>
                <td>{editor?.draft && editor.editableCandidates.has(row.candidateId)
                    ? <GenderReviewChoices username={row.username} disabled={editor.saving}
                        value={editor.draft.get(row.candidateId) ?? (output === 'unavailable' ? null : output)}
                        onChange={decision => editor.choose(row.candidateId, decision)} />
                    : <Chip tone={tone}>{label}{manual === undefined ? '' : ' · 운영자'}</Chip>}</td>
                <td className="ac-num">{result.confidence ?? '미상'}</td>
                <td className="ac-tabular">{result.model ?? '미상'}</td>
                <td className="ac-muted ac-wrap">{result.reason ?? '근거 미상'}</td>
                <td className="ac-muted ac-tabular">{shortId(result.resultHash)}</td>
            </tr>;
        })}</tbody>
    </table>;
}

function InteractionTable({ rows, mode }: { rows: readonly InteractionAuditRow[]; mode: 'likes' | 'comments' }) {
    return <table className="ac-table"><caption className="ac-sr">{mode === 'likes' ? '대상 게시물 좋아요' : '대상 게시물 댓글'} 목록</caption>
        <thead><tr><th className="ac-num">#</th><th>계정</th><th>{mode === 'likes' ? '게시물' : '댓글'}</th><th>발생 시각</th><th>증거 ID</th><th>상태</th></tr></thead>
        <tbody>{rows.map(row => <tr key={`${row.ordinal}:${row.evidenceId}`} className={row.completeness !== 'complete' ? 'is-flag' : undefined}>
            <td className="ac-num">{row.ordinal}</td>
            <td className="ac-strong">@{row.username ?? '미상'}</td>
            <td className={mode === 'comments' ? 'ac-wrap' : 'ac-tabular'}>{mode === 'comments' ? row.commentText ?? '댓글 내용 미상' : row.sourcePostId ?? '게시물 ID 미상'}</td>
            <td className="ac-muted">{formatDateTime(row.occurredAt)}</td>
            <td className="ac-muted ac-tabular">{row.evidenceId}</td>
            <td>{row.gapCodes.length > 0 ? <span className="ac-gap">{row.gapCodes[0]}</span> : <Chip tone={row.completeness === 'complete' ? 'ok' : 'warn'}>{row.completeness === 'complete' ? '완전' : '부분'}</Chip>}</td>
        </tr>)}</tbody>
    </table>;
}

function RiskTable({ rows, retention }: { rows: readonly RiskAuditRow[]; retention: OrderAuditSummary['retention'] }) {
    const [open, setOpen] = useState<string | null>(null);
    return <table className="ac-table"><caption className="ac-sr">공개 여성 후보별 위험 계산 원장</caption>
        <thead><tr><th className="ac-num">순위</th><th>계정</th><th className="ac-num">최종 점수</th><th>등급</th><th className="ac-num">원점수</th><th className="ac-num">공개 점수</th><th className="ac-num">최근 맞팔</th><th>산식</th></tr></thead>
        <tbody>{rows.map(row => {
            const expanded = open === row.candidateId;
            const panelId = `risk-${row.candidateId.replace(/[^A-Za-z0-9_-]/g, '-')}`;
            return <Fragment key={row.candidateId}>
                <tr className={row.completeness === 'partial' ? 'is-flag' : undefined}>
                    <td className="ac-num">{formatCount(row.finalRank)}</td>
                    <td className="ac-strong">@{row.username}</td>
                    <td className="ac-num ac-strong">{row.finalScore === null ? '미상' : row.finalScore.toFixed(1)}</td>
                    <td>{row.riskBand ?? '미상'}</td>
                    <td className="ac-num ac-muted">{row.rawScore === null ? '미상' : row.rawScore.toFixed(1)}</td>
                    <td className="ac-num ac-muted">{row.publicScore === null ? '미상' : row.publicScore.toFixed(1)}</td>
                    <td className="ac-num ac-muted">{formatCount(row.recentMutualRank)}</td>
                    <td><button type="button" className="ac-link" aria-expanded={expanded} aria-controls={panelId} onClick={() => setOpen(expanded ? null : row.candidateId)}>{expanded ? '산식 닫기' : '산식 보기'}</button></td>
                </tr>
                {expanded ? <tr id={panelId}><td colSpan={8} className="ac-ledger-cell"><div className="ac-ledger">
                    <div><h3>기여도 원장 · {row.riskFormulaVersion ?? '버전 미상'}</h3><dl>
                        {Object.entries(row.riskComponents ?? {}).map(([key, value]) => <div key={key}><dt>{COMPONENT_LABEL[key] ?? key}</dt><dd>{ledgerValue(value)}</dd></div>)}
                        <div className="is-total"><dt>합계 · 원점수</dt><dd>{ledgerValue(row.rawScore)}</dd></div>
                    </dl></div>
                    <div><h3>점수 전이 · 영구 보관</h3><dl>
                        <div><dt>사전 점수</dt><dd>{ledgerValue(row.preScore)}</dd></div>
                        <div><dt>원점수</dt><dd>{ledgerValue(row.rawScore)}</dd></div>
                        <div><dt>공개 점수</dt><dd>{ledgerValue(row.publicScore)}</dd></div>
                        <div><dt>최종 점수</dt><dd>{ledgerValue(row.finalScore)}</dd></div>
                        <div><dt>노출 순위</dt><dd>{ledgerValue(row.featuredRank)}</dd></div>
                        <div><dt>관계 안전 해시</dt><dd className="ac-tabular">{shortId(row.partnerSafety.resultHash)}</dd></div>
                        <div><dt>번들 보관 상태</dt><dd>{RETENTION_LABEL[retention.state]}</dd></div>
                    </dl></div>
                </div></td></tr> : null}
            </Fragment>;
        })}</tbody>
    </table>;
}

function StageRows({ payload, spec, editor }: { payload: OrderAuditLoadPayload; spec: StageSpec; editor?: GenderReviewEditor }) {
    if (payload.rows.length === 0) return <p className="ac-empty">저장된 행이 없습니다.</p>;
    if (spec.mode === 'mutuals' && payload.section === 'mutuals') return <MutualTable rows={payload.rows} />;
    if ((spec.mode === 'initial' || spec.mode === 'final') && payload.section === 'gender') return <GenderTable rows={payload.rows} phase={spec.mode} editor={editor} />;
    if ((spec.mode === 'likes' || spec.mode === 'comments') && payload.section === 'interactions') return <InteractionTable rows={payload.rows} mode={spec.mode} />;
    if (spec.mode === 'risk' && payload.section === 'risk') return <RiskTable rows={payload.rows} retention={payload.summary.retention} />;
    return <p className="ac-empty">이 구간의 데이터를 찾지 못했습니다.</p>;
}

function StagePanel({ requestId, spec, step }: { requestId: string; spec: NumberedStage; step: EvidenceStep }) {
    const [filter, setFilter] = useState(spec.filter);
    const [cursor, setCursor] = useState(0);
    const [payload, setPayload] = useState<OrderAuditLoadPayload | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [reload, setReload] = useState(0);
    const isFinalGender = spec.mode === 'final';
    const editor = useGenderReview(isFinalGender ? requestId : null);

    useEffect(() => {
        const controller = new AbortController();
        const params = new URLSearchParams({ section: spec.section, cursor: String(cursor), pageSize: String(PAGE_SIZE), filter });
        requestJson(`/api/admin/order-audit/${encodeURIComponent(requestId)}?${params.toString()}`, orderAuditLoadPayloadSchema, { signal: controller.signal })
            .then(next => {
                if (controller.signal.aborted) return;
                if (next.section !== spec.section) throw new Error('운영 데이터 구간이 일치하지 않습니다.');
                setPayload(next);
            })
            .catch(caught => {
                if (controller.signal.aborted) return;
                setPayload(null);
                setError(errorMessage(caught));
            })
            .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
    }, [cursor, filter, reload, requestId, spec.section]);

    const begin = () => { setLoading(true); setError(null); };
    const changeFilter = (value: string) => { if (value === filter) return; begin(); setFilter(value); setCursor(0); };
    // A public gender verdict (여성·남성·불명·조회 불가) is a narrower '공개' view, so '공개' stays selected above it.
    const publicFilters = spec.publicFilters;
    const listFilter = publicFilters?.some(option => option.value === filter) ? 'public' : filter;
    const reviewVersionMatches = Boolean(payload && editor.review && payload.summary.version === editor.review.bundleVersion);

    return <Card
        title={`${spec.number}단계 · ${step.title} 목록`}
        description={`${spec.subtitle} · ${step.measure} ${formatCount(step.done)} / ${formatCount(step.expected)}`}
        actions={<>
            {spec.filters.length > 1 ? <Segmented label="목록 필터" value={listFilter} onChange={changeFilter} options={spec.filters} /> : null}
            {isFinalGender ? <GenderReviewActions editor={editor} versionMatches={reviewVersionMatches} /> : null}
        </>}
    >
        {publicFilters && listFilter === 'public' ? <div className="ac-subfilter">
            <span>공개 계정 성별</span>
            <Segmented label="공개 계정 성별" value={filter} onChange={changeFilter} options={publicFilters} />
        </div> : null}
        <ErrorNotice message={error} onRetry={() => { begin(); setReload(value => value + 1); }} />
        {editor.feedback?.error ? <ErrorNotice message={editor.feedback.message} /> : null}
        {editor.feedback && !editor.feedback.error ? <p className="ac-muted" role="status">{editor.feedback.message}</p> : null}
        {editor.review?.editable && payload && !reviewVersionMatches
            ? <ErrorNotice message="판정 목록이 변경됐어요. 최신 목록을 확인해 주세요."
                onRetry={() => { editor.cancel(); begin(); setReload(value => value + 1); }} /> : null}
        {editor.draft && editor.draft.size > 0 ? <p className="ac-muted" aria-live="polite">{editor.draft.size}건 수정</p> : null}
        {!editor.draft && editor.decisions.size > 0 ? <p className="ac-muted">운영자 판정 {editor.decisions.size}건 저장</p> : null}
        {loading && !payload ? <Loading label="목록을 불러오는 중…" /> : payload ? <div className="ac-table-box">
            <StageRows payload={payload} spec={spec} editor={isFinalGender && reviewVersionMatches ? editor : undefined} />
        </div> : null}
        {payload ? <div className="ac-pager">
            <span>{formatCount(payload.total)}건 중 {formatCount(Math.min(cursor + payload.rows.length, payload.total))}건까지 표시</span>
            <div className="ac-row">
                <button type="button" className="ac-btn ac-btn--sm" disabled={loading || cursor === 0} onClick={() => { begin(); setCursor(Math.max(0, cursor - PAGE_SIZE)); }}>이전 25건</button>
                <button type="button" className="ac-btn ac-btn--sm" disabled={loading || payload.nextCursor === null} onClick={() => { if (payload.nextCursor === null) return; begin(); setCursor(payload.nextCursor); }}>다음 25건</button>
            </div>
        </div> : null}
    </Card>;
}

/** The user's actual result page, opened with the operator's read access. */
function ResultEmbed({ requestId }: { requestId: string }) {
    const src = `/result/${encodeURIComponent(requestId)}`;
    return <Card
        title="실제 결과 화면"
        description="유저가 보는 결과 페이지를 운영자 권한으로 그대로 불러옵니다 · 공유·피드백 버튼은 누르지 마세요"
        actions={<a className="ac-btn ac-btn--sm" href={src} target="_blank" rel="noreferrer">새 탭에서 열기 ↗</a>}
    >
        <div className="ac-result-frame">
            <iframe title={`결과 화면 ${requestId}`} src={src} loading="lazy" />
        </div>
    </Card>;
}

function CustomerFacts({ customer, planId }: { customer: OrderCustomer | undefined; planId: string }) {
    return <Card className="ac-facts ac-facts--customer">
        <div className="ac-fact"><span>고객</span><strong>{customer?.userName ?? '미상'}</strong></div>
        <div className="ac-fact"><span>User ID</span><code className="ac-customer-id">{customer?.userId ?? '미상'}</code></div>
        <div className="ac-fact"><span>성별 · 출생연도</span><strong>{[customer?.gender, customer?.birthyear].filter(Boolean).join(' · ') || '미상'}</strong></div>
        <div className="ac-fact"><span>디바이스</span><strong>{customer?.deviceLabel ?? '미상'}</strong></div>
        <div className="ac-fact"><span>유입 경로</span><strong>{customer?.attributionLabel ?? '미상'}</strong></div>
        <div className="ac-fact"><span>결제 금액</span><strong>{formatKrw(customer?.paidAmountKrw)}</strong><small>{planId}</small></div>
    </Card>;
}

function PreflightScreenLink({ order }: { order: AdminOrderRow | null }) {
    if (!order?.preflightId || !order.preflightScreenArchived) return null;
    return <a className="ac-btn ac-btn--sm" href={`/admin0min/preflight/${order.preflightId}`} target="_blank" rel="noreferrer">결제 전 본 preflight 화면 ↗</a>;
}

function formatProviderUsd(amount: number | null | undefined): string {
    if (amount == null) return '미확정';
    if (amount > 0 && amount < 0.000001) return '< $0.000001';
    return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}

function OrderCostCards({ requestId, fallback, showConservative = false }: {
    requestId: string | null;
    fallback: { known: string; conservative: string | null; label: string };
    showConservative?: boolean;
}) {
    const [costs, setCosts] = useState<OrderProviderCosts | null>(null);
    const [loading, setLoading] = useState(Boolean(requestId));
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (!requestId) return;
        const controller = new AbortController();
        requestJson(`/api/admin/order-audit/${encodeURIComponent(requestId)}/costs`, orderProviderCostsSchema.nullable(), { signal: controller.signal })
            .then(data => { if (!controller.signal.aborted) setCosts(data); })
            .catch(() => { if (!controller.signal.aborted) setFailed(true); })
            .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
    }, [requestId]);

    const total = costs?.total;
    const conservative = total ? formatProviderUsd(total.conservativeUsd) : fallback.conservative;
    const providers = [
        { title: 'Apify 원가', cost: costs?.apify, basis: 'Preflight 및 분석 정산액' },
        { title: 'Vertex 원가', cost: costs?.vertex, basis: '토큰 사용량 기반 추정액' },
    ];
    return <>
        <Card className="ac-kpi">
            <div className="ac-kpi-l">합산 원가</div>
            <div className="ac-kpi-v">{loading ? '…' : total ? formatProviderUsd(total.knownUsd) : fallback.known}</div>
            <div className="ac-meta">{loading ? '불러오는 중' : total
                ? (total.partial ? '저장된 집계 · 일부 미확정' : '저장된 집계') : fallback.label}</div>
            {!loading && !showConservative && conservative && (total?.partial || !total)
                ? <div className="ac-meta">보수 추정 {conservative}</div> : null}
        </Card>
        {providers.map(({ title, cost, basis }) => {
            const note = failed ? '원가를 불러오지 못했습니다' : !cost ? '저장된 원가 집계 없음'
                : cost.partial ? `${basis} · 일부 미확정` : basis;
            return <Card key={title} className="ac-kpi">
                <div className="ac-kpi-l">{title}</div>
                <div className="ac-kpi-v">{loading ? '…' : formatProviderUsd(cost?.knownUsd)}</div>
                <div className="ac-meta">{loading ? '불러오는 중' : note}</div>
            </Card>;
        })}
        {showConservative && <Card className="ac-kpi">
            <div className="ac-kpi-l">보수 추정 상한</div>
            <div className="ac-kpi-v">{loading ? '…' : conservative ?? '미상'}</div>
            <div className="ac-meta">{loading ? '불러오는 중' : total ? '저장된 집계' : fallback.label}</div>
        </Card>}
    </>;
}

const TIMELINE_LABEL: Record<NonNullable<AdminOrderRow['extendedTimeline']>[number]['kind'], string> = {
    preflight_created: '연결된 사전점검 생성',
    order_created: '결제 주문 생성',
    payment_completed: '결제 완료',
    analysis_waiting: '분석 대기',
    analysis_requested: '분석 요청 생성',
    precision_review: '정밀 분석 필요',
    analysis_completed: '분석 완료',
    order_completed: '주문 완료',
    cancellation_requested: '취소 요청 웹훅',
    partial_refund: '부분 환불',
    refund_completed: '환불 완료',
};

const timelineClock = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function OrderTimeline({ order }: { order: AdminOrderRow }) {
    const currentTimeline = order.extendedTimeline ?? order.timeline ?? [];
    const recordedTimes = new Set(currentTimeline.filter(event => event.kind === 'precision_review').map(event => event.at));
    const historicalReviews = (order.precisionReviewHistory ?? [])
        .filter(at => !recordedTimes.has(at))
        .map(at => ({ kind: 'precision_review' as const, at }));
    const timeline = historicalReviews.length
        ? [...historicalReviews, ...currentTimeline].sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
        : currentTimeline;
    const { timelineRequestId } = order;
    if (!timeline?.length) return null;
    let expectedEvent: keyof typeof TIMELINE_LABEL | undefined;
    if (order.extendedTimeline && order.precisionReviewRequired) expectedEvent = 'precision_review';
    if (order.extendedTimeline && order.orderStatus === 'paid' && !order.recoveryWaiting) expectedEvent = 'analysis_waiting';
    if (order.orderStatus === 'completed') expectedEvent = 'analysis_completed';
    const missingReviewTime = order.precisionReviewTimeUnknown;
    const missingTime = expectedEvent && !timeline.some(event => event.kind === expectedEvent)
        && !(missingReviewTime && expectedEvent === 'precision_review');
    const differentRequest = !order.retainedOrder && timelineRequestId !== undefined && timelineRequestId !== order.requestId;
    return <Card title="주문 타임라인" description="한국시간" actions={differentRequest
        ? <span className="ac-order-timeline-request ac-meta">{timelineRequestId
            ? <>타임라인 분석 요청 <code>{timelineRequestId}</code></>
            : '현재 연결된 분석 요청 없음'}</span>
        : undefined}>
        <ol className="ac-order-timeline" role="list">
            {timeline.map(({ kind, at }, index) => <li key={`${kind}:${at}:${index}`}>
                {kind === 'analysis_completed' || kind === 'precision_review'
                    ? <Chip tone={kind === 'analysis_completed' ? 'ok' : 'warn'}>{TIMELINE_LABEL[kind]}</Chip>
                    : <span>{TIMELINE_LABEL[kind]}</span>}
                <time dateTime={at}>{timelineClock.format(new Date(at))}</time>
            </li>)}
        </ol>
        {missingReviewTime ? <p className="ac-empty"><Chip tone="warn">정밀 분석 필요</Chip> 판정 시각 기록 없음</p> : null}
        {missingTime && expectedEvent ? <p className="ac-empty">{TIMELINE_LABEL[expectedEvent]} 시각 기록 없음</p> : null}
    </Card>;
}

/** Paid order without a permanent audit bundle: show the order facts honestly. */
function OrderOnlyView({ order, note, costRefreshKey }: { order: AdminOrderRow; note: string; costRefreshKey: number }) {
    const status = adminOrderStatus(order);
    const cost = orderCost(order);
    return <div className="ac-stack">
        <div className="ac-row ac-row--wrap">
            <Chip tone={status.badgeTone ?? status.tone}>{status.label}</Chip>
            <span>{status.reason}</span>
            <span className="ac-meta">· 결제 {formatDateTime(order.paidAt)} · {order.planId} · 주문 상태 {order.orderStatus}</span>
            <span className="ac-push"><PreflightScreenLink order={order} /></span>
        </div>
        <CustomerFacts customer={orderCustomerOf(order)} planId={order.planId} />
        <div className="ac-kpis">
            <Card className="ac-kpi"><div className="ac-kpi-l">분석 대상</div><div className="ac-kpi-v ac-kpi-v--text">@{order.targetInstagramId}</div><div className="ac-meta">{order.excludedInstagramId ? `제외 @${order.excludedInstagramId}` : '제외 계정 없음'}</div></Card>
            <OrderCostCards key={`${order.requestId}:${costRefreshKey}`} requestId={order.requestId} fallback={{
                ...cost, label: order.bundle ? '감사 번들 기준' : order.costSnapshot ? '주문 목록 집계 기준' : '원가 기록 없음',
            }} />
            <Card className="ac-kpi"><div className="ac-kpi-l">요청 ID</div><div className="ac-kpi-v ac-kpi-v--text ac-tabular">{shortId(order.requestId)}</div><div className="ac-meta">주문 {shortId(order.orderId)}</div></Card>
        </div>
        <p className="ac-alert ac-alert--soft" role="note">{note}</p>
        {order.requestId && order.orderStatus === 'completed' ? <ResultEmbed requestId={order.requestId} /> : null}
    </div>;
}

export function OrderDetailView({ requestId, order, onSummary, costRefreshKey, onRetryOrder }: {
    requestId: string | null;
    order: AdminOrderRow | null;
    onSummary: (summary: OrderAuditSummary | null) => void;
    costRefreshKey: number;
    onRetryOrder?: () => void;
}) {
    const [summary, setSummary] = useState<OrderAuditSummary | null>(null);
    const [customer, setCustomer] = useState<OrderCustomer | undefined>(order ? orderCustomerOf(order) : undefined);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(Boolean(requestId) && order?.bundle !== null);
    const [selected, setSelected] = useState<string | null>(null);
    const [reload, setReload] = useState(0);

    useEffect(() => {
        if (!requestId || order?.bundle === null) return;
        const controller = new AbortController();
        const params = new URLSearchParams({ section: 'summary', pageSize: String(PAGE_SIZE) });
        requestJson(`/api/admin/order-audit/${encodeURIComponent(requestId)}?${params.toString()}`, orderAuditLoadPayloadSchema, { signal: controller.signal })
            .then(payload => {
                if (controller.signal.aborted) return;
                setError(null);
                setSummary(payload.summary);
                onSummary(payload.summary);
            })
            .catch(caught => {
                if (controller.signal.aborted) return;
                setSummary(null);
                onSummary(null);
                setError(errorMessage(caught, '주문 번들을 불러오지 못했습니다.'));
            })
            .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        if (!order) {
            loadOrderCustomers([requestId], controller.signal)
                .then(map => { if (!controller.signal.aborted) setCustomer(map.get(requestId)); })
                .catch(() => { if (!controller.signal.aborted) setCustomer(undefined); });
        }
        return () => controller.abort();
    }, [onSummary, order, reload, requestId]);

    const toleratedRelationshipGap = Boolean(summary && order?.bundle?.version === summary.version
        && order.bundle.relationshipCountGapWithinTolerance);
    const steps = useMemo(() => (summary ? deriveEvidenceSteps(summary, { relationshipGapWithinTolerance: toleratedRelationshipGap }) : []),
        [summary, toleratedRelationshipGap]);
    const specs = useMemo(() => (summary ? stageSpecs(summary) : []), [summary]);

    if (order && (order.bundle === null || !requestId)) {
        return <OrderOnlyView order={order} costRefreshKey={costRefreshKey} note={order.retainedOrder
            ? '탈퇴 계정의 주문입니다. 결제 기록과 원가 집계를 볼 수 있습니다.'
            : order.orderStatus === 'completed'
            ? '이 주문은 영구 감사 번들이 없어 증거 단계별 목록을 볼 수 없습니다. (감사 번들은 2026-09-04 이후 조립된 주문부터 있습니다.)'
            : '분석이 끝나지 않았거나 환불된 주문이라 감사 번들이 없습니다.'} />;
    }
    if (loading && !summary) return <Loading label="주문 번들을 불러오는 중…" />;
    if (error || !summary) return <ErrorNotice message={error ?? '주문 번들을 찾지 못했습니다.'} onRetry={onRetryOrder ?? (() => { setLoading(true); setError(null); setReload(value => value + 1); })} />;

    const auditStatus = orderStatus({
        completenessStatus: summary.completeness,
        costStatus: summary.cost.status,
        retentionState: summary.retention.state,
        relationshipCountGapWithinTolerance: toleratedRelationshipGap,
    });
    let status = auditStatus;
    if (order && (order.hold || order.precisionReviewRequired || (order.orderStatus === 'paid' && order.recoveryWaiting))) {
        status = adminOrderStatus(order);
    } else if (order?.orderStatus === 'completed' && order.resultPublished) {
        status = publishedOrderStatus(auditStatus);
    }
    const gaps = steps.filter(step => step.state === 'missing');
    // Open on the first step with something missing; with nothing missing, on the score ledger operators read most.
    const activeKey = selected ?? gaps[0]?.key ?? 'risk';
    const activeIndex = Math.max(0, steps.findIndex(step => step.key === activeKey));
    const activeStep = steps[activeIndex];
    const activeSpec = specs.find(spec => spec.key === activeStep?.key);
    const slots = summary.providerRuns.filter(run => run.credentialSlot).map(run => `${run.stage}: ${run.credentialSlot}`);

    return <div className="ac-stack">
        <div className="ac-row ac-row--wrap">
            <Chip tone={status.badgeTone ?? status.tone}>{status.label}</Chip>
            <span>{status.reason}</span>
            <span className="ac-meta">· 조립 {formatDateTime(summary.assembledAt)} · v{summary.version} · {summary.planId} · {summary.accessMode} · 번들 해시 <span className="ac-tabular">{shortId(summary.bundleHash)}</span></span>
            <span className="ac-push"><PreflightScreenLink order={order} /></span>
        </div>

        <CustomerFacts customer={order ? orderCustomerOf(order) : customer} planId={summary.planId} />

        <div className="ac-kpis">
            <OrderCostCards key={`${summary.requestId}:${costRefreshKey}`} requestId={summary.requestId} showConservative fallback={{
                known: knownCostLabel(summary.cost.knownUsd, summary.cost.status),
                conservative: formatUsd(summary.cost.conservativeUsd),
                label: '감사 번들 기준',
            }} />
        </div>

        <dl className={`ac-od-record is-${RETENTION_TONE[summary.retention.state]}`}>
            <div><dt>감사 사본</dt><dd><Chip tone={RETENTION_TONE[summary.retention.state]}>{RETENTION_LABEL[summary.retention.state]}</Chip>
                <span className="ac-meta">{summary.retention.state === 'retained' ? '실행 테이블이 정리돼도 남습니다' : summary.retention.state === 'fenced' ? `보관 상태 확인 필요${summary.retention.purgeFenceReason ? ` · ${summary.retention.purgeFenceReason}` : ''}` : summary.retention.state === 'pending' ? '조립 큐 처리 중' : '큐 상태를 읽지 못했습니다'}</span></dd></div>
            <div><dt>원가 귀속</dt><dd>{COST_LABEL[summary.cost.status]}<span className="ac-meta">{summary.cost.missingSourceCodes?.join(', ') || '누락 소스 없음'}</span></dd></div>
            <div><dt>과금 계정</dt><dd>{slots[0]?.split(': ')[1] ?? '미상'}<span className="ac-meta" title={slots.join(' · ')}>{slots.length > 1 ? `외 ${slots.length - 1}개 단계` : slots.length === 1 ? slots[0].split(': ')[0] : 'Apify 슬롯 귀속 없음'}</span></dd></div>
            <div><dt>source_set</dt><dd className="ac-tabular">{shortId(summary.sourceSetHash)}</dd></div>
        </dl>

        <Card
            title="증거 파이프라인"
            description="분석이 지나간 순서입니다. 단계마다 만들어졌어야 할 수와 실제로 남은 수를 비교하고, 빠진 건을 '누락'으로 표시합니다. 단계를 누르면 아래에 그 단계의 목록이 열립니다."
            actions={gaps.length === 0 ? <Chip tone="ok">누락 없음</Chip>
                : <Chip tone="block">누락 {gaps.length}개 단계 · 첫 누락 {steps.indexOf(gaps[0]) + 1}단계</Chip>}
        >
            <EvidenceRail steps={steps} activeKey={activeStep?.key} onSelect={setSelected} />
            {activeStep ? <EvidenceStepNote step={activeStep} number={activeIndex + 1} /> : null}
        </Card>

        {activeStep && activeSpec ? <StagePanel key={`${summary.requestId}:${activeSpec.key}`} requestId={summary.requestId}
            spec={{ ...activeSpec, number: activeIndex + 1 }} step={activeStep} /> : null}

        <ResultEmbed requestId={summary.requestId} />
    </div>;
}
