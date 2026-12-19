'use client';

import { Fragment, useEffect, useState } from 'react';
import type { loadCherryMembers, loadCherrySubscriptionHistory } from '@/lib/services/cherry/admin';
import { CherryMemberStats } from './cherry-member-stats';
import { Card, Chip, EmptyRow, ErrorNotice } from './console-ui';

type Members = Awaited<ReturnType<typeof loadCherryMembers>>;
type Subscriptions = Awaited<ReturnType<typeof loadCherrySubscriptionHistory>>;
const DATE = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: '2-digit', month: 'numeric', day: 'numeric' });
const DATE_TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'medium' });
const WON = new Intl.NumberFormat('ko-KR');
const STATUS: Record<string, string> = {
    preparing: '준비 중', active: '이용 중', paused: '멈춤', past_due: '결제 대기', ended: '종료',
};

function day(value: unknown): string {
    return typeof value === 'string' ? DATE.format(new Date(value)) : '-';
}
function phone(value: string | null): string {
    return value ? value.replace(/^\+8210(\d{4})(\d{4})$/, '010-$1-$2') : '-';
}

/** One page of records for the filter; `last` keeps the newest loaded answer while the next one is on its way. */
function useRecords<T>(view: 'members' | 'subscriptions', filter: { query: string; page: number; status?: string; plan?: string }) {
    const [state, setState] = useState<{ key: string; data: T | null; last: T | null } | null>(null);
    const key = new URLSearchParams({
        view, q: filter.query, page: String(filter.page),
        ...(filter.status ? { status: filter.status } : {}), ...(filter.plan ? { plan: filter.plan } : {}),
    }).toString();
    useEffect(() => {
        const controller = new AbortController();
        fetch(`/api/admin/cherry?${key}`, { cache: 'no-store', signal: controller.signal })
            .then(async response => {
                if (!response.ok) throw new Error('unavailable');
                return response.json() as Promise<T>;
            })
            .then(data => { if (!controller.signal.aborted) setState({ key, data, last: data }); })
            .catch(() => { if (!controller.signal.aborted) setState(previous => ({ key, data: null, last: previous?.last ?? null })); });
        return () => controller.abort();
    }, [key]);
    return { state: state?.key === key ? state : null, last: state?.last ?? null };
}

function Search({ label, placeholder, onSearch }: { label: string; placeholder: string; onSearch: (query: string) => void }) {
    const [value, setValue] = useState('');
    const [applied, setApplied] = useState('');
    const search = (query: string) => { setApplied(query); onSearch(query); };
    return <form className="ac-search" role="search" onSubmit={event => { event.preventDefault(); search(value.trim()); }}>
        <label htmlFor="cherry-record-search" className="ac-sr">{label}</label>
        <input id="cherry-record-search" type="search" autoComplete="off" maxLength={100} value={value} placeholder={placeholder} onChange={event => {
            setValue(event.target.value);
            // Emptying the box, by typing or its clear button, brings the whole list back without another submit.
            if (!event.target.value.trim() && applied) search('');
        }} />
        <button className="ac-btn" type="submit">검색</button>
    </form>;
}

function Pager({ page, hasNext, onPage }: { page: number; hasNext: boolean; onPage: (page: number) => void }) {
    if (page === 1 && !hasNext) return null;
    return <div className="ac-tools-bar" aria-label="페이지">
        <button className="ac-btn" type="button" disabled={page === 1} onClick={() => onPage(page - 1)}>이전</button>
        <span>{page}페이지</span>
        <button className="ac-btn" type="button" disabled={!hasNext} onClick={() => onPage(page + 1)}>다음</button>
    </div>;
}

