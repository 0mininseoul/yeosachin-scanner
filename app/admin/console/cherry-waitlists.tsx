'use client';

import { useEffect, useState } from 'react';
import type { CherryWaitlist, CherryWaitlistRow, loadCherrySupportWaitlists } from '@/lib/services/cherry/admin-waitlists';
import { cherryDashedPhone } from './cherry-manual-notices';
import { CherryListCard, cherryListMatches } from './cherry-list-card';
import { Chip, EmptyRow, ErrorNotice } from './console-ui';

type Waitlists = Awaited<ReturnType<typeof loadCherrySupportWaitlists>>;

const DATE_TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const MONTH_DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit' });
const COUNT = new Intl.NumberFormat('ko-KR');
const NUMBER_COLUMNS = new Set(['팔로워', '팔로잉', '합계', '걸린 한도']);

/** 'MM/DD' in KST once the member was told, else still waiting. */
export function cherryWaitlistNotice(notifiedAt: string | null): string {
    return notifiedAt ? `알림 보냄 ${MONTH_DAY.format(new Date(notifiedAt))}` : '대기';
}

function people(value: number | null): string {
    return value === null ? '-' : COUNT.format(value);
}

/** Reads both lists again whenever the service overview reloads. */
function useCherryWaitlists(reloadKey: unknown) {
    const [state, setState] = useState<{ data: Waitlists | null; failed: boolean }>({ data: null, failed: false });
    const [retries, setRetries] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        fetch('/api/admin/cherry?view=waitlists', { cache: 'no-store', signal: controller.signal })
            .then(async response => {
                if (!response.ok) throw new Error('unavailable');
                return response.json() as Promise<Waitlists>;
            })
            .then(data => { if (!controller.signal.aborted) setState({ data, failed: false }); })
            // A failed reload keeps the last lists on screen under the error.
            .catch(() => { if (!controller.signal.aborted) setState(previous => ({ data: previous.data, failed: true })); });
        return () => controller.abort();
    }, [reloadKey, retries]);
    return { ...state, retry: () => setRetries(value => value + 1) };
}

function Member({ member }: { member: CherryWaitlistRow['member'] }) {
    if (!member) return <span className="ac-muted">-</span>;
    return <>
        <b className="ac-strong">{member.name || member.email}</b>
        <span className="ac-sub">{member.name ? <>{member.email}{member.phone ? ' · ' : ''}</> : null}
            {member.phone ? <a className="ac-link ac-tabular" href={`sms:${member.phone}`}>{cherryDashedPhone(member.phone)}</a> : null}</span>
    </>;
}

