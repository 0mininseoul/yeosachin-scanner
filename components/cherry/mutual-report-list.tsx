'use client';

import { useState } from 'react';
import { cherryAvatarPath } from '@/lib/services/cherry/avatar-path';
import type { CherryMutualAccount } from '@/lib/services/cherry/mutual-report';

const FIRST_PAGE = 20;
const NEXT_PAGE = 50;
const FACES = ['#ffbfc3', '#f5d4c2', '#dfe8d4', '#e6dcf5', '#ffd9b8', '#d4e6f0', '#fbe2a8', '#f3c7d6'];

function InstagramMark() {
    return <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="5.2" /><circle cx="12" cy="12" r="4.2" /><circle cx="17.4" cy="6.6" r="1.1" className="dot" />
    </svg>;
}

/** The stored profile picture, or the first letter on a colored circle until one is stored (or if it fails to load). */
function MutualFace({ subscriptionId, account, color }: { subscriptionId: string; account: CherryMutualAccount; color: string }) {
    const [failed, setFailed] = useState(false);
    const letter = (account.fullName || account.username).slice(0, 1).toUpperCase();
    return <span className="ch-avatar" style={{ background: color }} aria-hidden="true">
        {account.avatar && !failed
            // Member images need a session cookie, so the image optimizer cannot fetch them.
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={cherryAvatarPath(subscriptionId, account.instagramId, account.avatar)} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
            : letter}
    </span>;
}

/** Public and private tabs over the current mutual list; the button opens the app on phones. */
export function CherryMutualList({ subscriptionId, accounts, publicCount, privateCount }: {
    subscriptionId: string; accounts: CherryMutualAccount[]; publicCount: number; privateCount: number;
}) {
    const [tab, setTab] = useState<'public' | 'private'>('public');
    const [shown, setShown] = useState(FIRST_PAGE);
    const listed = accounts.filter(account => account.isPrivate === (tab === 'private'));
    const remaining = listed.length - shown;
    const choose = (next: 'public' | 'private') => { setTab(next); setShown(FIRST_PAGE); };
    return <>
        <div className="ch-tabs" role="tablist" aria-label="맞팔 계정">
            <button type="button" role="tab" aria-selected={tab === 'public'} onClick={() => choose('public')}>공개 계정<b>{publicCount}</b></button>
            <button type="button" role="tab" aria-selected={tab === 'private'} onClick={() => choose('private')}>비공개 계정<b>{privateCount}</b></button>
        </div>
        {listed.length === 0 ? <p className="ch-mutual-empty">이 탭에 표시할 맞팔 계정이 없어요.</p> : <ul className="ch-mutuals" role="tabpanel">
            {listed.slice(0, shown).map((account, index) => <li key={account.username}>
                <MutualFace subscriptionId={subscriptionId} account={account} color={FACES[index % FACES.length]} />
                <span className="ch-who"><b>{account.fullName || `@${account.username}`}</b>{account.fullName ? <small>@{account.username}</small> : null}</span>
                <a className="ch-ig" href={`https://www.instagram.com/${encodeURIComponent(account.username)}/`} target="_blank" rel="noreferrer noopener"
                    aria-label={`@${account.username} 인스타그램에서 확인하기`}><InstagramMark />확인하기</a>
            </li>)}
        </ul>}
        {remaining > 0 ? <button type="button" className="ch-more" onClick={() => setShown(count => count + NEXT_PAGE)}>{remaining}명 더 보기</button> : null}
    </>;
}
