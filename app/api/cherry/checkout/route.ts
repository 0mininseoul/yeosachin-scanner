import { cookies } from 'next/headers';
import { beginCherryCheckout } from '@/lib/services/cherry/checkout';
import { CHERRY_ATTRIBUTION_COOKIE, decodeCherryAttribution } from '@/public/cherry/attribution.mjs';
import { checkoutRequestSchema } from '@/lib/services/cherry/contracts';
import { cherryJson, readCherryMutation, requireCherryMember } from '@/lib/services/cherry/session';

export async function POST(request: Request) {
    const mutation = await readCherryMutation(request);
    if (!mutation.ok) return mutation.response;
    const parsed = checkoutRequestSchema.safeParse(mutation.body);
    if (!parsed.success) return cherryJson({ code: 'INVALID' }, 400);
    const member = await requireCherryMember();
    if (!member.ok) return member.response;
    try {
        // The landing visit (ad arm or channel) travels in a first-party cookie shared with the subdomain.
        const attribution = decodeCherryAttribution((await cookies()).get(CHERRY_ATTRIBUTION_COOKIE)?.value) ?? {};
        const { targetCheckId, offerCode, expectedAmountKrw, termsVersion, kakaoPay } = parsed.data;
        return cherryJson(await beginCherryCheckout(member.userId, { targetCheckId, offerCode, expectedAmountKrw, termsVersion, ...(kakaoPay ? { kakaoPay } : {}) }, attribution));
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
