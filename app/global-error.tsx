'use client';

import { useEffect } from 'react';
import { captureExceptionSafely } from '@/lib/observability/sentry-capture';
import {
    claimNetworkReload,
    isTransientNetworkError,
    reloadCurrentPage,
} from '@/lib/observability/transient-network-error';

function sessionStorageOrUndefined(): Storage | undefined {
    try {
        return window.sessionStorage;
    } catch {
        return undefined;
    }
}

export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
    useEffect(() => {
        if (isTransientNetworkError(error)) {
            // A dropped connection, not a bug: reload once and keep it out of Sentry.
            // A repeat within the guard window means the reload did not help: report it.
            const path = `${window.location.pathname}${window.location.search}`;
            if (claimNetworkReload(sessionStorageOrUndefined(), path, Date.now())) {
                reloadCurrentPage();
                return;
            }
        }
        captureExceptionSafely(error);
    }, [error]);

    return (
        <html lang="ko">
            <body>
                <main>
                    <h1>문제가 발생했습니다.</h1>
                    <p>잠시 후 다시 시도해 주세요.</p>
                    <button type="button" onClick={reloadCurrentPage}>다시 시도</button>
                </main>
            </body>
        </html>
    );
}
