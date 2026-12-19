'use client';

import { usePathname } from 'next/navigation';
import { CherryFooter } from './shell';

/** The footer under every Cherry page except 내 서비스, which draws its own with 회원 탈퇴 in it. */
export function CherryLayoutFooter({ live }: { live: boolean }) {
    return usePathname() === '/cherry/home' ? null : <CherryFooter live={live} />;
}
