'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { z } from 'zod';
import {
    ADMIN_MEMO_MAX_LENGTH, adminMemosSchema, commonCherryDetailSchema, type AdminMemo, type CommonCherryDetail,
    type CommonUserRow, type CommonUserService,
} from '@/lib/contracts/admin-common-users';
import { errorMessage, requestJson } from './console-data';
import { Chip, ErrorNotice, Loading } from './console-ui';
import {
    PAYMENT_STATUS, PROVIDER_LABEL, REFUND_REASON_LABEL, REFUND_STATUS, SERVICE_LABEL, cherryArmLabel, count, dateOnly, dateTime,
    genderLabel, personLabel, subscriptionStatus, visibleEmail, visiblePhone, withdrawalPurged, withdrawalStatus, won,
} from './common-users-data';
import { UserFeedbackHistory } from './result-feedback-view';
import { UserOrderHistory } from './user-order-history';

export function ServiceTag({ service }: { service: CommonUserService }) {
    return <span className={`ac-cu-tag is-${service}`}>{SERVICE_LABEL[service]}</span>;
}

function MemoSection({ userId, refreshVersion, onCountChange }: { userId: string; refreshVersion: number; onCountChange: (count: number) => void }) {
    const [memos, setMemos] = useState<readonly AdminMemo[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [draft, setDraft] = useState('');
    const [saving, setSaving] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        void requestJson(`/api/admin/common-users/memos?${new URLSearchParams({ userId })}`, adminMemosSchema, { signal: controller.signal })
            .then(body => { if (!controller.signal.aborted) { setMemos(body.memos); setError(null); } })
            .catch(caught => { if (!controller.signal.aborted) setError(errorMessage(caught, '메모를 불러오지 못했습니다.')); });
        return () => controller.abort();
    }, [attempt, refreshVersion, userId]);

    const write = async (init: RequestInit, next: (memos: readonly AdminMemo[]) => readonly AdminMemo[] | null) => {
        setSaving(true);
        setError(null);
        try {
            const response = await requestJson('/api/admin/common-users/memos', z.union([adminMemosSchema, z.object({ removed: z.literal(true) })]), {
                ...init, headers: { 'Content-Type': 'application/json' },
            });
            const updated = 'memos' in response ? response.memos : next(memos ?? []);
            if (updated) { setMemos(updated); onCountChange(updated.length); }
            return true;
        } catch (caught) {
            setError(errorMessage(caught, '메모를 저장하지 못했습니다.'));
            return false;
        } finally {
            setSaving(false);
        }
    };

    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const body = draft.trim();
        if (!body || saving) return;
        if (await write({ method: 'POST', body: JSON.stringify({ userId, body }) }, () => null)) setDraft('');
    };

    const remove = (memo: AdminMemo) => {
        if (saving || !window.confirm('이 메모를 삭제할까요?')) return;
        void write({ method: 'DELETE', body: JSON.stringify({ memoId: memo.id }) }, list => list.filter(item => item.id !== memo.id));
    };

    return <section aria-labelledby="admin-user-memo-title">
        <header className="ac-card-h"><h3 id="admin-user-memo-title">관리자 메모</h3><span className="ac-meta">운영자만 봅니다 · 두 서비스 공통</span></header>
        <form className="ac-cu-memo-form" onSubmit={event => void submit(event)}>
            <label className="ac-sr" htmlFor={`admin-user-memo-${userId}`}>메모 쓰기</label>
            <textarea id={`admin-user-memo-${userId}`} rows={3} maxLength={ADMIN_MEMO_MAX_LENGTH} value={draft}
                placeholder="응대 내용, 환불 사유, 확인할 일 등을 남기세요" onChange={event => setDraft(event.target.value)} />
            <div className="ac-cu-memo-actions">
                <span className="ac-meta">{draft.length}/{ADMIN_MEMO_MAX_LENGTH}</span>
                <button type="submit" className="ac-btn ac-btn--primary ac-btn--sm" disabled={!draft.trim() || saving}>{saving ? '저장 중…' : '메모 저장'}</button>
            </div>
        </form>
        <ErrorNotice message={error} onRetry={memos ? undefined : () => setAttempt(value => value + 1)} />
        {memos === null ? (error ? null : <Loading label="메모를 불러오는 중…" />)
            : memos.length ? <ul className="ac-user-feedback-list">
                {memos.map(memo => <li key={memo.id}>
                    <div className="ac-user-feedback-meta">
                        <time dateTime={memo.createdAt}>{dateTime(memo.createdAt)}</time>
                        <span>{memo.author ?? '운영자'}</span>
                        {memo.mine ? <button type="button" className="ac-link ac-cu-memo-delete" disabled={saving} onClick={() => remove(memo)}>삭제</button> : null}
                    </div>
                    <p>{memo.body}</p>
                </li>)}
            </ul> : <p className="ac-empty">아직 메모가 없습니다.</p>}
    </section>;
}

