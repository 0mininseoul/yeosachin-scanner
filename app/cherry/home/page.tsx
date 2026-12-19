import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { cherryCycleMonths, type CherryProgressInput } from '@/components/cherry/after-pay';
import { cherryContactMail } from '@/components/cherry/contact-mail';
import { CherryHomeView, type CherryHomeRefund } from '@/components/cherry/home-view';
import { CherryBar, CherryFooter } from '@/components/cherry/shell';
import type { CherryWithdrawalPlan } from '@/components/cherry/withdrawal';
import { CHERRY_BROWSER_COOKIE, readCherryBrowserId } from '@/lib/services/cherry/browser-id';
import { noteCherryMember } from '@/lib/services/cherry/members';
import { cherryLinkMetadata } from '@/lib/services/cherry/link-preview';
import { isCherryDomainLive } from '@/lib/services/cherry/public-domain';
import { CherrySignIn } from '@/components/cherry/sign-in';
import { loadMemberOverview } from '@/lib/services/cherry/member';
import { assertNoDatabaseError, cherryRpc } from '@/lib/services/cherry/rpc';
import { cherryUser } from '@/lib/services/cherry/session';
import { cherryFirstCheckEstimate } from '@/lib/services/cherry/kst-dates';
import { loadCherrySettings, loadMemberSubscription, type CherrySubscription } from '@/lib/services/cherry/store';
import { claimVisitorTargetChecks } from '@/lib/services/cherry/target-checks';
import { isCherrySubscriptionSuspended } from '@/lib/services/cherry/target-reports';
import { supabaseAdmin } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

/** A text's link carries the member's landing as `?a=`, so its preview and tab talk about the same person. */
export async function generateMetadata({ searchParams }: { searchParams: Promise<{ a?: string | string[] }> }): Promise<Metadata> {
    return cherryLinkMetadata('home', await searchParams);
}

async function loadRefund(subscriptionId: string): Promise<CherryHomeRefund | null> {
    const { data, error } = await supabaseAdmin.from('cherry_refunds').select('amount_krw, status').eq('subscription_id', subscriptionId)
        .order('requested_at', { ascending: false }).limit(1);
    assertNoDatabaseError('home_refund', error);
    return data?.[0] ? { amountKrw: data[0].amount_krw, status: data[0].status } : null;
}

/** The latest charge, for the first step of the after-payment screen and its analytics event. */
async function loadPaid(subscription: CherrySubscription): Promise<CherryProgressInput['paid']> {
    const { data, error } = await supabaseAdmin.from('cherry_payments').select('amount_krw, cycle, paid_at').eq('subscription_id', subscription.id)
        .in('status', ['paid', 'partially_refunded']).order('cycle', { ascending: false }).limit(1);
    assertNoDatabaseError('home_paid', error);
    return data?.[0] ? {
        amountKrw: data[0].amount_krw, months: cherryCycleMonths(subscription), cycle: data[0].cycle, paidAt: data[0].paid_at ?? null,
    } : null;
}

async function loadProgress(subscription: CherrySubscription, nowMs: number) {
    const [paid, settings] = await Promise.all([loadPaid(subscription), loadCherrySettings()]);
    const firstCheckAt = subscription.baseline_at ? subscription.next_check_at : cherryFirstCheckEstimate(nowMs, settings.check_hour_kst);
    return { paid, firstCheckAt };
}


async function loadHome(userId: string) {
    const nowMs = Date.now();
    const subscription = await loadMemberSubscription(userId);
    const [overview, refund, renewalPriceKrw, suspended, progress] = subscription ? await Promise.all([
        loadMemberOverview(subscription), loadRefund(subscription.id), cherryRpc<number>('cherry_renewal_price', { p_subscription: subscription.id }),
        isCherrySubscriptionSuspended(subscription.id),
        ['preparing', 'active'].includes(subscription.status) ? loadProgress(subscription, nowMs) : null,
    ]) : [null, null, 0, false, null];
    return { subscription, overview, refund, renewalPriceKrw, nowMs, suspended, progress };
}

/** What leaving now would end. A Groble plan already set to stop is not charged again. */
async function withdrawalPlan(userId: string, subscription: CherrySubscription | null): Promise<CherryWithdrawalPlan> {
    if (!subscription || !['preparing', 'active', 'paused', 'past_due'].includes(subscription.status)) {
        // The rule cherry_withdraw_account keeps the contacts by; a failed read must not take the page down.
        return await cherryRpc<boolean>('cherry_operator_work_open', { p_user: userId }).catch(() => false) ? 'pending' : 'none';
    }
    return subscription.groble_cycle_months !== null && !subscription.cancel_at_period_end ? 'recurring' : 'running';
}

export default async function CherryHomePage({ searchParams }: { searchParams: Promise<{ pay?: string | string[] }> }) {
    const user = await cherryUser();
    if (!user) {
        return <>
            <main className="ch-column">
                <CherryBar />
                <CherrySignIn title="내 서비스" lead="등록할 때 쓴 카카오 계정으로 로그인해 주세요." redirectTo="/cherry/home" />
            </main>
            <CherryFooter live={isCherryDomainLive()} />
        </>;
    }
    const query = await searchParams;
    await noteCherryMember(user);
    // A sign-in from the landing comes here: lookups made signed out in this browser become the member's.
    await claimVisitorTargetChecks(user.id, { browserId: readCherryBrowserId((await cookies()).get(CHERRY_BROWSER_COOKIE)?.value), checkId: null });
    const home = await loadHome(user.id);
    const contactMail = cherryContactMail({ email: user.email, phone: home.subscription?.recipient_phone ?? null });
    const plan = await withdrawalPlan(user.id, home.subscription);
    return <>
        <main className="ch-column">
            <CherryBar signOut />
            <CherryHomeView {...home} pay={typeof query.pay === 'string' ? query.pay : null} contactMail={contactMail} />
        </main>
        <CherryFooter live={isCherryDomainLive()} withdrawal={{ plan, contactMail }} />
    </>;
}
