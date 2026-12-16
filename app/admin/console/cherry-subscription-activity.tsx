'use client';

import { useEffect, useState } from 'react';
import type {
    CherryActivityCheck, CherryActivityNotice, CherryActivityReport, CherrySubscriptionActivity,
} from '@/lib/services/cherry/admin-activity';
import { CHERRY_NOTICE_KINDS } from './cherry-manual-notices';
import type { ChipTone } from './console-data';
import { Chip, ErrorNotice, Loading } from './console-ui';

const DAY = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', weekday: 'short' });
const TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false });
const DAY_KEY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' });
const WON = new Intl.NumberFormat('ko-KR');
const DIRECTIONS: Record<string, string> = { followers: '팔로워', following: '팔로잉' };

function time(value: string | null): string {
    return value ? TIME.format(new Date(value)) : '-';
}
function usd(value: number): string {
    return value === 0 ? '$0' : value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}
function count(value: number | null): string {
    return value === null ? '-' : WON.format(value);
}

/** What a check did, in the words an operator checks it by. */
function checkState(check: CherryActivityCheck): { label: string; tone: ChipTone } {
    if (check.status === 'succeeded') return { label: '성공', tone: 'ok' };
    if (check.status === 'failed') return { label: '실패', tone: 'block' };
    if (check.status === 'running') return { label: '수집 중', tone: 'info' };
    return { label: check.attempts > 0 ? `다시 기다림 (${check.attempts}번 시도)` : '대기', tone: 'warn' };
}

function checkReading(check: CherryActivityCheck): string {
    if (check.status !== 'succeeded') return check.errorCode ? check.errorCode : '';
    if (check.read.length > 0) return `${check.read.map(direction => DIRECTIONS[direction] ?? direction).join('·')} 목록 ${WON.format(check.items)}명 읽음`;
    if (check.paced.length > 0) return `수 변화 있음 · 월 수집 한도로 ${check.paced.map(direction => DIRECTIONS[direction] ?? direction).join('·')} 목록은 다음으로 미룸`;
    if (check.moved.length > 0) return '수 변화 있음 · 새 맞팔이 생길 수 없는 변화라 목록 안 읽음';
    return '팔로워·팔로잉 수 그대로 · 목록 안 읽음';
}

/** Where a notice stands for the member: delivered, on the way, or back with the operator. */
export function cherryNoticeDelivery(notice: Pick<CherryActivityNotice, 'status' | 'channel' | 'deliveryCheckedAt' | 'errorCode'>): { label: string; tone: ChipTone } {
    switch (notice.status) {
        case 'sent':
            if (notice.channel === 'alimtalk') return notice.deliveryCheckedAt ? { label: '알림톡 도착', tone: 'ok' } : { label: '알림톡 도착 확인 중', tone: 'info' };
            if (notice.channel === 'sms') return { label: '문자 직접 보냄', tone: 'ok' };
            return { label: '이메일 보냄', tone: 'ok' };
        case 'queued': case 'sending': return { label: '보낼 예정', tone: 'info' };
        case 'manual': return { label: notice.errorCode?.startsWith('kakao_') ? '알림톡 실패 · 문자 필요' : '문자로 보낼 일', tone: 'warn' };
        case 'unconfirmed': return { label: '결과 모름', tone: 'warn' };
        case 'failed': return { label: '실패', tone: 'block' };
        case 'blocked': return { label: '신고로 멈춤', tone: 'restricted' };
        case 'canceled': return { label: notice.errorCode === 'replaced' ? '새 리포트로 바뀜' : notice.errorCode === 'operator_skipped' ? '보내지 않음' : '취소', tone: 'none' };
        default: return { label: notice.status, tone: 'none' };
    }
}

type Entry =
    | { type: 'check'; at: string; check: CherryActivityCheck }
    | { type: 'report'; at: string; report: CherryActivityReport }
    | { type: 'notice'; at: string; notice: CherryActivityNotice };

/** Newest day first; inside a day the order things happened: collection, report, notice. */
export function cherryActivityDays(activity: CherrySubscriptionActivity): { key: string; label: string; entries: Entry[] }[] {
    const entries: Entry[] = [
        ...activity.checks.map(check => ({ type: 'check' as const, at: check.finishedAt ?? check.createdAt, check })),
        ...activity.reports.map(report => ({ type: 'report' as const, at: report.readyAt ?? report.createdAt, report })),
        ...activity.notices.map(notice => ({ type: 'notice' as const, at: notice.sentAt ?? notice.sendAfter, notice })),
    ];
    const days = new Map<string, Entry[]>();
    for (const entry of entries) {
        const key = DAY_KEY.format(new Date(entry.at));
        days.set(key, [...(days.get(key) ?? []), entry]);
    }
    return [...days.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([key, list]) => ({
        key, label: DAY.format(new Date(`${key}T12:00:00+09:00`)),
        entries: list.sort((a, b) => a.at.localeCompare(b.at)),
    }));
}

