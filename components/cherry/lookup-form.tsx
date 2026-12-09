'use client';

import type { CherrySubject } from './start-flow-state';

/**
 * The start page's ID field: shown first, and again with a red message when a lookup found nothing to register.
 * Without `onSubmit` (the console's copy of the screen) the field is read-only and the button sends nothing.
 */
export function CherryLookupForm({ subject, username, message, notFound = false, busy, onUsernameChange, onSubmit }: {
    subject: CherrySubject; username: string; message: string | null; busy: boolean;
    /** The message says the ID does not exist: offer the Instagram app, where the exact ID can be checked. */
    notFound?: boolean;
    onUsernameChange?: (value: string) => void; onSubmit?: () => void;
}) {
    return <>
        <h1 className="ch-title">{subject} 인스타 아이디를 알려주세요</h1>
        <form className="ch-form" onSubmit={event => { event.preventDefault(); onSubmit?.(); }}>
            <div className="ch-field">
                <label htmlFor="ch-username">{subject} 인스타그램 아이디</label>
                <div className="ch-input">
                    <span aria-hidden="true">@</span>
                    <input id="ch-username" name="username" value={username} autoCapitalize="none" autoCorrect="off" spellCheck={false}
                        autoComplete="off" inputMode="text" maxLength={120} placeholder="아이디 또는 프로필 링크" required
                        readOnly={!onSubmit} onChange={event => onUsernameChange?.(event.target.value)} data-amp-mask />
                </div>
            </div>
            {message ? <p className="ch-error" role="alert">{message}</p> : null}
            {/* On phones the Instagram link opens the app. */}
            {message && notFound ? <a className="ch-error-link" href="https://www.instagram.com/" target="_blank" rel="noreferrer noopener">
                인스타그램 앱 열어서 아이디 확인하기</a> : null}
            <button type="submit" className="ch-button" disabled={busy || username.trim() === ''}>{busy ? '확인 요청 중' : '계정 확인하기'}</button>
        </form>
        <ul className="ch-facts">
            <li>공개 계정만 등록할 수 있어요.</li>
            <li>팔로워와 팔로잉을 합쳐 2,000명까지 확인해요.</li>
            <li>확인하는 계정에 로그인하거나 알림을 보내지 않아요.</li>
        </ul>
    </>;
}
