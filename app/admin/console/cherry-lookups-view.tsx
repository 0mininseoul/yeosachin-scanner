'use client';

import { useEffect, useState } from 'react';
import type { CHERRY_LOOKUP_RESULTS, CherryLookupPersonGroup, loadCherryTargetChecks } from '@/lib/services/cherry/admin';
import { CherryLookupPreviewDrawer } from './cherry-lookup-preview';
import { Card, Chip, EmptyRow, ErrorNotice, Segmented } from './console-ui';
import type { ChipTone } from './console-data';

type Lookups = Awaited<ReturnType<typeof loadCherryTargetChecks>>;
type Outcome = typeof CHERRY_LOOKUP_RESULTS[number] | 'pending';
type Filter = { query: string; result: Outcome | ''; page: number };

const DATE_TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'medium', hour12: false });
const COUNT = new Intl.NumberFormat('ko-KR');
/** What the visitor was told, in the order the start page decides it. */
const OUTCOMES: Record<Outcome, { label: string; tone: ChipTone }> = {
    ok: { label: '등록 가능', tone: 'ok' },
    private: { label: '비공개 계정', tone: 'restricted' },
    too_large: { label: '인원 초과', tone: 'warn' },
    too_small: { label: '인원 부족', tone: 'warn' },
    verified: { label: '인증 계정', tone: 'warn' },
    blocked: { label: '등록 차단', tone: 'block' },
    not_found: { label: '없는 계정', tone: 'none' },
    unavailable: { label: '확인 실패', tone: 'block' },
    pending: { label: '확인 중', tone: 'info' },
};
/** The outcomes the operator reads as shares at the top; every other one, and a lookup still running, counts as 기타. */
const SHARE_GROUPS = [
    { key: 'ok', label: '등록 가능' },
    { key: 'private', label: '비공개 계정' },
    { key: 'too_large', label: '인원 초과' },
    { key: 'not_found', label: '없는 계정' },
    { key: 'verified', label: '인증 계정' },
] as const;
const OTHER_OUTCOMES = (Object.keys(OUTCOMES) as Outcome[]).filter(value => !SHARE_GROUPS.some(group => group.key === value));
const PERCENT = new Intl.NumberFormat('ko-KR', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });

const GENDER_ANSWERS = { confirmed: '예', rejected: '아니오', none: '답 안 함' } as const;

/** The start page's "남친이 맞나요?" for one lookup: asked or not, the answer, and the AI's rating of a man. */
function GenderCheck({ check }: { check: Lookups['rows'][number]['genderCheck'] }) {
    if (!check) return <span className="ac-muted" title="AI 요약이 없거나, 이 기록을 시작하기 전의 조회입니다.">-</span>;
    const rating = <span className="ac-sub ac-tabular">AI 남성 확률 {check.maleProbability}%</span>;
    if (!check.asked) return <><span className="ac-muted">질문 없음</span>{rating}</>;
    return <>
        <Chip tone={check.answer === 'rejected' ? 'block' : check.answer === 'confirmed' ? 'ok' : 'warn'}>질문함 · {GENDER_ANSWERS[check.answer ?? 'none']}</Chip>
        {rating}
    </>;
}

export type LookupShare = { key: typeof SHARE_GROUPS[number]['key'] | 'other'; label: string; count: number; share: number };

/** Each named outcome's share of every lookup in the counts, then 기타 for the rest; shares are 0 when there is none. */
export function lookupShares(counts: Record<Outcome, number>): { total: number; groups: LookupShare[] } {
    const total = (Object.keys(OUTCOMES) as Outcome[]).reduce((sum, value) => sum + (counts[value] ?? 0), 0);
    const named = SHARE_GROUPS.map(group => ({ key: group.key, label: group.label, count: counts[group.key] ?? 0 }));
    const other = OTHER_OUTCOMES.reduce((sum, value) => sum + (counts[value] ?? 0), 0);
    return {
        total,
        groups: [...named, { key: 'other' as const, label: '기타', count: other }]
            .map(group => ({ ...group, share: total > 0 ? group.count / total : 0 })),
    };
}

