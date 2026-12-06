'use client';

import { useState } from 'react';
import { CHERRY_CONTACT_CARD_PATH, CHERRY_NOTICE_NUMBER } from '@/lib/services/cherry/notice-number';

/**
 * iPhone keeps links in texts from unknown numbers untappable, so members save the sender first.
 * Copying the number is the fallback for in-app browsers that cannot open a contact card.
 */
export function CherrySaveSender() {
    const [copied, setCopied] = useState(false);
    async function copy() {
        try {
            await navigator.clipboard.writeText(CHERRY_NOTICE_NUMBER);
            setCopied(true);
        } catch {
            setCopied(false);
        }
    }
    return <section className="ch-sender">
        <div className="ch-sender-head">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/cherry/logo.png" width={48} height={48} alt="" />
            <div>
                <h2>알림 번호를 저장해 주세요</h2>
                <p>새 맞팔 알림은 <b>{CHERRY_NOTICE_NUMBER}</b> 문자로 보내드려요. 연락처에 저장해 두면 문자 속 링크를 바로 열 수 있어요.</p>
                <p className="ch-sender-promise">맞팔 리포트와 구독 안내 말고는 문자를 보내지 않아요.</p>
            </div>
        </div>
        <a className="ch-button" href={CHERRY_CONTACT_CARD_PATH}>체리 번호 연락처에 저장</a>
        <button type="button" className="ch-sender-copy" onClick={() => void copy()} aria-live="polite">
            {copied ? '번호를 복사했어요' : '번호만 복사하기'}
        </button>
    </section>;
}