function CherrySubscriptions({ userId, refreshVersion }: { userId: string; refreshVersion: number }) {
    const [detail, setDetail] = useState<CommonCherryDetail | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        void requestJson(`/api/admin/common-users/cherry?${new URLSearchParams({ userId })}`, commonCherryDetailSchema, { signal: controller.signal })
            .then(body => { if (!controller.signal.aborted) { setDetail(body); setError(null); } })
            .catch(caught => { if (!controller.signal.aborted) setError(errorMessage(caught, '체리 구독을 불러오지 못했습니다.')); });
        return () => controller.abort();
    }, [attempt, refreshVersion, userId]);

    return <section aria-labelledby="admin-user-cherry-title">
        <header className="ac-card-h"><h3 id="admin-user-cherry-title"><ServiceTag service="cherry" />구독</h3></header>
        <ErrorNotice message={error} onRetry={() => setAttempt(value => value + 1)} />
        {!detail ? (error ? null : <Loading label="체리 구독을 불러오는 중…" />)
            : detail.subscriptions.length === 0 ? <p className="ac-empty">구독한 적이 없습니다.</p>
            : detail.subscriptions.map(subscription => {
                const status = subscriptionStatus(subscription);
                const grant = subscription.payment_provider === 'grant';
                const refunded = subscription.payments.reduce((sum, payment) => sum + (payment.granted ? payment.refunded_krw : 0), 0);
                return <div key={subscription.id} className="ac-cu-subscription">
                    <dl className="ac-user-fields">
                        <div><dt>상태</dt><dd><span className="ac-cu-chips">
                            <Chip tone={status.tone}>{status.label}</Chip>
                            {grant ? <Chip tone="restricted">무료 이용권</Chip> : null}
                            {refunded ? <Chip tone="none">환불 {won(refunded)}</Chip> : null}
                        </span><span className="ac-sub">{status.when}{subscription.status_reason ? ` · ${subscription.status_reason}` : ''}</span></dd></div>
                        <div><dt>등록 계정</dt><dd>@{subscription.target_username}{' '}
                            <a className="ac-link" href={`/cherry/reports/${subscription.id}`} target="_blank" rel="noopener noreferrer">맞팔 리포트 보기</a></dd></div>
                        <div><dt>요금</dt><dd>{grant ? '무료 이용권' : `${won(subscription.price_krw)} (${PROVIDER_LABEL[subscription.payment_provider] ?? subscription.payment_provider})`}</dd></div>
                        <div><dt>구독 시작</dt><dd>{dateTime(subscription.first_paid_at)}</dd></div>
                        <div><dt>{subscription.status === 'ended' ? '종료 시각' : grant ? '이용 종료일' : subscription.cancel_at_period_end ? '해지 예정일' : '다음 결제일'}</dt>
                            <dd>{dateTime(subscription.status === 'ended' ? subscription.ended_at ?? subscription.current_period_end : subscription.current_period_end)}</dd></div>
                    </dl>
                    {subscription.cancel_at_period_end && subscription.status !== 'ended' && !grant
                        ? <p className="ac-alert ac-alert--soft ac-cu-pad">해지 예약됨 · {dateOnly(subscription.current_period_end)}까지 이용하고 다음 결제는 되지 않습니다.</p> : null}
                    {subscription.payments.length ? <div className="ac-table-box"><table className="ac-table">
                        <caption className="ac-sr">체리 회차별 결제</caption>
                        <thead><tr><th scope="col">회차</th><th scope="col">결제 시각</th><th scope="col" className="ac-num">결제 금액</th><th scope="col">상태</th><th scope="col">환불</th></tr></thead>
                        <tbody>{subscription.payments.map(payment => <tr key={`${payment.cycle}-${payment.paid_at ?? ''}-${payment.status}`}>
                            <td>{payment.cycle}회</td>
                            <td>{dateTime(payment.paid_at)}</td>
                            <td className="ac-num">{won(payment.amount_krw)}</td>
                            <td>{PAYMENT_STATUS[payment.status] ?? payment.status}{payment.granted ? null : <span className="ac-sub">이용권 미지급</span>}</td>
                            <td>{payment.refunded_krw ? <Chip tone="none">환불 {won(payment.refunded_krw)}</Chip> : <span className="ac-muted">—</span>}</td>
                        </tr>)}</tbody>
                    </table></div> : null}
                    {subscription.refunds.length ? <ul className="ac-cu-refunds">
                        {subscription.refunds.map(refund => {
                            const tone = REFUND_STATUS[refund.status] ?? { tone: 'none' as const, label: refund.status };
                            return <li key={`${refund.requested_at}-${refund.status}`}>
                                <Chip tone={tone.tone}>{tone.label}</Chip>
                                <span>{won(refund.amount_krw)} · {REFUND_REASON_LABEL[refund.reason] ?? refund.reason}</span>
                                <span className="ac-muted">요청 {dateTime(refund.requested_at)}{refund.done_at ? ` · 완료 ${dateTime(refund.done_at)}` : ''}</span>
                            </li>;
                        })}
                    </ul> : null}
                </div>;
            })}
    </section>;
}

