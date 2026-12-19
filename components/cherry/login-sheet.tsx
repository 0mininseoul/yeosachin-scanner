'use client';

import { useId } from 'react';
import { AuthButtons } from '@/components/auth-buttons';
import { Chevron } from './kakao';
import { CherrySheet } from './sheet';
import { CherryFace } from './shell';
import styles from './login-sheet.module.css';

/**
 * Opened by 체리 시작하기 (or the reservation link) on the plan card while signed out. Kakao is the only way in,
 * because the notices go out as KakaoTalk Alimtalk (design §3-5, mockup 09; moved to the card on 2026-12-10).
 */
export function CherryLoginSheet({ open, target, redirectTo, onClose }: {
    open: boolean; target: { username: string; imagePath: string | null }; redirectTo: string; onClose: () => void;
}) {
    const titleId = useId();
    return <CherrySheet open={open} titleId={titleId} onClose={onClose}>
        <div className={styles.who}>
            <CherryFace src={target.imagePath} name={target.username} />
            <span className={styles.name}>@{target.username}<small>체리 시작하기</small></span>
        </div>
        <h2 id={titleId} className={styles.title}>카카오로 로그인하고 시작해요</h2>
        <p className={styles.lede}>새 맞팔 알림을 카카오 알림톡으로 보내드려서 카카오 로그인이 필요해요.</p>
        <div className={styles.kakao}><AuthButtons redirectTo={redirectTo} kakaoLabel="카카오로 3초만에 시작하기" /></div>
        <details className={styles.resv}>
            <summary>사전예약하셨나요?<Chevron className={styles.chevron} /></summary>
            <p>예약한 휴대폰 번호의 카카오 계정으로 로그인하면 <b>사전예약 혜택가</b>가 자동으로 적용돼요.</p>
        </details>
        <p className={styles.fine}>로그인 시 <a href="/cherry/terms">이용약관</a> 및 <a href="/cherry/privacy">개인정보처리방침</a>에 동의한 것으로 간주합니다.</p>
    </CherrySheet>;
}
