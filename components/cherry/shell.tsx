import Image from 'next/image';
import Link from 'next/link';
import { signOutOfCherry } from '@/app/cherry/actions';
import { CHERRY_PUBLIC_URL } from '@/lib/constants/cherry-public-url';
import { CherryWithdrawal, type CherryWithdrawalPlan } from './withdrawal';
import './after-pay.css';

/** The right corner holds one thing: a link (내 서비스) or, on the member's own home, 로그아웃. */
export function CherryBar({ link, signOut = false }: { link?: { href: string; label: string }; signOut?: boolean }) {
    return <header className="ch-bar">
        <Link href="/cherry" className="ch-brand" prefetch={false}>
            <Image src="/cherry/logo.png" alt="" width={30} height={30} unoptimized />체리
        </Link>
        {signOut
            ? <form action={signOutOfCherry}><button type="submit" className="ch-bar-link">로그아웃</button></form>
            : link ? <Link href={link.href} className="ch-bar-link" prefetch={false}>{link.label}</Link> : null}
    </header>;
}

export function CherryFace({ src, name }: { src: string | null; name: string }) {
    return <span className="ch-face">
        {src
            // Member images need a session cookie, so the image optimizer cannot fetch them.
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={src} alt={`${name} 프로필 사진`} loading="lazy" />
            // Without a photo the circle stays a plain profile shape rather than a letter of the handle.
            : <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="9" r="4.2" /><path d="M4.4 21c1.1-4.1 4.1-6.1 7.6-6.1s6.5 2 7.6 6.1Z" /></svg>}
    </span>;
}

/** The Cherry character; `moving` lets it bounce while something is being checked. */
export function CherryMascot({ moving = false }: { moving?: boolean }) {
    return <span className={moving ? 'ch-mascot ch-mascot--moving' : 'ch-mascot'} aria-hidden="true">
        {/* A static asset at its own size; the image optimizer adds nothing here. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/cherry/assets/cherry-character.webp" width={120} height={120} alt="" />
    </span>;
}

/**
 * Small corner links: Cherry's own terms and privacy policy, and 신고 for the monitored account. Kept out of the way of
 * members. `withdrawal` adds 회원 탈퇴, for a signed-in member's own 내 서비스; its refund link opens `contactMail`.
 */
export function CherryFooter({ live, withdrawal = null }: { live: boolean; withdrawal?: { plan: CherryWithdrawalPlan; contactMail: string } | null }) {
    // The public address is cherry.yeosachin.com/report; before the domain is live the page is reached directly.
    const href = live ? new URL('report', CHERRY_PUBLIC_URL).href : '/cherry/report';
    return <footer className="ch-foot">
        <a href="/cherry/terms">이용약관</a>
        <a href="/cherry/privacy">개인정보처리방침</a>
        <a href={href}>신고</a>
        {withdrawal ? <CherryWithdrawal {...withdrawal} /> : null}
    </footer>;
}