function Summary({ activity }: { activity: CherrySubscriptionActivity }) {
    const checks = activity.checks;
    const failed = checks.filter(check => check.status === 'failed').length;
    const readLists = checks.filter(check => check.read.length > 0).length;
    const mutuals = activity.reports.reduce((sum, report) => sum + report.newCount, 0);
    const sent = activity.notices.filter(notice => notice.status === 'sent').length;
    const waiting = activity.notices.filter(notice => ['queued', 'sending', 'manual', 'unconfirmed'].includes(notice.status)).length;
    const spend = checks.reduce((sum, check) => sum + check.costUsd, 0) + activity.reports.reduce((sum, report) => sum + report.costUsd, 0);
    const items: [string, string, string?][] = [
        ['수집', `${checks.length}회`, failed > 0 ? `실패 ${failed}` : undefined],
        ['목록 읽음', `${readLists}회`],
        ['새 맞팔', `${WON.format(mutuals)}명`, `리포트 ${activity.reports.length}건`],
        ['알림', `${sent}건 보냄`, waiting > 0 ? `처리 대기 ${waiting}` : undefined],
        ['수집 비용', usd(spend)],
    ];
    return <dl className="ac-cact-sum">
        {items.map(([label, value, note]) => <div key={label}><dt>{label}</dt><dd>{value}{note ? <small>{note}</small> : null}</dd></div>)}
    </dl>;
}

function CheckEntry({ check }: { check: CherryActivityCheck }) {
    const state = checkState(check);
    return <li className="ac-cact-row is-check">
        <span className="ac-cact-time">{time(check.finishedAt ?? check.createdAt)}</span>
        <span className="ac-cact-kind">{check.kind === 'baseline' ? '첫 목록' : '매일 확인'}</span>
        <div className="ac-cact-main">
            <p><Chip tone={state.tone}>{state.label}</Chip> <span className="ac-cact-reading">{checkReading(check)}</span></p>
            <p className="ac-cact-dim">팔로워 {count(check.followers)} · 팔로잉 {count(check.following)}
                {check.newCount !== null && check.status === 'succeeded' ? ` · 새 맞팔 ${check.newCount}명` : ''}
                {check.supplement ? ` · 보충 ${check.supplement}명` : ''}
                {` · Apify ${check.runs}회 ${usd(check.costUsd)}`}</p>
        </div>
    </li>;
}

function ReportEntry({ report }: { report: CherryActivityReport }) {
    return <li className="ac-cact-row is-report">
        <span className="ac-cact-time">{time(report.readyAt ?? report.createdAt)}</span>
        <span className="ac-cact-kind">새 맞팔 리포트</span>
        <div className="ac-cact-main">
            <p><b>새 맞팔 {WON.format(report.newCount)}명</b>{report.status === 'building' ? <> <Chip tone="info">만드는 중</Chip></> : null}
                {' '}<a className="ac-link" href={`/cherry/reports/${report.id}`} target="_blank" rel="noopener noreferrer">리포트 열기</a>
                {report.costUsd > 0 ? <span className="ac-cact-dim"> · 상세 수집 {usd(report.costUsd)}</span> : null}</p>
            {report.accounts.length > 0 ? <ul className="ac-cact-accounts">
                {report.accounts.map(account => <li key={account.username}>
                    <a href={`https://www.instagram.com/${encodeURIComponent(account.username)}/`} target="_blank" rel="noopener noreferrer">@{account.username}</a>
                    {account.fullName ? <span>{account.fullName}</span> : null}
                    {account.isPrivate ? <em>비공개</em> : null}{account.supplement ? <em>보충</em> : null}
                </li>)}
                {report.more > 0 ? <li className="ac-cact-more">외 {WON.format(report.more)}명</li> : null}
            </ul> : null}
        </div>
    </li>;
}