function memberDetails(row: Members['rows'][number]) {
    const dateTime = (value: unknown) => typeof value === 'string' ? DATE_TIME.format(new Date(value)) : '-';
    const gender = row.gender === 'female' ? '여성' : row.gender === 'male' ? '남성' : row.gender;
    const subscription = row.subscription;
    return [
        ['유저 상태', row.withdrawn ? '탈퇴' : '가입'],
        ['이름', row.name ?? '-'],
        ['닉네임', row.nickname || '-'],
        ['로그인 수단', row.provider || '-'],
        ['성별', gender || '-'],
        ['출생연도', row.birthyear || '-'],
        ['이메일', row.email ?? '-'],
        ['휴대폰', phone(row.phone)],
        ['가입 경로', joinedVia(row)],
        // By phone only: a reservation linked another way (typed number, email) is not shown here.
        ['사전예약', row.reserved === null ? '확인 못 함' : row.reserved ? '예 (휴대폰 번호 일치)' : '아니요 (번호 불일치)'],
        ['변형·유입', row.arm ?? '-'],
        ['계정 가입 시각', dateTime(row.createdAt)],
        ['체리 처음 방문', dateTime(row.joinedAt)],
        ['체리 최근 방문', dateTime(row.lastSeenAt)],
        ['구독 상태', subscription ? STATUS[String(subscription.status)] ?? String(subscription.status) : '없음'],
        ...(subscription ? [
            ['등록 계정', subscription.target_username ? '@' + String(subscription.target_username) : '-'],
            ['구독 요금', typeof subscription.price_krw === 'number' ? WON.format(subscription.price_krw) + '원' : '-'],
            ['구독 등록 시각', dateTime(subscription.created_at)],
            ['현재 이용 기간 종료', dateTime(subscription.current_period_end)],
        ] : []),
    ];
}

/** The name under the email, with the Kakao nickname when it differs, so a search by either shows why the row is there. */
function memberNames(row: Members['rows'][number]): string | null {
    const nickname = row.nickname && row.nickname !== row.name ? row.nickname : null;
    return row.name && nickname ? `${row.name} (${nickname})` : row.name || nickname;
}

/** Signed up through Cherry, or an analyzer member who has paid for an analysis (refunded included) or never has. */
function joinedVia(row: Members['rows'][number]): string {
    if (row.signedUpViaCherry) return '체리로 가입';
    if (row.analyzerPaid === null) return '판독기 회원';
    return row.analyzerPaid ? '판독기 유료회원' : '판독기 무료회원';
}