function accountFields(row: CommonUserRow): [string, ReactNode][] {
    const purged = withdrawalPurged(row);
    const y = row.yeosachin;
    const c = row.cherry;
    const fields: [string, ReactNode][] = [
        ['이름', (purged ? row.withdrawn_contacts?.name : row.name) || '—'],
        ['카카오 닉네임', row.nickname || '—'],
        ['이메일', visibleEmail(row) ?? '—'],
        ['휴대전화', visiblePhone(row) ?? '—'],
        ['성별', genderLabel(row.gender)],
        ['출생연도', row.birthyear || '미상'],
        ['로그인 수단', row.provider === 'kakao' ? '카카오' : row.provider || '—'],
        ['계정 상태', withdrawalStatus(row)?.label ?? (row.lifecycle === 'active' ? '정상' : row.lifecycle || '미상')],
    ];
    if (row.withdrawal_state) fields.push(['탈퇴 시각', dateTime(row.withdrawn_at)], ['탈퇴 사유', row.withdrawal_reason || '—']);
    if (row.withdrawn_contacts) fields.push(['보관 중인 연락처', '체리 그로블 해지·환불을 마치면 지워집니다']);
    if (y) fields.push(
        ['위여 가입', dateTime(y.joined_at)],
        ['위여 최근 방문', dateTime(y.last_seen_at)],
        ['위여 유입 경로', y.signup_source || '미상'],
        ['preflight 입력', `${count(y.lead_input_count)}회`],
        ['위여 결제', `${count(y.paid_order_count)}건 · ${won(y.paid_amount_krw)}`],
    );
    if (c) fields.push(
        ['체리 처음 방문', dateTime(c.joined_at)],
        ['체리 최근 방문', dateTime(c.last_seen_at)],
        ['체리 가입 경로', `${c.signed_up_via_cherry ? '체리로 가입' : '위여 회원'}${cherryArmLabel(c) ? ` · ${cherryArmLabel(c)}` : ''}`],
        ['체리 ID 조회', `${count(c.lookup_count)}회`],
        ['사전예약', c.reserved ? '예 (휴대폰 번호 일치)' : '아니요'],
    );
    fields.push(['유저 ID', <code key="id">{row.id}</code>]);
    return fields;
}

