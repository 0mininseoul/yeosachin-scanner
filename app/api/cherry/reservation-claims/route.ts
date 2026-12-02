import { reservationClaimRequestSchema } from '@/lib/services/cherry/contracts';
import { cherryIpHash } from '@/lib/services/cherry/ip-hash';
import { cherryRpc } from '@/lib/services/cherry/rpc';
import { cherryJson, readCherryMutation, requireCherryMember } from '@/lib/services/cherry/session';
import { normalizeKoreanMobileNumber } from '@/lib/services/identity/phone-number';

/**
 * Links a pre-reservation to the signed-in member by the reserved phone number, without an SMS code.
 * Each member and each address may try five times a KST day; a number in use is not attributed to anyone.
 */
export async function POST(request: Request) {
    const mutation = await readCherryMutation(request, 512);
    if (!mutation.ok) return mutation.response;
    const parsed = reservationClaimRequestSchema.safeParse(mutation.body);
    const phone = parsed.success ? normalizeKoreanMobileNumber(parsed.data.phone) : null;
    if (!phone) return cherryJson({ code: 'INVALID_PHONE' }, 400);
    const member = await requireCherryMember();
    if (!member.ok) return member.response;
    try {
        const result = await cherryRpc<{ outcome: 'claimed' | 'in_use' | 'not_found' | 'limited' }>('cherry_claim_reservation_by_phone', {
            p_user: member.userId, p_phone: phone, p_ip_hash: cherryIpHash(request),
        });
        return cherryJson({ outcome: result.outcome });
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
