'use client';

import { useEffect, useId, useRef } from 'react';
import { AuthButtons } from '@/components/auth-buttons';
import { Chevron } from './kakao';
import { CherryFace } from './shell';
import styles from './login-sheet.module.css';

const FOCUSABLE = 'a[href], button:not([disabled]), summary, input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Opened by "새 맞팔 알림 받기" while signed out. Kakao is the only way in (design §3-5, mockup 09). */
export function CherryLoginSheet({ open, target, redirectTo, onClose }: {
    open: boolean; target: { username: string; imagePath: string | null }; redirectTo: string; onClose: () => void;
}) {
    const titleId = useId();
    const sheet = useRef<HTMLElement>(null);
    const close = useRef(onClose);
    useEffect(() => { close.current = onClose; }, [onClose]);

    useEffect(() => {
        if (!open) return;
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') close.current();
            if (event.key !== 'Tab' || !sheet.current) return;
            // Tab and Shift+Tab go round the sheet's own controls, never to the page behind it.
            const controls = [...sheet.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
            if (controls.length === 0) return;
            const [first, last] = [controls[0], controls[controls.length - 1]];
            const active = document.activeElement;
            const inside = active instanceof Node && sheet.current.contains(active);
            if (event.shiftKey ? !inside || active === first || active === sheet.current : !inside || active === last) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        };
        document.addEventListener('keydown', onKey);
        const overflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        sheet.current?.focus();
        return () => {
            document.removeEventListener('keydown', onKey);
            document.body.style.overflow = overflow;
            if (opener?.isConnected) opener.focus();
        };
    }, [open]);

    if (!open) return null;
    return <div className={styles.layer}>
        <div className={styles.scrim} onClick={() => close.current()} aria-hidden="true" data-sheet-scrim />
        <section ref={sheet} className={styles.sheet} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
            <div className={styles.grab} aria-hidden="true" />
            <div className={styles.who}>
                <CherryFace src={target.imagePath} name={target.username} />
                <span className={styles.name}>@{target.username}<small>새 맞팔 알림 받기</small></span>
            </div>
            <h2 id={titleId} className={styles.title}>로그인하고 지금 바로 알림 받아보세요</h2>
            <p className={styles.lede}>알림은 내 카톡으로만 와요. 이 계정에는 아무 알림도 가지 않아요.</p>
            <div className={styles.kakao}><AuthButtons redirectTo={redirectTo} kakaoLabel="카카오로 3초만에 시작하기" /></div>
            <details className={styles.resv}>
                <summary>사전예약하셨나요?<Chevron className={styles.chevron} /></summary>
                <p>예약한 휴대폰 번호의 카카오 계정으로 로그인하면 <b>사전예약 혜택가</b>가 자동으로 적용돼요.</p>
            </details>
            <p className={styles.fine}>로그인 시 <a href="/cherry/terms">이용약관</a> 및 <a href="/cherry/privacy">개인정보처리방침</a>에 동의한 것으로 간주합니다.</p>
        </section>
    </div>;
}
