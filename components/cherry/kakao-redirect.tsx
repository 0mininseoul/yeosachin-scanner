'use client';

import { useEffect, useRef, useState } from 'react';
import { startOAuthSignIn } from '@/components/auth-buttons';
import { CherrySignIn } from './sign-in';

/**
 * Starts the Kakao login as soon as the page opens. The page is replaced in the history, so Back from Kakao returns to
 * the landing. When the login cannot start, or the page comes back from the browser's cache, the usual button shows.
 */
export function CherryKakaoRedirect({ redirectTo }: { redirectTo: string }) {
    const [manual, setManual] = useState(false);
    const started = useRef(false);
    useEffect(() => {
        const onShow = (event: PageTransitionEvent) => { if (event.persisted) setManual(true); };
        window.addEventListener('pageshow', onShow);
        if (!started.current) {
            started.current = true;
            void startOAuthSignIn('kakao', { redirectTo, replaceHistory: true }).then(ok => { if (!ok) setManual(true); });
        }
        return () => window.removeEventListener('pageshow', onShow);
    }, [redirectTo]);
    if (manual) return <CherrySignIn title="체리 로그인" lead="카카오 계정으로 로그인하면 이어서 진행돼요." redirectTo={redirectTo} />;
    return <p className="ch-lead" role="status" style={{ marginTop: 32, textAlign: 'center' }}>카카오 로그인으로 이동하고 있어요…</p>;
}