function WaitlistCard({ id, title, description, list, tooLarge, maxRelationships, cap, failed, retry }: {
    id: string; title: string; description: string; list: CherryWaitlist | null; tooLarge: boolean; maxRelationships: number | null;
    cap: number; failed: boolean; retry: () => void;
}) {
    const columns = ['신청 시각', '등록하려던 계정', '회원', '팔로워', '팔로잉', '합계',
        ...(tooLarge ? ['걸린 한도', `지금 한도${maxRelationships === null ? '' : ` ${COUNT.format(maxRelationships)}명`}`] : []), '알림'];
    const [query, setQuery] = useState('');
    const fits = list?.rows.filter(row => row.fitsNow && !row.notifiedAt && !row.withdrawn).length ?? 0;
    const summary = list ? [
        `알림 대기 ${COUNT.format(list.waiting)}명`,
        tooLarge ? `그중 지금 등록 가능 ${COUNT.format(fits)}명` : null,
        list.count > list.rows.length ? `최근 ${COUNT.format(cap)}건만 보여요` : null,
    ].filter(Boolean).join(' · ') : '';
    const rows = list?.rows.filter(row => cherryListMatches(query, [row.member?.name, row.member?.email, row.username])) ?? [];
    return <CherryListCard id={id} title={title} count={list ? COUNT.format(list.count) : '-'} shown={list ? rows.length : null}
        description={description} summary={summary ? `${summary}.` : undefined} query={query} onQuery={setQuery}
        notice={<ErrorNotice message={failed ? `${title} 명단을 불러오지 못했습니다.` : null} onRetry={retry} />}>
        <div className="ac-table-box"><table className="ac-table" aria-label={title}>
            <thead><tr>{columns.map(name => <th scope="col" key={name} className={NUMBER_COLUMNS.has(name) ? 'ac-num' : undefined}>{name}</th>)}</tr></thead>
            <tbody>{!list ? <EmptyRow colSpan={columns.length}>{failed ? '표시할 수 없습니다.' : '불러오는 중…'}</EmptyRow>
                : list.rows.length === 0 ? <EmptyRow colSpan={columns.length}>아직 신청이 없어요.</EmptyRow>
                : rows.length === 0 ? <EmptyRow colSpan={columns.length}>{list.count > list.rows.length ? `최근 ${COUNT.format(list.rows.length)}건 안에 ` : ''}&apos;{query.trim()}&apos;에 맞는 신청이 없어요.</EmptyRow>
                : rows.map(row => <tr key={row.id}>
                    <td className="ac-tabular"><time dateTime={row.createdAt}>{DATE_TIME.format(new Date(row.createdAt))}</time></td>
                    <td><a className="ac-strong ac-lookup-handle" href={`https://www.instagram.com/${encodeURIComponent(row.username)}/`} target="_blank" rel="noreferrer noopener">@{row.username}</a></td>
                    <td><Member member={row.member} /></td>
                    <td className="ac-num">{people(row.followers)}</td>
                    <td className="ac-num">{people(row.following)}</td>
                    <td className="ac-num">{people(row.total)}</td>
                    {tooLarge ? <>
                        <td className="ac-num">{row.limit === null ? '-' : `${COUNT.format(row.limit)}명`}</td>
                        <td>{row.fitsNow ? <Chip tone="ok">지금 등록 가능</Chip>
                            : <span className="ac-muted">{row.total === null ? '수 모름' : '아직 초과'}</span>}</td>
                    </> : null}
                    <td>{row.withdrawn ? <Chip tone="none">탈퇴</Chip> : row.notifiedAt ? <Chip tone="none">{cherryWaitlistNotice(row.notifiedAt)}</Chip>
                        : <Chip tone="warn">{cherryWaitlistNotice(null)}</Chip>}</td>
                </tr>)}</tbody>
        </table></div>
    </CherryListCard>;
}

/** The 서비스 운영 view's bottom cards: who asked to hear when a private or too-large account can be registered. */
export function CherryWaitlistCards({ reloadKey }: { reloadKey: unknown }) {
    const { data, failed, retry } = useCherryWaitlists(reloadKey);
    const max = data?.maxRelationships ?? null;
    return <>
        <WaitlistCard id="ac-ops-wait-private" title="비공개 계정 지원 알림 신청" list={data?.private ?? null} tooLarge={false}
            maxRelationships={max} cap={data?.limit ?? 0} failed={failed} retry={retry}
            description="비공개 계정이라 등록하지 못한 회원이 결과 화면에서 알림을 신청한 명단이에요. 팔로워·팔로잉은 신청 당시 조회한 수예요. 여기서는 보기만 해요." />
        <WaitlistCard id="ac-ops-wait-too-large" title="팔로워·팔로잉 한도 상향 알림 신청" list={data?.tooLarge ?? null} tooLarge
            maxRelationships={max} cap={data?.limit ?? 0} failed={failed} retry={retry}
            description={`팔로워·팔로잉 합계가 등록 한도를 넘어 등록하지 못한 회원의 명단이에요. 신청 당시 합계가 지금 한도${max === null ? '' : `(${COUNT.format(max)}명)`} 이하면 '지금 등록 가능'으로 표시해요. 여기서는 보기만 해요.`} />
    </>;
}