function NoticeEntry({ notice }: { notice: CherryActivityNotice }) {
    const delivery = cherryNoticeDelivery(notice);
    const channel = notice.channel === 'alimtalk' ? '알림톡' : notice.channel === 'sms' ? '문자' : notice.channel === 'email' ? '이메일' : null;
    const rebuiltSplit = notice.textSource === 'rebuilt' && notice.kind === 'baseline_ready';
    return <li className="ac-cact-row is-notice">
        <span className="ac-cact-time">{time(notice.sentAt ?? notice.sendAfter)}</span>
        <span className="ac-cact-kind">{CHERRY_NOTICE_KINDS[notice.kind] ?? notice.kind}</span>
        <div className="ac-cact-main">
            <p><Chip tone={delivery.tone}>{delivery.label}</Chip>
                <span className="ac-cact-dim">{channel ? ` ${channel}` : ''}{notice.sentAt ? ` · ${time(notice.sentAt)} 발송` : ` · ${time(notice.sendAfter)}부터 보냄`}
                    {notice.deliveryCheckedAt ? ` · ${time(notice.deliveryCheckedAt)} 도착 확인` : ''}
                    {notice.errorCode && notice.status !== 'sent' ? ` · ${notice.errorCode}` : ''}</span></p>
            {notice.text ? <figure className={`ac-cact-msg${notice.channel === 'alimtalk' ? ' is-kakao' : ''}`}>
                <figcaption>{notice.channel === 'alimtalk' ? '알림톡' : '메시지'}{notice.textSource === 'rebuilt' ? <span title="문구 저장 전에 보낸 알림이라, 같은 템플릿과 저장된 값으로 다시 만들었어요.">다시 만든 문구</span> : notice.textSource === 'sent' ? <span title="보낼 때 저장한 문구예요.">보낸 그대로</span> : null}</figcaption>
                <p>{notice.text}</p>
                {notice.button ? <a className="ac-cact-msg-btn" href={notice.button.link} target="_blank" rel="noopener noreferrer">{notice.button.label}</a> : null}
            </figure> : <p className="ac-cact-dim">문구를 다시 만들 수 없어요 (구독 정보나 리포트가 지워졌어요).</p>}
            {rebuiltSplit ? <p className="ac-cact-dim">공개·비공개 수는 오늘 목록으로 다시 셌어요.{notice.queuedMutuals !== null ? ` 보낼 때 저장된 맞팔은 ${WON.format(notice.queuedMutuals)}명이에요.` : ''}</p> : null}
        </div>
    </li>;
}

/** One live subscription's collection, reports and notices of the last weeks, read when the operator opens it. */
export function CherrySubscriptionActivityPanel({ subscriptionId, reloadKey }: { subscriptionId: string; reloadKey?: unknown }) {
    const [state, setState] = useState<{ key: string; data: CherrySubscriptionActivity | null } | null>(null);
    const [attempt, setAttempt] = useState(0);
    const key = `${subscriptionId}|${attempt}`;
    useEffect(() => {
        const controller = new AbortController();
        fetch(`/api/admin/cherry?${new URLSearchParams({ view: 'activity', id: subscriptionId })}`, { cache: 'no-store', signal: controller.signal })
            .then(async response => {
                if (!response.ok) throw new Error('unavailable');
                return response.json() as Promise<CherrySubscriptionActivity>;
            })
            .then(data => { if (!controller.signal.aborted) setState({ key, data }); })
            .catch(() => { if (!controller.signal.aborted) setState({ key, data: null }); });
        return () => controller.abort();
    }, [key, subscriptionId, reloadKey]);
    const current = state?.key === key ? state : null;
    if (!current) return <Loading label="수집·알림 기록을 불러오는 중…" />;
    if (!current.data) return <ErrorNotice message="수집·알림 기록을 불러오지 못했습니다." onRetry={() => setAttempt(value => value + 1)} />;
    const activity = current.data;
    const days = cherryActivityDays(activity);
    return <div className="ac-cact">
        <div className="ac-cact-head">
            <Summary activity={activity} />
            <p className="ac-cact-dim">최근 {Math.round((Date.parse(activity.loadedAt) - Date.parse(activity.since)) / 86_400_000)}일 ·{' '}
                <a className="ac-link" href={`/cherry/reports/${activity.subscriptionId}`} target="_blank" rel="noopener noreferrer">회원이 보는 맞팔 리포트</a></p>
        </div>
        {days.length === 0 ? <p className="ac-cact-dim ac-cact-empty">아직 수집이나 알림이 없어요.</p> : <ol className="ac-cact-days">
            {days.map(day => <li key={day.key}>
                <h4>{day.label}</h4>
                <ol>{day.entries.map(entry => entry.type === 'check' ? <CheckEntry key={`c-${entry.check.id}`} check={entry.check} />
                    : entry.type === 'report' ? <ReportEntry key={`r-${entry.report.id}`} report={entry.report} />
                    : <NoticeEntry key={`n-${entry.notice.id}`} notice={entry.notice} />)}</ol>
            </li>)}
        </ol>}
    </div>;
}
