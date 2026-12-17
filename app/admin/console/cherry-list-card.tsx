'use client';

import { useSyncExternalStore, type ReactNode } from 'react';

const FOLD_EVENT = 'cherry-ops-fold';
/** Fold state for this visit when browser storage is unavailable. */
const memory = new Map<string, string>();

function subscribeToFold(onChange: () => void) {
    window.addEventListener('storage', onChange);
    window.addEventListener(FOLD_EVENT, onChange);
    return () => {
        window.removeEventListener('storage', onChange);
        window.removeEventListener(FOLD_EVENT, onChange);
    };
}

function readFold(key: string): string | null {
    try {
        return window.localStorage.getItem(key);
    } catch {
        return memory.get(key) ?? null;
    }
}

/** Saves the fold and tells every card in this tab; other tabs hear it through the storage event. */
function writeFold(key: string, folded: boolean) {
    try {
        if (folded) window.localStorage.setItem(key, '1');
        else window.localStorage.removeItem(key);
    } catch {
        if (folded) memory.set(key, '1');
        else memory.delete(key);
    }
    window.dispatchEvent(new Event(FOLD_EVENT));
}

/** Lowercased, without spaces or a leading '@', so '@Kim_A', 'kim_a' and '김 하나' / '김하나' meet. */
function normalize(value: string): string {
    return value.toLowerCase().replace(/\s+/g, '').replace(/^@+/, '');
}

/** Whether any of a row's names (member name, email, Instagram ID) contains the typed text. */
export function cherryListMatches(query: string, values: readonly unknown[]): boolean {
    const needle = normalize(query);
    return !needle || values.some(value => typeof value === 'string' && normalize(value).includes(needle));
}

/**
 * A 서비스 운영 list card the operator can fold and search. Folding is kept in this browser, so a folded list
 * stays folded after a reload; the search filters the rows already loaded, as the operator types.
 */
export function CherryListCard({ id, title, count, shown, description, summary, notice, query, onQuery, children }: {
    id: string; title: string; count: string; shown: number | null; description: ReactNode; summary?: string;
    /** Shown folded or not, such as a failed load. */
    notice?: ReactNode; query: string; onQuery: (query: string) => void; children: ReactNode;
}) {
    const storageKey = `cherry-ops-folded:${id}`;
    const folded = useSyncExternalStore(subscribeToFold, () => readFold(storageKey), () => null) === '1';
    const bodyId = `${id}-body`;
    const searching = query.trim() !== '';
    return <section className={`ac-card ac-ops-list${folded ? ' is-folded' : ''}`} aria-labelledby={id}>
        <div className="ac-card-h">
            <div>
                <h2 id={id}>{title}<span className="ac-ops-count is-plain">{searching && !folded && shown !== null ? `${shown} / ${count}` : count}</span></h2>
                {folded ? (summary ? <p>{summary}</p> : null) : <p>{description}{summary ? ` ${summary}` : ''}</p>}
            </div>
            {folded ? null : <div className="ac-ops-list-acts">
                <div className="ac-search" role="search">
                    <label htmlFor={`${id}-search`} className="ac-sr">{title}에서 회원 찾기</label>
                    <input id={`${id}-search`} type="search" autoComplete="off" maxLength={100} value={query}
                        placeholder="회원 이름 · 이메일 · 인스타 아이디" onChange={event => onQuery(event.target.value)} />
                </div>
            </div>}
            {/* Pinned to the card's top-right corner, folded or not, like a toggle list's arrow. */}
            <button type="button" className="ac-ops-fold" aria-expanded={!folded} aria-controls={folded ? undefined : bodyId}
                aria-label={`${title} ${folded ? '펼치기' : '접기'}`} title={folded ? '펼치기' : '접기'}
                onClick={() => writeFold(storageKey, !folded)}>
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
        </div>
        {notice}
        {folded ? null : <div id={bodyId}>{children}</div>}
    </section>;
}
