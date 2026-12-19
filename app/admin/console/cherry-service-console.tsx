'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { CommonUserScope } from '@/lib/contracts/admin-common-users';
import { NAMCHIN_ADMIN_CONSOLE_PATH } from '@/lib/contracts/admin-console';
import type { CherryAdminAction } from '@/lib/services/cherry/admin';
import { CherryLookupsView } from './cherry-lookups-view';
import { CherryOverviewView } from './cherry-overview-view';
import { CherryServiceOps, type CherryOverview } from './cherry-service-ops';
import { ConsoleWorkspaceSwitch } from './console-workspace-switch';
import { ErrorNotice, Loading } from './console-ui';
import { CherrySubscriptionsView } from './cherry-records-console';
import { ApifyAccountsPanel } from './apify-inventory';
import { CommonUsersView, parseCommonUsersTab, type CommonUsersTab } from './common-users-view';
import { COMMON_USERS_DESCRIPTION, COMMON_VIEW_TITLE, ConsoleCommonNav } from './console-common-nav';
import { CHERRY_OWN_VIEWS, cherryConsoleHref, type CherryConsoleView } from './cherry-console-views';

export const CHERRY_SERVICE_CONSOLE_PATH = `${NAMCHIN_ADMIN_CONSOLE_PATH}&view=service`;
const VIEWS = CHERRY_OWN_VIEWS;
export type { CherryConsoleView };
const DESCRIPTION: Record<CherryConsoleView, string> = {
    overview: '체리 방문, 가입, 결제와 운영 원가를 확인합니다.',
    service: '스위치와 예산을 보고, 쌓인 일을 처리합니다.',
    lookups: '랜딩에서 입력한 인스타그램 아이디와 그 계정의 팔로워·팔로잉 수를 입력 순서대로 봅니다.',
    subscriptions: '구독과 회차별 결제를 변형·유입 경로와 함께 봅니다.',
    users: COMMON_USERS_DESCRIPTION,
    accounts: '두 서비스가 함께 쓰는 Apify 계정의 잔액 스냅샷과 배차 상태',
};

const OUTCOMES: Record<string, string> = {
    done: '반영했습니다.', queued: '다시 확인하도록 예약했습니다.', running: '지금 확인 중입니다.', not_allowed: '지금 상태에서는 할 수 없습니다.',
    user_not_found: '해당 이메일의 회원이 없습니다.', username_invalid: '아이디 형식을 확인하세요.', checking: '계정을 확인하고 있습니다. 1분 뒤 다시 누르세요.',
    granted: '무료 이용권을 시작했습니다.', already_subscribed: '이미 이용 중인 회원입니다.', limited: '조회 한도를 넘었습니다.',
    payment_unavailable: '토스 설정이 없습니다.', offer_in_use: '이 요금을 약속받은 회원이 있어 금액을 바꿀 수 없습니다. 새 혜택을 추가하세요.', invalid: '지급할 수 없는 상태입니다.',
    groble_manual: '그로블 결제는 그로블 대시보드에서 환불한 뒤 완료로 표시하세요.', phone_invalid: '휴대폰 번호 형식을 확인하세요.',
    not_found: '사전예약 명단에 없는 번호입니다.', not_claimed: '이 예약에 연결된 회원이 없습니다.',
    confirmed: '이미 결제에 쓰인 예약이라 풀 수 없습니다. 회원과 결제를 직접 확인하세요.',
};

