import Link from 'next/link';
import { notFound } from 'next/navigation';
import { adminOrderDetailPath, isAdminConsoleId } from '@/lib/contracts/admin-console';
import { requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { NOINDEX_METADATA } from '@/lib/services/seo/discovery';
import { CustomerProgress } from './customer-progress';

export const dynamic = 'force-dynamic';
export const metadata = { ...NOINDEX_METADATA, title: '고객 분석 진행 화면 — 운영' };

export default async function OperatorOrderProgressPage({ params }: { params: Promise<{ orderId: string }> }) {
    const { orderId } = await params;
    if (!isAdminConsoleId(orderId)) notFound();
    const operator = await requireConsoleOperator();
    if (!operator.ok) {
        return <main className="mx-auto max-w-[460px] px-5 pt-8">
            <p>{operator.response.status === 503 ? '운영자 권한을 확인하지 못했습니다.' : '운영자 계정으로 로그인해야 볼 수 있습니다.'}</p>
            <Link className="mt-4 inline-block underline" href={adminOrderDetailPath(orderId)}>주문 감사로 돌아가기</Link>
        </main>;
    }

    return <>
        <aside className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-panel px-5 py-2.5 text-[13px] text-fg-dim">
            <span>운영 콘솔 · 고객 화면 실시간 조회</span>
            <Link className="underline" href={adminOrderDetailPath(orderId)}>주문 감사로 돌아가기</Link>
        </aside>
        <CustomerProgress key={orderId} orderId={orderId} />
    </>;
}