type People = NonNullable<Lookups['people']>;
type ShareMode = 'ids' | 'people';
/** What each person's lookups came to, in the order the operator reads them. */
const PERSON_GROUPS: readonly { key: CherryLookupPersonGroup; label: string }[] = [
    { key: 'ok', label: '등록 가능 있었음' },
    { key: 'private', label: '비공개 때문' },
    { key: 'too_large', label: '인원 초과 때문' },
    { key: 'mixed', label: '비공개·인원 초과 둘 다' },
    { key: 'other', label: '기타' },
];

/** Each person group's share of the people counted; shares are 0 when there is none. */
export function personShares(people: People): { total: number; groups: { key: CherryLookupPersonGroup; label: string; count: number; share: number }[] } {
    return {
        total: people.total,
        groups: PERSON_GROUPS.map(group => ({
            ...group, count: people.counts[group.key], share: people.total > 0 ? people.counts[group.key] / people.total : 0,
        })),
    };
}

function LookupShares({ counts, people, query, mode, onMode }: {
    counts: Record<Outcome, number>; people: People | null | undefined; query: string; mode: ShareMode; onMode: (mode: ShareMode) => void;
}) {
    // Without a people count (it could not be read), only the lookups' shares show.
    const byPeople = mode === 'people' && Boolean(people);
    const { total, groups } = byPeople && people ? personShares(people) : lookupShares(counts);
    const unit = byPeople ? '명' : '건';
    const scope = query ? `'${query}' 검색 결과` : '전체';
    if (lookupShares(counts).total === 0) return null;
    return <div className="ac-lookup-shares" role="group" aria-label={byPeople ? '사람별 조회 결과 비율' : '조회 결과 비율'}>
        <div className="ac-lookup-share-head">
            <b>{byPeople ? '사람별 결과' : '아이디별 결과'}</b>
            {people ? <Segmented label="비율 기준" value={mode} onChange={onMode} options={[{ value: 'ids', label: '아이디' }, { value: 'people', label: '유저' }]} /> : null}
        </div>
        <div className="ac-lookup-share-bar" aria-hidden="true">
            {groups.filter(group => group.count > 0).map(group => <span key={group.key} className={`ac-share-${group.key}`} style={{ width: `${group.share * 100}%` }} />)}
        </div>
        <dl className="ac-lookup-share-list">
            {groups.map(group => <div key={group.key} className="ac-lookup-share">
                <dt><i className={`ac-share-${group.key}`} aria-hidden="true" />{group.label}</dt>
                <dd><b className="ac-tabular">{PERCENT.format(group.share)}</b><span className="ac-tabular">{COUNT.format(group.count)}{unit}</span></dd>
            </div>)}
        </dl>
        {byPeople && people
            ? <p className="ac-lookup-share-note">
                {scope} {COUNT.format(total)}명 기준(결과 필터와 무관). 회원은 계정으로, 비로그인은 같은 브라우저로 묶고, 브라우저 기록이 없는 이전 조회는 같은 IP로 묶었습니다(그중 {COUNT.format(people.byIp)}명).
                {' '}없는 계정·인증 계정 조회는 빼고 나눴고, 그것만 조회한 {COUNT.format(people.excluded)}명과 콘솔에서 연 조회는 뺐습니다. 기타: 인원 부족·등록 차단·확인 실패·확인 중만 있는 사람
            </p>
            : <p className="ac-lookup-share-note">
                {scope} {COUNT.format(total)}건 기준(결과 필터와 무관). 기타: {OTHER_OUTCOMES.map(value => OUTCOMES[value].label).join('·')}
            </p>}
    </div>;
}

const SUBSCRIPTION: Record<string, string> = {
    preparing: '구독 준비 중', active: '구독 중', paused: '구독 멈춤', past_due: '결제 대기', ended: '구독 종료',
};

function count(value: number | null): string {
    return value === null ? '-' : COUNT.format(value);
}

/** Followers and following together against the registration limit the lookup was judged by. */
function relationshipText(value: { total: number; limit: number }): string {
    return `합계 ${COUNT.format(value.total)}명 / 한도 ${COUNT.format(value.limit)}명`;
}

