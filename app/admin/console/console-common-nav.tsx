import Link from 'next/link';

/** Menus both consoles keep at the foot of the sidebar, above 서비스 전환: they cover both services. */
export type CommonConsoleView = 'accounts' | 'users';
export const COMMON_CONSOLE_VIEWS: readonly CommonConsoleView[] = ['accounts', 'users'];
export const COMMON_VIEW_TITLE: Record<CommonConsoleView, string> = { accounts: 'Apify 계정', users: '유저' };
export const COMMON_USERS_DESCRIPTION = '위장여사친판독기와 체리 유저를 한곳에서 봅니다 · 두 서비스를 모두 쓴 사람은 1명으로 셉니다';

export function CommonNavIcon({ view }: { view: CommonConsoleView }) {
    const common = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
    return view === 'users'
        ? <svg {...common}><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8" /></svg>
        : <svg {...common}><rect x="2" y="6" width="20" height="13" rx="2" /><path d="M2 10h20M6 15h4" /></svg>;
}

/** Buttons when the console switches views itself (onSelect), links otherwise (href). */
export function ConsoleCommonNav({ active, onSelect, href, counts = {} }: {
    active: CommonConsoleView | null;
    onSelect?: (view: CommonConsoleView) => void;
    href?: (view: CommonConsoleView) => string;
    counts?: Partial<Record<CommonConsoleView, number>>;
}) {
    return <nav className="ac-nav ac-nav-common" aria-label="공통 메뉴">
        <div className="ac-nav-label">공통 · 두 서비스</div>
        {COMMON_CONSOLE_VIEWS.map(view => {
            const className = `ac-nav-btn${active === view ? ' is-active' : ''}`;
            const content = <><CommonNavIcon view={view} />{COMMON_VIEW_TITLE[view]}
                {counts[view] ? <span className="ac-nav-count">{counts[view]}</span> : null}</>;
            return onSelect || !href
                ? <button key={view} type="button" className={className} aria-current={active === view ? 'page' : undefined}
                    onClick={() => onSelect?.(view)}>{content}</button>
                : <Link key={view} className={className} href={href(view)} aria-current={active === view ? 'page' : undefined}>{content}</Link>;
        })}
    </nav>;
}
