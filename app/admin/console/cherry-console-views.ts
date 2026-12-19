import { NAMCHIN_ADMIN_CONSOLE_PATH } from '@/lib/contracts/admin-console';
import type { CommonConsoleView } from './console-common-nav';

/** Plain module so the server page can read the list (a 'use client' export would be a client reference there). */
export type CherryOwnView = 'overview' | 'service' | 'lookups' | 'subscriptions';
export type CherryConsoleView = CherryOwnView | CommonConsoleView;
export const CHERRY_OWN_VIEWS: readonly { view: CherryOwnView; label: string }[] = [
    { view: 'overview', label: '개요' }, { view: 'service', label: '서비스 운영' }, { view: 'lookups', label: 'ID 조회' }, { view: 'subscriptions', label: '구독 기록' },
];
export const CHERRY_CONSOLE_VIEWS: readonly CherryConsoleView[] = [...CHERRY_OWN_VIEWS.map(item => item.view), 'users', 'accounts'];
export const cherryConsoleHref = (view: CherryConsoleView) => `${NAMCHIN_ADMIN_CONSOLE_PATH}&view=${view}`;
