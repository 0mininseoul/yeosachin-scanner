import { parseReservationSource } from './reservation-source.mjs';

/** Shared by the landing (cherry.yeosachin.com) and the subscription screens (yeosachin.com). */
export const CHERRY_ATTRIBUTION_COOKIE = 'cherry_attr';
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const VARIANTS = new Set(['bf', 'crush', 'ex']);

/**
 * The ad arm and the channel are kept apart the way pre-reservations keep them: a recognized
 * channel wins, and an arm counts only when the visit came without any channel tag.
 * @param {{ variant?: string | null, source?: string | null }} visit
 * @returns {{ variant?: 'bf' | 'crush' | 'ex', source?: ReturnType<typeof parseReservationSource> } | undefined}
 */
export function cherryAttribution(visit) {
  const source = parseReservationSource(visit.source ?? undefined);
  if (source) return { source };
  if (visit.variant && VARIANTS.has(visit.variant)) return { variant: /** @type {'bf' | 'crush' | 'ex'} */ (visit.variant) };
  return undefined;
}

/** @param {{ variant?: string, source?: string }} attribution */
export function encodeCherryAttribution(attribution) {
  return attribution.source ? `s-${attribution.source}` : attribution.variant ? `v-${attribution.variant}` : '';
}

/** @param {string | null | undefined} value */
export function decodeCherryAttribution(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^([sv])-([a-z]{1,12})$/.exec(value);
  if (!match) return undefined;
  return match[1] === 's' ? cherryAttribution({ source: match[2] }) : cherryAttribution({ variant: match[2] });
}

/**
 * Cookie line for the browser. The parent domain lets the subscription screens on yeosachin.com
 * read what the landing on its subdomain saw.
 * @param {{ variant?: string, source?: string }} attribution
 * @param {string} hostname
 */
export function cherryAttributionCookie(attribution, hostname) {
  const shared = hostname === 'yeosachin.com' || hostname.endsWith('.yeosachin.com');
  return `${CHERRY_ATTRIBUTION_COOKIE}=${encodeCherryAttribution(attribution)}; Max-Age=${MAX_AGE_SECONDS}; Path=/; SameSite=Lax`
    + (shared ? '; Domain=yeosachin.com; Secure' : '');
}
