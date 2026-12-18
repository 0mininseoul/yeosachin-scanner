'use client';

import { Fragment, useState } from 'react';
import type { CherryLoginRead } from '@/lib/services/cherry/admin-login-reads';
import type { CherryAdminAction } from '@/lib/services/cherry/admin';
import type { CherryLoggedInReadOutcome, CherryLoggedInReadSummary } from '@/lib/services/cherry/logged-in-read';
import { cherryLoggedInReadScript } from '@/lib/services/cherry/logged-in-read-script';

const DATE_TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const NUMBER = new Intl.NumberFormat('ko-KR');
const DIRECTION = { followers: '팔로워', following: '팔로잉' } as const;
/** Why a read was not taken, in the operator's words. */
export const CHERRY_LOGGED_IN_READ_REFUSALS: Record<string, string> = {
    invalid_read: '붙여 넣은 내용을 읽지 못했어요. 읽기 코드가 복사한 결과를 그대로 붙여 넣어 주세요.',
    not_live: '첫 목록 대기나 이용 중인 구독이 아니에요.',
    wrong_target: '다른 계정을 읽은 결과예요. 이 구독의 읽기 코드를 다시 복사해 실행해 주세요.',
    target_private: '대상 계정이 비공개예요.',
    target_stopped: '등록 막기나 신고로 멈춘 계정이에요.',
    too_large: '팔로워와 팔로잉이 합쳐 2,500명을 넘어 체리가 확인하지 않는 계정이에요.',
    busy: '다른 확인이 진행 중이에요. 끝난 뒤 다시 해 주세요.',
    not_waiting: '저장할 실패한 확인이 없어요. 새로고침해 주세요.',
    stale_read: '6시간 넘게 지났거나 마지막 확인보다 먼저 읽은 결과예요. 다시 읽어 주세요.',
    too_short: '목록이 90%보다 적게 읽혔어요. 잠시 뒤 다시 읽어 주세요.',
};

function when(value: string | null): string {
    return value ? DATE_TIME.format(new Date(value)) : '-';
}
function count(value: number | null): string {
    return value === null ? '-' : NUMBER.format(value);
}
function percent(read: number, total: number): string {
    return total === 0 ? '100%' : `${(Math.floor((read / total) * 1000) / 10).toFixed(1)}%`;
}

/** What saving the previewed read does, said before the operator confirms. */
export function cherryLoggedInReadEffect(summary: CherryLoggedInReadSummary): string {
    if (summary.kind === 'baseline') return `첫 목록으로 저장하면 이용이 시작되고 회원에게 첫 목록 준비 알림이 나가요. 맞팔 ${NUMBER.format(summary.mutuals)}명.`;
    return summary.newMutuals > 0
        ? `확인된 새 맞팔 ${NUMBER.format(summary.newMutuals)}명은 평소 매일 확인처럼 회원에게 알림과 리포트가 나가요. 새로 생겼는지 확실하지 않은 맞팔은 알림 없이 보충으로 저장돼요.`
        : '확인된 새 맞팔은 없어요. 목록만 오늘 것으로 바뀌고, 확실하지 않은 맞팔은 알림 없이 보충으로 저장돼요.';
}

