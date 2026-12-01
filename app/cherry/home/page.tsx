import { CherryHomeView, type CherryHomeRefund } from '@/components/cherry/home-view';
import { CherryBar } from '@/components/cherry/shell';
import { noteCherryMember } from '@/lib/services/cherry/members';
import { CherrySignIn } from '@/components/cherry/sign-in';
import { loadMemberOverview } from '@/lib/services/cherry/member';
import { assertNoDatabaseError, cherryRpc } from '@/lib/services/cherry/rpc';
import { cherryUser } from '@/lib/services/cherry/session';
import { cherryFirstCheckEstimate } from '@/lib/services/cherry/kst-dates';
import { loadCherrySettings, loadMemberSubscription, type CherrySubscription } from '@/lib/services/cherry/store';
import { isCherrySubscriptionSuspended } from '@/lib/services/cherry/target-reports';
import { supabaseAdmin } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

async function loadRefund(subscriptionId: string): Promise<CherryHomeRefund | null> {
    const { data, error } = await supabaseAdmin.from('cherry_refunds').select('amount_krw, status').eq('subscription_id', subscriptionId)
        .order('requested_at', { ascending: false }).limit(1);
    assertNoDatabaseError('home_refund', error);
    return data?.[0] ? { amountKrw: data[0].amount_krw, status: data[0].status } : null;
}

/** The latest charge, for the first step of the after-payment screen. */
async function loadPaid(subscription: CherrySubscription): Promise<{ amountKrw: number; months: number } | null> {
    const { data, error } = await supabaseAdmin.from('cherry_payments').select('amount_krw').eq('subscription_id', subscription.id)
        .in('status', ['paid', 'partially_refunded']).order('cycle', { ascending: false }).limit(1);
    assertNoDatabaseError('home_paid', error);
    // Groble subscriptions carry their billing cycle once the billing track adds it; a pass is one month.
    const months = Number((subscription as unknown as Record<string, unknown>).groble_cycle_months ?? 1) || 1;
    return data?.[0] ? { amountKrw: data[0].amount_krw, months } : null;
}

async function loadProgress(subscription: CherrySubscription, nowMs: number) {
    const [paid, settings] = await Promise.all([loadPaid(subscription), loadCherrySettings()]);
    const firstCheckAt = subscription.baseline_at ? subscription.next_check_at : cherryFirstCheckEstimate(nowMs, settings.check_hour_kst);
    return { paid, firstCheckAt };
}

function kakaoChannelUrl(): string | null {
    const url = process.env.NEXT_PUBLIC_CHERRY_KAKAO_CHANNEL_URL?.trim();
    return url && /^https:\/\/pf\.kakao\.com\/[\w-]+(?:\/friend)?$/.test(url) ? url : null;
}

async function loadHome(userId: string) {
    const nowMs = Date.now();
    const subscription = await loadMemberSubscription(userId);
    const [overview, refund, renewalPriceKrw, suspended, progress] = subscription ? await Promise.all([
        loadMemberOverview(subscription), loadRefund(subscription.id), cherryRpc<number>('cherry_renewal_price', { p_subscription: subscription.id }),
        isCherrySubscriptionSuspended(subscription.id),
        ['preparing', 'active'].includes(subscription.status) ? loadProgress(subscription, nowMs) : null,
    ]) : [null, null, 0, false, null];
    return { subscription, overview, refund, renewalPriceKrw, nowMs, suspended, progress, channelUrl: kakaoChannelUrl() };
}

export default async function CherryHomePage({ searchParams }: { searchParams: Promise<{ pay?: string | string[] }> }) {
    const user = await cherryUser();
    if (!user) {
        return <main className="ch-column">
            <CherryBar />
            <CherrySignIn title="내 서비스" lead="등록할 때 쓴 카카오 계정으로 로그인해 주세요." redirectTo="/cherry/home" />
        </main>;
    }
    const query = await searchParams;
    await noteCherryMember(user);
    const home = await loadHome(user.id);
    return <main className="ch-column">
        <CherryBar />
        <CherryHomeView {...home} pay={typeof query.pay === 'string' ? query.pay : null} />
    </main>;
}
