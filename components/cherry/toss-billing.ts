import { loadToss } from '@/lib/services/toss/browser';
import { cherryStartPath } from './start-flow-state';

/** Opens the card registration window. Card numbers are entered at Toss, never on this site. */
export async function openTossBilling(input: {
    clientKey: string; customerKey: string; email: string | null; checkId: string | null;
}): Promise<void> {
    const toss = await loadToss();
    const origin = window.location.origin;
    // A failed card comes back to the same wording (`v`, `concept`, `plan`) it left from.
    const back = input.checkId
        ? `${cherryStartPath(input.checkId, null, new URLSearchParams(window.location.search))}&pay=failed`
        : '/cherry/home?pay=failed';
    await toss(input.clientKey).payment({ customerKey: input.customerKey }).requestBillingAuth({
        method: 'CARD', successUrl: `${origin}/api/cherry/toss/return`, failUrl: `${origin}${back}`,
        ...(input.email ? { customerEmail: input.email } : {}),
    });
}
