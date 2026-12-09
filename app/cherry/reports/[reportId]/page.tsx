import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { CherryMutualReportView, CherryReportView, CherrySuspendedReport } from '@/components/cherry/report-view';
import { CherryBar } from '@/components/cherry/shell';
import { CherrySignIn } from '@/components/cherry/sign-in';
import { loadMemberReport } from '@/lib/services/cherry/member';
import { loadMutualReport } from '@/lib/services/cherry/mutual-report';
import { cherryLinkMetadata } from '@/lib/services/cherry/link-preview';
import { cherryReportReader } from '@/lib/services/cherry/report-access';
import { isCherrySubscriptionSuspended } from '@/lib/services/cherry/target-reports';
import { cherryUser } from '@/lib/services/cherry/session';

export const dynamic = 'force-dynamic';
/** The report card names no one; only the tab title follows the link's `?a=` (see cherryLinkMetadata). */
export async function generateMetadata({ searchParams }: { searchParams: Promise<{ a?: string | string[] }> }): Promise<Metadata> {
    return cherryLinkMetadata('report', await searchParams);
}

export default async function CherryReportPage({ params }: { params: Promise<{ reportId: string }> }) {
    const { reportId } = await params;
    if (!z.string().uuid().safeParse(reportId).success) notFound();
    const user = await cherryUser();
    if (!user) {
        return <main className="ch-column">
            <CherryBar />
            <CherrySignIn title="새 맞팔 리포트" lead="알림을 받은 카카오 계정으로 로그인하면 볼 수 있어요." redirectTo={`/cherry/reports/${reportId}`} />
        </main>;
    }
    // A console operator reads any member's report as that member; everyone else reads only their own.
    const reader = await cherryReportReader(user.id, { subscriptionOrReport: reportId });
    const bar = <>
        <CherryBar link={{ href: '/cherry/home', label: '내 서비스' }} />
        {reader === user.id ? null : <p className="ch-note" role="status" style={{ margin: '4px 0 12px' }}>운영자 보기 · 다른 회원의 리포트예요</p>}
    </>;
    // A subscription id opens its one mutual report page; a report id opens that day's new-mutual details.
    const mutual = await loadMutualReport(reportId, reader);
    if (mutual) return <div className="ch-report"><main className="ch-column">{bar}<CherryMutualReportView subscriptionId={reportId} report={mutual} /></main></div>;
    const data = await loadMemberReport(reportId, reader);
    // Often signed in with another account (the analyzer's): offer the Kakao sign-in right here, not a dead end.
    if (!data) {
        return <main className="ch-column">
            {bar}
            <CherrySignIn title="지금 계정으로는 볼 수 없는 리포트예요" lead="다른 카카오 계정으로 로그인돼 있다면, 알림을 받은 계정으로 다시 로그인해 주세요."
                redirectTo={`/cherry/reports/${reportId}`} switchAccount />
            <div className="ch-form" style={{ marginTop: 10 }}><Link href="/cherry/home" className="ch-button ch-button--quiet">내 서비스로 가기</Link></div>
        </main>;
    }
    // Checked on every open, so an old link stops working the moment the account is reported.
    if (await isCherrySubscriptionSuspended(data.report.subscription_id)) {
        return <div className="ch-report"><main className="ch-column">{bar}<CherrySuspendedReport /></main></div>;
    }
    return <div className="ch-report"><main className="ch-column">
        {bar}
        <CherryReportView data={data} imagePath={(eventId, index) => `/api/cherry/images/${eventId}/${index}`} />
    </main></div>;
}