/** People who signed in through Cherry. Those who only ever used Cherry are not in the analyzer's member list. */
export function CherryMembersView() {
    const [filter, setFilter] = useState({ query: '', page: 1 });
    const [open, setOpen] = useState<string | null>(null);
    const { state } = useRecords<Members>('members', filter);
    const data = state?.data;
    return <><CherryMemberStats /><Card title="체리 유저" description="체리에서 로그인한 유저입니다. 체리로 가입했고 판독기를 쓴 적이 없는 유저는 판독기 회원 목록과 통계에서 빠집니다.">
        <div className="ac-tools-bar">
            <span role="status">{data ? `${filter.query ? '검색 결과' : '전체'} ${data.count}명` : ''}</span>
            <Search label="체리 유저 검색" placeholder="이름, 이메일 또는 휴대폰 번호" onSearch={query => { setOpen(null); setFilter({ query, page: 1 }); }} />
        </div>
        {state && !data ? <ErrorNotice message="체리 유저를 불러오지 못했습니다." /> : null}
        <div className="ac-table-box"><table className="ac-table" aria-label="체리 유저">
            <thead><tr>{['유저', '휴대폰', '가입 경로', '변형·유입', '처음 방문', '최근 방문', '구독'].map(name => <th key={name} scope="col">{name}</th>)}<th scope="col"><span className="ac-sr">상세 보기</span></th></tr></thead>
            <tbody>{data?.rows.length ? data.rows.map(row => {
                const expanded = open === row.userId;
                const panelId = `cherry-member-${row.userId}`;
                return <Fragment key={row.userId}>
                    <tr>
                        <td><b>{row.email ?? (row.withdrawn ? '탈퇴한 회원' : '-')}</b>{row.withdrawn ? <> <Chip tone="none">탈퇴</Chip></> : null}{row.reserved ? <> <Chip tone="restricted">사전예약자</Chip></> : null}{memberNames(row) ? <><br />{memberNames(row)}</> : null}</td>
                        <td className="ac-tabular">{phone(row.phone)}</td>
                        <td>{joinedVia(row)}</td>
                        <td>{row.arm ?? '-'}</td><td>{day(row.joinedAt)}</td><td>{day(row.lastSeenAt)}</td>
                        <td>{row.subscription ? <><Chip tone={row.subscription.status === 'active' ? 'ok' : row.subscription.status === 'ended' ? 'none' : 'warn'}>{STATUS[String(row.subscription.status)] ?? String(row.subscription.status)}</Chip> @{String(row.subscription.target_username)}</> : '없음'}</td>
                        <td><button type="button" className="ac-btn ac-btn--sm" aria-expanded={expanded} aria-controls={expanded ? panelId : undefined} onClick={() => setOpen(expanded ? null : row.userId)}>{expanded ? '접기' : '상세 보기'}</button></td>
                    </tr>
                    {expanded ? <tr id={panelId}><td colSpan={8} className="ac-ledger-cell">
                        <dl className="ac-user-fields">
                            {memberDetails(row).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
                        </dl>
                    </td></tr> : null}
                </Fragment>;
            }) : <EmptyRow colSpan={8}>{state ? (data ? (filter.query ? '검색과 맞는 유저가 없습니다.' : '체리 유저가 없습니다.') : '표시할 수 없습니다.') : '불러오는 중…'}</EmptyRow>}</tbody>
        </table></div>
        <Pager page={filter.page} hasNext={Boolean(data?.hasNext)} onPage={page => { setOpen(null); setFilter({ ...filter, page }); }} />
    </Card></>;
}

type SubscriptionState = keyof Subscriptions['states']['counts'];
const SUBSCRIPTION_STATES: Record<SubscriptionState, string> = {
    preparing: '준비 중', active: '이용 중', canceling: '해지 예약', paused: '멈춤', past_due: '결제 대기', ended: '종료',
};

/** Every paid subscription with its payments, so payments can be read by ad arm and channel. */
export function CherrySubscriptionsView() {
    const [filter, setFilter] = useState<{ query: string; status: SubscriptionState | ''; plan: string; page: number }>({ query: '', status: '', plan: '', page: 1 });
    const { state, last } = useRecords<Subscriptions>('subscriptions', filter);
    const data = state?.data;
    const counts = data?.counted ? data : null;
    const filtered = Boolean(filter.query || filter.status || filter.plan);
    // The filters do not touch this card, so it keeps its rows, and its height above the list, while they load.
    const byArm = last?.byArm;
    return <><Card title="변형·유입 경로별 결제" description="광고 변형(v=)이나 유입 경로가 있으면 그 값, 없으면 사전 예약 때 남은 값입니다. 신규는 첫 결제 수, 순매출은 환불을 뺀 금액입니다.">
        <div className="ac-table-box"><table className="ac-table" aria-label="변형·유입 경로별 결제">
            <thead><tr>{['변형·유입', '기준', '신규', '결제', '순매출'].map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
            <tbody>{byArm?.length ? byArm.map(row => <tr key={`${row.arm}-${row.basis}`}>
                <td><b>{row.arm}</b></td><td>{row.basis}</td><td className="ac-tabular">{row.members}</td>
                <td className="ac-tabular">{row.payments}</td><td className="ac-tabular">{WON.format(row.netKrw)}원</td>
            </tr>) : <EmptyRow colSpan={5}>{byArm ? '아직 결제가 없습니다.' : state || last ? '표시할 수 없습니다.' : '불러오는 중…'}</EmptyRow>}</tbody>
        </table></div>
    </Card>
    <Card title="구독 기록" description="결제를 마친 구독과 회차별 결제입니다. 결제 화면까지만 가고 결제하지 않은 신청은 넣지 않습니다. 변형·유입은 결제 당시 방문 값이고, 없으면 사전 예약 때 남은 값입니다.">
        <div className="ac-tools-bar">
            <span role="status">{data ? `${filtered ? '조건에 맞는 구독' : '전체'} ${data.count}건` : ''}</span>
            <label className="ac-field ac-field--inline">상태
                <select value={filter.status} onChange={event => setFilter({ ...filter, status: event.target.value as SubscriptionState | '', page: 1 })}>
                    <option value="">전체{counts ? ` (${counts.states.total})` : ''}</option>
                    {(Object.keys(SUBSCRIPTION_STATES) as SubscriptionState[]).map(value => <option key={value} value={value}>
                        {SUBSCRIPTION_STATES[value]}{counts ? ` (${counts.states.counts[value]})` : ''}
                    </option>)}
                </select>
            </label>
            <label className="ac-field ac-field--inline">요금제
                <select value={filter.plan} onChange={event => setFilter({ ...filter, plan: event.target.value, page: 1 })}>
                    <option value="">전체{counts ? ` (${counts.plans.total})` : ''}</option>
                    {(data ?? last)?.plans.options.map(option => <option key={option.code} value={option.code}>
                        {option.name}{counts ? ` (${option.count})` : ''}
                    </option>)}
                </select>
            </label>
            <Search label="구독 검색" placeholder="이름, 이메일 또는 휴대폰 번호" onSearch={query => setFilter({ ...filter, query, page: 1 })} />
        </div>
        {state && !data ? <ErrorNotice message="구독 기록을 불러오지 못했습니다." /> : null}
        <div className="ac-table-box"><table className="ac-table" aria-label="구독 기록">
            <thead><tr>{['시작', '이름', '연락처', '등록 계정', '상태', '요금', '변형·유입', '결제', '이용 종료'].map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
            <tbody>{data?.rows.length ? data.rows.map(row => <tr key={String(row.id)}>
                <td>{day(row.first_paid_at ?? row.created_at)}</td>
                <td><b>{row.name || row.nickname || '-'}</b>{row.withdrawn ? <> <Chip tone="none">탈퇴</Chip></> : null}<span className="ac-sub">닉네임 {row.nickname || '-'}</span></td>
                <td>{row.email ?? '-'}<br /><span className="ac-tabular">{phone(row.phone)}</span></td>
                <td>@{String(row.target_username)}{row.status === 'awaiting_payment' ? null : <><br /><a className="ac-link" href={`/cherry/reports/${String(row.id)}`} target="_blank" rel="noopener noreferrer">맞팔 리포트 보기</a></>}</td>
                <td><Chip tone={row.status === 'active' ? 'ok' : row.status === 'ended' ? 'none' : 'warn'}>{STATUS[String(row.status)] ?? String(row.status)}</Chip>{row.status_reason ? ` ${row.status_reason === 'account_deleted' ? '회원 탈퇴' : row.status_reason}` : ''}{row.cancel_at_period_end && row.status !== 'ended' && row.payment_provider !== 'grant' ? ' 해지 예약' : ''}</td>
                <td className="ac-tabular">{row.payment_provider === 'grant' ? '무료' : `${WON.format(Number(row.price_krw))}원 (${String(row.payment_provider)})`}{row.plan_name ? <span className="ac-sub">{row.plan_name}</span> : null}</td>
                <td>{row.variant ? `v=${String(row.variant)}` : row.source ? `utm=${String(row.source)}` : '-'}{row.attribution === 'reservation' ? ' (사전 예약)' : ''}</td>
                <td className="ac-tabular">{row.payments.length === 0 ? '-' : row.payments.map(payment =>
                    <div key={payment.cycle}>{payment.cycle}회 {WON.format(payment.amount_krw)}원 {day(payment.paid_at)}{payment.refunded_krw > 0 ? ` 환불 ${WON.format(payment.refunded_krw)}원` : ''}</div>)}</td>
                <td>{day(row.ended_at ?? row.current_period_end)}</td>
            </tr>) : <EmptyRow colSpan={9}>{state ? (data ? (filtered ? '조건에 맞는 구독이 없습니다.' : '구독 기록이 없습니다.') : '표시할 수 없습니다.') : '불러오는 중…'}</EmptyRow>}</tbody>
        </table></div>
        <Pager page={filter.page} hasNext={Boolean(data?.hasNext)} onPage={page => setFilter({ ...filter, page })} />
    </Card></>;
}