export function CherryServiceConsole({ view = 'service', initialTab, initialUsersScope }: {
    view?: CherryConsoleView;
    initialTab?: string;
    initialUsersScope?: CommonUserScope;
}) {
    const [usersTab, setUsersTab] = useState<CommonUsersTab>(() => parseCommonUsersTab(initialTab));
    const [refreshVersion, setRefreshVersion] = useState(0);
    const changeUsersTab = (next: CommonUsersTab) => {
        setUsersTab(next);
        const url = new URL(window.location.href);
        url.searchParams.set('view', 'users');
        url.searchParams.set('tab', next);
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    };
    const common = view === 'users' || view === 'accounts';
    const [overview, setOverview] = useState<CherryOverview | null>(null);
    const [failed, setFailed] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        try {
            const response = await fetch('/api/admin/cherry', { cache: 'no-store' });
            if (!response.ok) throw new Error('unavailable');
            setOverview(await response.json() as CherryOverview);
            setFailed(false);
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => {
        if (view !== 'service') return;
        // The first load also sets state from an external system.
        const timer = setTimeout(() => void load(), 0);
        return () => clearTimeout(timer);
    }, [load, view]);

    const act = async (action: CherryAdminAction, confirmText?: string) => {
        if (busy || (confirmText && !window.confirm(confirmText))) return;
        setBusy(true);
        setMessage(null);
        try {
            const response = await fetch('/api/admin/cherry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action), cache: 'no-store' });
            const data = await response.json() as { outcome?: string };
            setMessage(response.ok ? OUTCOMES[data.outcome ?? ''] ?? `결과: ${data.outcome}` : '처리하지 못했습니다.');
            await load();
        } catch {
            setMessage('처리하지 못했습니다.');
        }
        setBusy(false);
    };

    return <div className="ac-app ac-namchin">
        <aside className="ac-side">
            <Link className="ac-brand" href={CHERRY_SERVICE_CONSOLE_PATH}>
                <Image src="/cherry/logo.png" className="ac-namchin-mark" alt="" width={34} height={34} unoptimized />
                <span><b>체리</b><small>운영 콘솔</small></span>
            </Link>
            <nav className="ac-nav" aria-label="콘솔 메뉴">
                <div className="ac-nav-label">운영</div>
                {VIEWS.map(item => <Link key={item.view} className={`ac-nav-btn${item.view === view ? ' is-active' : ''}`}
                    href={`${NAMCHIN_ADMIN_CONSOLE_PATH}&view=${item.view}`} aria-current={item.view === view ? 'page' : undefined}>{item.label}</Link>)}
                <Link className="ac-nav-btn" href={NAMCHIN_ADMIN_CONSOLE_PATH}>사전 예약 명단</Link>
            </nav>
            <div className="ac-side-bottom">
                <ConsoleCommonNav active={common ? view : null} href={cherryConsoleHref} />
                <ConsoleWorkspaceSwitch active="namchin" />
            </div>
        </aside>
        <main className={`ac-main${view === 'users' && usersTab === 'table' ? ' is-fixed' : ''}`}><div className="ac-wrap">
            <header className="ac-top">
                <div>
                    <div className="ac-crumb"><span>운영 콘솔</span><span aria-hidden="true">/</span><span>체리(남친 맞팔 알리미)</span></div>
                    <h1>{common ? COMMON_VIEW_TITLE[view] : VIEWS.find(item => item.view === view)?.label}</h1>
                    <p>{DESCRIPTION[view]}</p>
                </div>
                {view === 'service' ? <button type="button" className="ac-btn" onClick={() => void load()}>새로고침</button>
                    : common ? <button type="button" className="ac-btn" onClick={() => setRefreshVersion(value => value + 1)}>새로고침</button> : null}
            </header>
            {view === 'overview' ? <CherryOverviewView /> : null}
            {view === 'lookups' ? <CherryLookupsView /> : null}
            {view === 'users' ? <CommonUsersView tab={usersTab} onTabChange={changeUsersTab} refreshVersion={refreshVersion}
                onRefresh={() => setRefreshVersion(value => value + 1)} initialScope={initialUsersScope} /> : null}
            {view === 'accounts' ? <ApifyAccountsPanel refreshVersion={refreshVersion} /> : null}
            {view === 'subscriptions' ? <CherrySubscriptionsView /> : null}
            {view === 'service' ? <>
            <ErrorNotice message={failed ? '운영 정보를 불러오지 못했습니다.' : null} onRetry={() => void load()} />
            {message ? <p className="ac-alert" role="status">{message}</p> : null}
            {!overview ? (failed ? null : <Loading label="불러오는 중…" />) : <CherryServiceOps overview={overview} busy={busy} act={act} reload={() => void load()} />}
            </> : null}
        </div></main>
    </div>;
}
