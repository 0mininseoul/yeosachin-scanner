import { cookies } from 'next/headers';
import { z } from 'zod';
import { CHERRY_BROWSER_COOKIE, readCherryBrowserId } from '@/lib/services/cherry/browser-id';
import { noteCherryMember, noteCherryMemberPage } from '@/lib/services/cherry/members';
import { claimVisitorTargetChecks } from '@/lib/services/cherry/target-checks';
import { CHERRY_ATTRIBUTION_COOKIE, decodeCherryAttribution } from '@/public/cherry/attribution.mjs';
import { CherryBar } from '@/components/cherry/shell';
import { CherryStartFlow } from '@/components/cherry/start-flow';
import { cherryInitialTerm, cherryStartPageRecord, cherryStartStep, cherryStartSubject } from '@/components/cherry/start-flow-state';
import { cherrySalesOpenFor } from '@/lib/services/cherry/checkout';
import { resolveCherryPlanOffers, type CherryPlanOffers } from '@/lib/services/cherry/offers';
import { cherryUser } from '@/lib/services/cherry/session';

export const dynamic = 'force-dynamic';

type Query = Record<'check' | 'username' | 'step' | 'plan' | 'pay' | 'v' | 'concept' | 'utm_source', string | string[] | undefined>;

const one = (value: string | string[] | undefined) => typeof value === 'string' ? value : null;

export default async function CherryStartPage({ searchParams }: { searchParams: Promise<Partial<Query>> }) {
    const query = await searchParams;
    const check = z.string().uuid().safeParse(query.check);
    const jar = await cookies();
    const attributionCookie = jar.get(CHERRY_ATTRIBUTION_COOKIE)?.value;
    // Wording follows the link's ad arm, then an organic landing's concept, then the landing cookie.
    const linkVariant = one(query.v);
    const visit = {
        variant: linkVariant ? decodeCherryAttribution(`v-${linkVariant}`)?.variant ?? null : null,
        concept: one(query.concept),
        cookieVariant: decodeCherryAttribution(attributionCookie)?.variant ?? null,
    };
    const subject = cherryStartSubject(visit);
    const username = one(query.username)?.trim().slice(0, 120) || null;
    let user: Awaited<ReturnType<typeof cherryUser>> = null;
    let offers: CherryPlanOffers | null = null;
    let salesOpen = false;
    try {
        user = await cherryUser();
        if (user) {
            await noteCherryMember(user, attributionCookie);
            // The page this visit came through words the member's texts later (see cherryNoticeArm).
            await noteCherryMemberPage(user.id, cherryStartPageRecord(visit));
        }
        [salesOpen, offers] = await Promise.all([
            cherrySalesOpenFor(user?.id ?? null),
            // A visitor sees the card too (everyone's prices); login may then bring a reservation price.
            // Without plans the card says registration is closed; the free check still works.
            resolveCherryPlanOffers(user?.id ?? null).catch(() => null),
            // Lookups made signed out in this browser, and the one this sign-in came back to, become the member's.
            user ? claimVisitorTargetChecks(user.id, {
                browserId: readCherryBrowserId(jar.get(CHERRY_BROWSER_COOKIE)?.value), checkId: check.success ? check.data : null,
            }) : Promise.resolve(),
        ]);
    } catch {
        // Without settings nothing can be sold, so the closed screen is the safe answer.
        salesOpen = false;
    }
    return <main className="ch-column">
        <CherryBar link={user ? { href: '/cherry/home', label: '내 서비스' } : undefined} />
        <CherryStartFlow signedIn={user !== null} salesOpen={salesOpen} offers={offers} email={user?.email ?? null}
            initialCheckId={check.success ? check.data : null} initialUsername={check.success ? null : username}
            initialStep={cherryStartStep(one(query.step))} initialTerm={cherryInitialTerm(one(query.plan))}
            paymentFailed={query.pay === 'failed'} subject={subject} />
    </main>;
}
