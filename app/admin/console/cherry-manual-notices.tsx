'use client';

import { useState } from 'react';
import type { CherryAdminAction } from '@/lib/services/cherry/admin';
import type { CherryManualNotice } from '@/lib/services/cherry/manual-notices';
import { CHERRY_NOTICE_NUMBER } from '@/lib/services/cherry/notice-number';
import { Chip } from './console-ui';

const DATE_TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
export const CHERRY_NOTICE_KINDS: Record<string, string> = {
    new_mutual: '새 맞팔', baseline_ready: '첫 리포트', baseline_delayed: '준비 지연', target_unavailable: '이용 중지',
    renewal_due: '만료 예정', subscription_lapsed: '만료', payment_failed: '결제 실패', price_change: '요금 안내',
    refund_done: '환불 완료', welcome: '구독 시작',
};
/** Why the worker left a notice as a text (CherryManualNotice.reason). */
function manualReason(reason: string): string {
    if (reason === 'text_only') return '알림톡 양식에 맞지 않아요(보여 줄 계정, 날짜 같은 값이 비어 있어요). 문자로 보내 주세요.';
    if (reason === 'alimtalk_unset') return '워커에 알림톡 설정이 없어 문자로 보내야 해요.';
    if (reason === 'kakao_3104') return '카카오톡을 쓰지 않는 번호라 알림톡이 가지 않았어요. 문자로 보내 주세요.';
    if (reason === 'kakao_3107') return '알림톡을 차단했거나 최근 카카오톡을 쓰지 않아 알림톡이 가지 않았어요. 문자로 보내 주세요.';
    return `알림톡이 가지 않았어요(${reason.replace(/^kakao_/, '')}). 문자로 보내 주세요.`;
}

const HOLDS: Record<NonNullable<CherryManualNotice['hold']>, string> = {
    target_reported: '신고로 멈춘 계정이라 보내면 안 돼요.', recipient_removed: '받을 연락처가 없어요.',
    no_phone: '휴대폰 번호가 없어 문자로 보낼 수 없어요.', unreadable: '내용을 읽지 못했어요. 새로고침해 보세요.',
    expired: '36시간이 지난 알림이에요. 자동 발송이었다면 만료됐을 거라 보내지 않아요.',
};

/** Local digits as 010-1234-5678. */
export function cherryDashedPhone(phone: string): string {
    return phone.replace(/^(\d{3})(\d{3,4})(\d{4})$/, '$1-$2-$3');
}

/** iPhone Messages reads `&body=`, Android reads `?body=`. */
export function cherrySmsHref(phone: string, text: string, apple: boolean): string {
    return `sms:${phone}${apple ? '&' : '?'}body=${encodeURIComponent(text)}`;
}

/** The texts to send by hand from the Cherry phone, as rows of the 처리할 일 list. */
export function CherryManualNoticeRows({ notices, busy, act }: {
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
    return <>{notices.map(notice => <li key={notice.id} className="ac-ops-row ac-ops-row--msg">
        <div className="ac-ops-meta">
            <Chip tone={notice.hold ? 'warn' : notice.kind === 'new_mutual' ? 'info' : 'none'}>{CHERRY_NOTICE_KINDS[notice.kind] ?? notice.kind}</Chip>
            <b>{notice.target ? `@${notice.target}` : '-'}</b>
            <span>{notice.phone ? `${cherryDashedPhone(notice.phone)} · ` : ''}{DATE_TIME.format(new Date(notice.createdAt))}</span>
        </div>
        <div className="ac-ops-body">
            {notice.notBefore ? <p className="ac-ops-warn">{DATE_TIME.format(new Date(notice.notBefore))} 이후에 보내요(밤에는 보내지 않아요). 그때 새로고침하면 문자 앱 열기가 나와요.</p> : null}
            {notice.hold ? <p className="ac-ops-warn">{HOLDS[notice.hold]}</p> : null}
            {notice.reason ? <p className="ac-ops-warn">{manualReason(notice.reason)}</p> : null}
            {notice.text ? <pre className="ac-ops-text">{notice.text}</pre> : null}
        </div>
        <div className="ac-ops-acts">
            {notice.phone && notice.text && !notice.hold && !notice.notBefore
                ? <a className="ac-btn ac-btn--primary" href={cherrySmsHref(notice.phone, notice.text, apple)}>문자 앱 열기</a> : null}
            {notice.text ? <button type="button" className="ac-btn" onClick={() => void copy(notice.id, notice.text ?? '')}>
                {copied === notice.id ? '복사했어요' : '본문 복사'}</button> : null}
            {notice.hold === null || notice.hold === 'no_phone' ? <button type="button" className="ac-btn" disabled={busy}
                onClick={() => act({ action: 'manual_sent', notificationId: notice.id }, `체리 번호(${CHERRY_NOTICE_NUMBER})로 이 문자를 보냈나요?`)}>보냄</button> : null}
            <button type="button" className="ac-link ac-ops-quiet" disabled={busy}
                onClick={() => act({ action: 'manual_skip', notificationId: notice.id }, '이 문자는 보내지 않을까요?')}>보내지 않음</button>
        </div>
    </li>)}</>;
}