function Saver({ read, reload }: { read: CherryLoginRead; reload: () => void }) {
    const [text, setText] = useState('');
    const [copied, setCopied] = useState(false);
    const [working, setWorking] = useState(false);
    const [preview, setPreview] = useState<CherryLoggedInReadSummary | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const copyScript = async () => {
        try {
            await navigator.clipboard.writeText(cherryLoggedInReadScript({ id: read.targetId, username: read.target }));
            setCopied(true);
        } catch {
            setMessage('읽기 코드를 복사하지 못했어요.');
        }
    };
    const send = async (save: boolean) => {
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            setMessage(CHERRY_LOGGED_IN_READ_REFUSALS.invalid_read);
            return;
        }
        setWorking(true);
        setMessage(null);
        try {
            const response = await fetch('/api/admin/cherry/logged-in-read', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
                body: JSON.stringify({ subscriptionId: read.subscriptionId, save, read: parsed }),
            });
            const body = await response.json().catch(() => null) as (CherryLoggedInReadOutcome & { error?: string }) | null;
            if (body && 'summary' in body) {
                if (body.outcome === 'saved') {
                    setMessage('저장했어요.');
                    reload();
                } else setPreview(body.summary);
                return;
            }
            setPreview(null);
            setMessage(CHERRY_LOGGED_IN_READ_REFUSALS[body?.outcome ?? ''] ?? (response.status === 413 ? '결과가 너무 커요.' : '저장하지 못했어요. 잠시 뒤 다시 해 주세요.'));
        } catch {
            setMessage('서버에 닿지 못했어요. 다시 해 주세요.');
        } finally {
            setWorking(false);
        }
    };
    const save = () => {
        if (preview && window.confirm(`${cherryLoggedInReadEffect(preview)}\n저장할까요?`)) void send(true);
    };
    return <div className="ac-login-read">
        <ol>
            <li>
                <p><b>1. 읽기 코드 복사</b> 체리 수집용 인스타그램 계정으로 로그인한 Chrome에서 instagram.com을 열고, 개발자 도구 콘솔(⌥⌘J)에 붙여 넣어 실행해요.
                    처음이면 콘솔에 <code>allow pasting</code>을 먼저 입력해요. 다 읽으면 결과가 클립보드에 복사돼요(수백 명이면 몇 분 걸려요).</p>
                <button type="button" className="ac-btn ac-btn--sm" onClick={() => void copyScript()}>{copied ? '복사했어요' : '읽기 코드 복사'}</button>
            </li>
            <li>
                <p><b>2. 결과 붙여 넣기</b> 미리보기로 무엇이 바뀌는지 먼저 봐요.</p>
                <textarea className="ac-login-read-paste" aria-label={`@${read.target} 읽기 결과`} rows={3} spellCheck={false} value={text}
                    placeholder='{"kind":"cherry_logged_in_read", …}' onChange={event => { setText(event.target.value); setPreview(null); setMessage(null); }} />
                <button type="button" className="ac-btn ac-btn--sm" disabled={working || !text.trim()} onClick={() => void send(false)}>미리보기</button>
            </li>
        </ol>
        {preview ? <div className="ac-login-read-preview" role="status">
            <p>{preview.lists.map(list => <Fragment key={list.direction}>{list.direction === 'following' ? ' · ' : null}
                {DIRECTION[list.direction]} <b className="ac-tabular">{count(list.read)}/{count(list.count)}</b> ({percent(list.read, list.count)})</Fragment>)}
                {' · '}맞팔 <b className="ac-tabular">{count(preview.mutuals)}</b>명{preview.supplements > 0 ? ` · 보충 ${count(preview.supplements)}명` : ''}</p>
            <p>{cherryLoggedInReadEffect(preview)}</p>
            <button type="button" className="ac-btn ac-btn--sm ac-btn--primary" disabled={working} onClick={save}>저장</button>
        </div> : null}
        {message ? <p className="ac-login-read-msg" role="alert">{message}</p> : null}
    </div>;
}

/** 처리할 일 › 로그인 수집 필요: one row per subscription, each with its signed-in read and save. */
export function CherryLoginReadRows({ reads, busy, act, reload }: {
    reads: readonly CherryLoginRead[]; busy: boolean; act: (action: CherryAdminAction, confirmText?: string) => Promise<void>; reload: () => void;
}) {
    const [open, setOpen] = useState<string | null>(null);
    return <>{reads.map(read => <li key={read.subscriptionId} className="ac-ops-row">
        <div className="ac-ops-meta"><b><a href={`https://www.instagram.com/${encodeURIComponent(read.target)}/`} target="_blank" rel="noreferrer noopener">@{read.target}</a></b>
            <span>{read.memberName ?? '이름 없음'} · {read.kind === 'baseline' ? `첫 목록 대기 (결제 ${when(read.firstPaidAt)})` : '매일 확인'} · {when(read.failedAt)} 실패{read.failureStreak > 1 ? ` · ${read.failureStreak}번 연속` : ''}</span></div>
        <p className="ac-ops-line">{read.lists.map(list => <Fragment key={list.direction}>{list.direction === 'following' ? ' · ' : null}
            {DIRECTION[list.direction]} <b className="ac-tabular">{list.bestRead === null ? '-' : count(list.bestRead)}/{count(list.saved)}</b></Fragment>)}
            <span className="ac-ops-dim"> · 한 번에 가장 많이 읽힌 수 / 마지막으로 저장된 수. 지금 수는 프로필에서 봐요</span></p>
        <div className="ac-ops-acts">
            <button type="button" className="ac-btn" aria-expanded={open === read.subscriptionId}
                onClick={() => setOpen(open === read.subscriptionId ? null : read.subscriptionId)}>로그인 읽기 저장</button>
            <button type="button" className="ac-link ac-ops-quiet" disabled={busy}
                onClick={() => void act({ action: 'recheck', subscriptionId: read.subscriptionId }, '로그인 없이 지금 다시 확인할까요? 수집 비용이 듭니다.')}>다시 확인</button>
        </div>
        {open === read.subscriptionId ? <Saver read={read} reload={reload} /> : null}
    </li>)}</>;
}