/** Every Instagram ID typed into Cherry's landing or start page, like the analyzer's Preflight list. */
export function CherryLookupsView() {
    const [search, setSearch] = useState('');
    const [filter, setFilter] = useState<Filter>({ query: '', result: '', page: 1 });
    const [state, setState] = useState<{ key: string; data: Lookups | null } | null>(null);
    const [version, setVersion] = useState(0);
    const [screen, setScreen] = useState<{ id: string; username: string } | null>(null);
    const [shareMode, setShareMode] = useState<ShareMode>('ids');
    const key = `${filter.query}|${filter.result}|${filter.page}|${version}`;

    useEffect(() => {
        const controller = new AbortController();
        const params = new URLSearchParams({ view: 'lookups', q: filter.query, result: filter.result, page: String(filter.page) });
        fetch(`/api/admin/cherry?${params}`, { cache: 'no-store', signal: controller.signal })
            .then(async response => {
                if (!response.ok) throw new Error('unavailable');
                return response.json() as Promise<Lookups>;
            })
            .then(data => { if (!controller.signal.aborted) setState({ key, data }); })
            .catch(() => { if (!controller.signal.aborted) setState({ key, data: null }); });
        return () => controller.abort();
    }, [key, filter.query, filter.result, filter.page]);

    const current = state?.key === key ? state : null;
    const data = current?.data;
    const total = data ? Object.values(data.counts).reduce((sum, value) => sum + value, 0) : null;

    return <Card title="ID 조회 기록" description="랜딩·시작 화면에서 입력한 인스타그램 아이디와, 그 계정에서 확인한 공개 팔로워·팔로잉 수입니다. 같은 사람이 30분 안에 같은 아이디를 다시 입력하면 한 번만 남습니다. 판매가 꺼져 있으면 조회 자체를 하지 않아 기록되지 않습니다. 1시간 넘게 끝나지 않은 조회는 확인 실패로 닫히고, 일주일이 지나면 AI 요약과 프로필 사진 주소만 지웁니다. 유입 경로는 그 방문의 UTM 태그(utm_source·utm_medium·utm_campaign·utm_content)·광고 버전(v)·이전 페이지 도메인(ref)·앱 내 브라우저로 판단하고 아래 줄에 그 태그를 함께 보여 주며, 이 기록을 시작하기 전의 조회와 운영자 조회에는 없습니다. '결과 화면'은 그 조회 뒤 방문자가 시작 화면에서 본 모습을 저장된 기록으로 다시 그립니다. '남성 확인'은 등록 가능한 공개 계정의 AI 요약이 남성일 확률을 50% 미만으로 본 조회에서, 결과 전에 '남친(짝남·전남친)이 맞나요?'를 물었는지와 방문자의 답(예·아니오·답 안 함), 그리고 그 확률입니다. 이 기능 전의 조회와 AI 요약이 없는 조회는 '-'입니다."
        actions={<button type="button" className="ac-btn" onClick={() => setVersion(value => value + 1)}>새로고침</button>}>
        {data ? <LookupShares counts={data.counts} people={data.people} query={filter.query} mode={shareMode} onMode={setShareMode} /> : null}
        <div className="ac-tools-bar">
            <span role="status">{data ? `${filter.query || filter.result ? '조건에 맞는 조회' : '전체 조회'} ${COUNT.format(data.count)}건` : ''}</span>
            <label className="ac-field ac-field--inline">결과
                <select value={filter.result} onChange={event => setFilter({ ...filter, result: event.target.value as Outcome | '', page: 1 })}>
                    <option value="">전체{total === null ? '' : ` (${COUNT.format(total)})`}</option>
                    {(Object.keys(OUTCOMES) as Outcome[]).map(value => <option key={value} value={value}>
                        {OUTCOMES[value].label}{data ? ` (${COUNT.format(data.counts[value])})` : ''}
                    </option>)}
                </select>
            </label>
            <form className="ac-search" role="search" onSubmit={event => { event.preventDefault(); setFilter({ ...filter, query: search.trim(), page: 1 }); }}>
                <label htmlFor="cherry-lookup-search" className="ac-sr">인스타그램 아이디 검색</label>
                <input id="cherry-lookup-search" type="search" autoComplete="off" maxLength={60} value={search} placeholder="인스타그램 아이디" onChange={event => setSearch(event.target.value)} />
                <button className="ac-btn" type="submit">검색</button>
                {filter.query ? <button className="ac-link" type="button" onClick={() => { setSearch(''); setFilter({ ...filter, query: '', page: 1 }); }}>초기화</button> : null}
            </form>
        </div>
        {current && !data ? <ErrorNotice message="ID 조회 기록을 불러오지 못했습니다." onRetry={() => setVersion(value => value + 1)} /> : null}
        <div className="ac-table-box"><table className="ac-table" aria-label="ID 조회 기록">
            <thead><tr>{['입력 일시', '입력한 아이디', '팔로워', '팔로잉', '게시물', '결과', '남성 확인', '입력한 사람', '유입 경로', '구독'].map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
            <tbody>{data?.rows.length ? data.rows.map(row => {
                const outcome = row.result ? OUTCOMES[row.result as Outcome] : null;
                return <tr key={row.id}>
                    <td className="ac-muted"><time dateTime={row.createdAt}>{DATE_TIME.format(new Date(row.createdAt))}</time></td>
                    <td>
                        <a className="ac-strong ac-lookup-handle" href={`https://www.instagram.com/${encodeURIComponent(row.username)}/`} target="_blank" rel="noreferrer noopener">@{row.username}</a>
                        <span className="ac-sub">{row.fullName || (row.result === 'pending' ? '확인 중' : '이름 없음')}</span>
                    </td>
                    <td className="ac-tabular">{count(row.followersCount)}</td>
                    <td className="ac-tabular">{count(row.followingCount)}</td>
                    <td className="ac-tabular">{count(row.postsCount)}</td>
                    <td>
                        {outcome ? <Chip tone={outcome.tone}>{outcome.label}</Chip> : <span className="ac-muted">결과 없음</span>}
                        {row.relationships ? <span className={`ac-sub ac-tabular${row.result === 'too_large' ? ' ac-lookup-over' : ''}`} title="팔로워·팔로잉 합계 / 조회 당시 등록 한도">
                            {relationshipText(row.relationships)}
                        </span> : null}
                        {row.aiHeadline ? <span className="ac-sub" title={row.aiHeadline}>AI 요약 있음</span> : null}
                        {row.attempts > 1 ? <span className="ac-sub">{row.attempts}번 시도</span> : null}
                        {outcome && row.result !== 'pending' ? <button type="button" className="ac-btn ac-btn--sm ac-lookup-screen-btn"
                            aria-label={`@${row.username} 결과 화면 보기`} onClick={() => setScreen({ id: row.id, username: row.username })}>결과 화면</button> : null}
                    </td>
                    <td><GenderCheck check={row.genderCheck} /></td>
                    <td>{row.member
                        ? <><b className="ac-strong">{row.member.name || row.member.email}</b><span className="ac-sub">{[row.member.name ? row.member.email : null, row.byOperator ? '운영자가 무료 이용권으로 조회' : null].filter(Boolean).join(' · ') || '회원'}</span></>
                        : <><b className="ac-strong">비로그인</b><span className="ac-sub">{row.visitor ? `방문자 ${row.visitor}` : '방문자 미상'}</span></>}</td>
                    <td>
                        {row.entry ? row.entry : <span className="ac-muted">기록 없음</span>}
                        {row.entryTags ? <span className="ac-sub ac-entry-tags">{row.entryTags}</span> : null}
                    </td>
                    <td>{row.subscription ? <Chip tone={row.subscription === 'active' ? 'ok' : row.subscription === 'ended' ? 'none' : 'warn'}>{SUBSCRIPTION[row.subscription] ?? row.subscription}</Chip> : <span className="ac-muted">-</span>}</td>
                </tr>;
            }) : <EmptyRow colSpan={10}>{current ? (data ? (filter.query || filter.result ? '조건에 맞는 조회가 없습니다.' : '아직 입력된 아이디가 없습니다.') : '표시할 수 없습니다.') : '불러오는 중…'}</EmptyRow>}</tbody>
        </table></div>
        {data && (filter.page > 1 || data.hasNext) ? <div className="ac-tools-bar" aria-label="페이지">
            <button className="ac-btn" type="button" disabled={filter.page === 1} onClick={() => setFilter({ ...filter, page: filter.page - 1 })}>이전</button>
            <span>{filter.page}페이지</span>
            <button className="ac-btn" type="button" disabled={!data.hasNext} onClick={() => setFilter({ ...filter, page: filter.page + 1 })}>다음</button>
        </div> : null}
        {screen ? <CherryLookupPreviewDrawer key={screen.id} lookup={screen} onClose={() => setScreen(null)} /> : null}
    </Card>;
}
