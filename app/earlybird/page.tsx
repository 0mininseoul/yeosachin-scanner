import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { TopBar, CaseCard, Eyebrow } from '@/components/case-ui';
import { NOINDEX_METADATA } from '@/lib/services/seo/discovery';
import { createClient } from '@/lib/supabase/server';
import { hasMultipleAwaitingEarlybirdDeliveries } from '@/lib/services/earlybird/awaiting-delivery';
import { loadLatestEarlybirdOrder } from '@/lib/services/earlybird/order-status';
import { earlybirdStatusNavigationTarget } from '@/lib/services/earlybird/payment-pending-status-refresh';
import { earlybirdReturnPath, earlybirdReturnSelection } from '@/lib/services/earlybird/return-path';
import { EarlybirdStatus } from './earlybird-status';
import { requireActiveAccountSession } from '@/lib/services/identity/account-principal-store';
import queueStyles from './analysis-queue.module.css';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
    ...NOINDEX_METADATA,
    title: '얼리버드 사전 구매 현황 - AI 위장 여사친 판독기',
};

export default async function EarlybirdPage({
    searchParams,
}: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    const params = await searchParams;
    const selection = earlybirdReturnSelection(params.plan, params.orderId);
    const supabase = await createClient();
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user) {
        const path = earlybirdReturnPath(selection);
        redirect(`/login?${new URLSearchParams({ redirectTo: path })}`);
    }

    try {
        await requireActiveAccountSession(user);
    } catch {
        redirect('/login?error=account_unavailable');
    }

    const { planId, orderId } = selection;
    let order = null;
    if (params.orderId !== undefined) {
        if (!orderId || !planId) notFound();
        order = await loadLatestEarlybirdOrder(user.id, planId, orderId);
        if (!order || order.orderId !== orderId || order.planId !== planId) notFound();
    } else {
        let multipleOrders = false;
        try {
            multipleOrders = await hasMultipleAwaitingEarlybirdDeliveries(user.id, planId);
            if (!multipleOrders) order = await loadLatestEarlybirdOrder(user.id, planId);
        } catch {
            order = null;
        }
        if (multipleOrders) redirect('/mypage');
    }

    // A paid return with a durable request id already has an owner-scoped
    // destination. Redirect from the server so the return page never paints
    // an intermediate "preparing" card while the client waits for effects.
    const immediateTarget = order
        ? earlybirdStatusNavigationTarget(order)
        : null;
    if (immediateTarget) redirect(immediateTarget);

    return (
        <div className={`min-h-dvh ${queueStyles.page}`}>
            <TopBar />
            <main className={`mx-auto max-w-[500px] px-5 pb-16 pt-10 ${queueStyles.content}`}>
                {order ? (
                    <EarlybirdStatus
                        order={order}
                    />
                ) : (
                    <>
                        <Eyebrow>얼리버드 사전 구매 현황</Eyebrow>
                        <h1 className="mt-3 text-[26px] font-extrabold tracking-tight text-fg">
                            확인할 내역이 없습니다
                        </h1>
                        <CaseCard className="mt-8 p-5">
                            <p className="text-[13px] leading-relaxed text-fg-dim">
                                결제 직후라면 잠시 뒤 다시 확인해주세요.
                            </p>
                        </CaseCard>
                        <Link
                            href="/analyze"
                            className="mt-5 block text-center text-[13px] font-semibold text-blood"
                        >
                            사전 구매 페이지로 이동
                        </Link>
                    </>
                )}
            </main>
        </div>
    );
}
