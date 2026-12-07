'use client';

import { useState } from 'react';
import type { CherryAdminAction } from '@/lib/services/cherry/admin';
import type { CherryManualNotice } from '@/lib/services/cherry/manual-notices';
import { CHERRY_NOTICE_NUMBER } from '@/lib/services/cherry/notice-number';
import { Card, Chip } from './console-ui';

const DATE_TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const KINDS: Record<string, string> = {
    new_mutual: '새 맞팔', baseline_ready: '첫 리포트', baseline_delayed: '준비 지연', target_unavailable: '이용 중지',
    renewal_due: '만료 예정', subscription_lapsed: '만료', payment_failed: '결제 실패', price_change: '요금 안내',
    refund_done: '환불 완료', welcome: '구독 시작',
};
const HOLDS: Record<NonNullable<CherryManualNotice['hold']>, string> = {
    target_reported: '신고로 멈춘 계정이라 보내면 안 돼요.', recipient_removed: '받을 연락처가 없어요.',
    no_phone: '휴대폰 번호가 없어 문자로 보낼 수 없어요.', unreadable: '내용을 읽지 못했어요. 새로고침해 보세요.',
    expired: '36시간이 지난 알림이에요. 자동 발송이었다면 만료됐을 거라 보내지 않아요.',
};

function dashed(phone: string): string {
    return phone.replace(/^(\d{3})(\d{3,4})(\d{4})$/, '$1-$2-$3');
}

/** iPhone Messages reads `&body=`, Android reads `?body=`. */
export function cherrySmsHref(phone: string, text: string, apple: boolean): string {
    return `sms:${phone}${apple ? '&' : '?'}body=${encodeURIComponent(text)}`;
}

export function CherryManualNotices({ notices, busy, act }: {
    notices: CherryManualNotice[];
    busy: boolean;
    act: (action: CherryAdminAction, confirmText?: string) => Promise<void>;
}) {
    const [copied, setCopied] = useState<string | null>(null);
    // The list only renders after the client fetched it, so the browser is known here.
    const apple = typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent);
    const copy = async (id: string, text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(id);
        } catch {
            setCopied(null);
        }
    };
    return <Card title={`보낼 문자 ${notices.length}건`} description={<>알림 발송이 꺼져 있는 동안은 체리 번호(<b>{CHERRY_NOTICE_NUMBER}</b>) 폰에서 직접 보내요.
        [문자 앱 열기]를 누르면 받는 사람과 본문이 채워져요. 보내는 회선이 업무용인지 확인하고 보낸 뒤 [보냄 처리]를 눌러 주세요.</>}>
        {notices.length === 0 ? <p className="ac-manual-empty">지금 보낼 문자가 없어요.</p> : <ol className="ac-manual-list">
            {notices.map(notice => <li key={notice.id} className="ac-manual-item">
                <div className="ac-manual-head">
                    <Chip tone={notice.hold ? 'warn' : 'none'}>{KINDS[notice.kind] ?? notice.kind}</Chip>
                    <b>{notice.target ? `@${notice.target}` : '-'}</b>
                    <span>{DATE_TIME.format(new Date(notice.createdAt))}</span>
                </div>
                {notice.phone ? <p className="ac-manual-to">받는 번호 <b className="ac-tabular">{dashed(notice.phone)}</b></p> : null}
                {notice.notBefore ? <p className="ac-manual-note">{DATE_TIME.format(new Date(notice.notBefore))} 이후에 보내요(밤에는 보내지 않아요). 그때 새로고침하면 문자 앱 열기가 나와요.</p> : null}
                {notice.hold ? <p className="ac-manual-note">{HOLDS[notice.hold]}</p> : null}
                {notice.text ? <pre className="ac-manual-text">{notice.text}</pre> : null}
                <div className="ac-manual-actions">
                    {notice.phone && notice.text && !notice.hold && !notice.notBefore
                        ? <a className="ac-btn ac-btn--primary" href={cherrySmsHref(notice.phone, notice.text, apple)}>문자 앱 열기</a> : null}
                    {notice.text ? <button type="button" className="ac-btn" onClick={() => void copy(notice.id, notice.text ?? '')}>
                        {copied === notice.id ? '복사했어요' : '본문 복사'}</button> : null}
                    {notice.hold === null || notice.hold === 'no_phone' ? <button type="button" className="ac-btn" disabled={busy}
                        onClick={() => act({ action: 'manual_sent', notificationId: notice.id }, `체리 번호(${CHERRY_NOTICE_NUMBER})로 이 문자를 보냈나요?`)}>보냄 처리</button> : null}
                    <button type="button" className="ac-btn ac-btn--danger" disabled={busy}
                        onClick={() => act({ action: 'manual_skip', notificationId: notice.id }, '이 문자는 보내지 않을까요?')}>보내지 않음</button>
                </div>
            </li>)}
        </ol>}
    </Card>;
}