export function CommonUserDrawer({ row, refreshVersion, error, onRefresh, onClose, onDemographicsRemoved, onMemoCount }: {
    row: CommonUserRow;
    refreshVersion: number;
    error: string | null;
    onRefresh: () => void;
    onClose: () => void;
    onDemographicsRemoved: (userId: string) => void;
    onMemoCount: (userId: string, count: number) => void;
}) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const pressedBackdrop = useRef(false);
    const withdrawal = withdrawalStatus(row);
    const [removing, setRemoving] = useState(false);
    const [removeError, setRemoveError] = useState<string | null>(null);
    const memoCount = useCallback((value: number) => onMemoCount(row.id, value), [onMemoCount, row.id]);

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

    const removeDemographics = async () => {
        if (removing || !window.confirm('이 탈퇴 계정의 보관된 성별과 출생연도를 삭제할까요?')) return;
        setRemoving(true);
        setRemoveError(null);
        try {
            await requestJson('/api/admin/users/retained-demographics', z.object({ removed: z.literal(true) }), {
                method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: row.id }),
            });
            onDemographicsRemoved(row.id);
        } catch (caught) {
            setRemoveError(errorMessage(caught, '보관 정보를 삭제하지 못했습니다.'));
        } finally {
            setRemoving(false);
        }
    };

    return <dialog
        ref={dialogRef}
        className="ac-user-drawer"
        aria-modal="true"
        aria-labelledby="admin-user-drawer-title"
        onCancel={event => { event.preventDefault(); onClose(); }}
        onPointerDown={event => { pressedBackdrop.current = event.button === 0 && event.target === event.currentTarget; }}
        onPointerCancel={() => { pressedBackdrop.current = false; }}
        onPointerUp={event => {
            if (pressedBackdrop.current && event.target === event.currentTarget) onClose();
            pressedBackdrop.current = false;
        }}
    >
        <header className="ac-user-drawer-header">
            <div className="ac-user-drawer-account">
                <h2 id="admin-user-drawer-title">{personLabel(row)}</h2>
                {row.nickname && row.name && !withdrawalPurged(row) ? <span className="ac-muted">{row.nickname}</span> : null}
                {withdrawal ? <Chip tone={withdrawal.tone}>{withdrawal.label}</Chip> : null}
                {row.yeosachin ? <ServiceTag service="yeosachin" /> : null}
                {row.cherry ? <ServiceTag service="cherry" /> : null}
            </div>
            <div className="ac-user-drawer-actions">
                <button type="button" className="ac-btn ac-btn--sm" onClick={onRefresh} aria-label="유저 상세 새로고침">새로고침</button>
                <button type="button" className="ac-btn ac-btn--sm" onClick={onClose} aria-label="유저 상세 닫기">닫기</button>
            </div>
        </header>
        <div className="ac-user-drawer-body">
            <section aria-labelledby="admin-user-account-title">
                <header className="ac-card-h">
                    <h3 id="admin-user-account-title">계정 정보</h3>
                    {row.retained_demographics
                        ? <button type="button" className="ac-btn ac-btn--sm" disabled={removing} onClick={() => void removeDemographics()}>
                            {removing ? '삭제 중…' : '보관된 성별·출생연도 삭제'}
                        </button> : null}
                </header>
                <ErrorNotice message={error} onRetry={onRefresh} />
                <ErrorNotice message={removeError} />
                <dl className="ac-user-fields">{accountFields(row).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
            </section>
            <MemoSection userId={row.id} refreshVersion={refreshVersion} onCountChange={memoCount} />
            {row.cherry ? <CherrySubscriptions userId={row.id} refreshVersion={refreshVersion} /> : null}
            {row.yeosachin ? <>
                <UserOrderHistory userId={row.id} refreshVersion={refreshVersion} targetRedacted={withdrawalPurged(row)} tag={<ServiceTag service="yeosachin" />} />
                <UserFeedbackHistory userId={row.id} refreshVersion={refreshVersion} tag={<ServiceTag service="yeosachin" />} />
            </> : null}
        </div>
    </dialog>;
}
