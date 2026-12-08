import { parseReservationSource } from './reservation-source.mjs';

/**
 * Where a visitor came from before an ID lookup, kept for the console's "ID 조회" list.
 * Shared by the landing (cherry.yeosachin.com), the start screen (yeosachin.com) and the lookup API.
 */
export const CHERRY_ENTRY_COOKIE = 'cherry_entry';
/** One day: a later visit from a new channel is not hidden behind a stale first touch. */
const MAX_AGE_SECONDS = 24 * 60 * 60;

export const cherryEntrySourceLabels = Object.freeze({
  meta_ad: '메타 광고',
  instagram: '인스타그램',
  threads: '스레드',
  google: '구글',
  naver: '네이버',
  daum: '다음',
  kakao: '카카오톡',
  x: 'X',
  everytime: '에타',
  facebook: '페이스북',
  other_referrer: '기타',
  direct: '직접 방문',
});

/** @typedef {keyof typeof cherryEntrySourceLabels} CherryEntrySource */
/**
 * What the visit itself said. Only utm tags, the ad arm and a referrer host are kept, never a full URL.
 * @typedef {{ utmSource?: string, utmMedium?: string, utmCampaign?: string, utmContent?: string, arm?: 'bf' | 'crush' | 'ex', ref?: string }} CherryEntry
 */

const ARM_LABELS = Object.freeze({ bf: '남친', crush: '짝남', ex: '전남친' });
const ARMS = new Set(Object.keys(ARM_LABELS));
const TAG = /^[a-z0-9][a-z0-9._-]{0,59}$/;
const HOST = /^[a-z0-9.-]{1,100}$/;
/** Entry field, its URL parameter (and stored tag name), and its short cookie key. */
const UTM_FIELDS = /** @type {const} */ ([
  ['utmSource', 'utm_source', 's'], ['utmMedium', 'utm_medium', 'm'],
  ['utmCampaign', 'utm_campaign', 'n'], ['utmContent', 'utm_content', 'c'],
]);

/** @param {unknown} value */
function tag(value) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().toLowerCase();
  return TAG.test(cleaned) ? cleaned : undefined;
}

/** @param {unknown} value @returns {'bf' | 'crush' | 'ex' | undefined} */
function arm(value) {
  return typeof value === 'string' && ARMS.has(value) ? /** @type {'bf' | 'crush' | 'ex'} */ (value) : undefined;
}

/** @param {string} host */
function isInternal(host) {
  return host === 'yeosachin.com' || host.endsWith('.yeosachin.com') || host === 'localhost' || host === '127.0.0.1';
}

/**
 * Sign-in and payment pages send the visitor back with their own host as the referrer (Kakao login, Supabase auth,
 * Groble, Toss); that says nothing about where the visit began.
 * @param {string} host
 */
function isRoundTrip(host) {
  const matches = (/** @type {string} */ domain) => host === domain || host.endsWith(`.${domain}`);
  return host === 'kauth.kakao.com' || host === 'accounts.kakao.com' || host === 'accounts.google.com'
    || matches('supabase.co') || matches('groble.im') || matches('tosspayments.com') || matches('toss.im');
}

/** @param {unknown} value @returns {string | undefined} */
function host(value) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.toLowerCase();
  return HOST.test(cleaned) && !isInternal(cleaned) && !isRoundTrip(cleaned) ? cleaned : undefined;
}

/** @param {string} referrer @returns {string | undefined} */
function referrerHost(referrer) {
  if (!referrer) return undefined;
  try {
    const url = new URL(referrer);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return host(url.hostname);
  } catch {
    return undefined;
  }
}

/** @param {CherryEntry} entry */
function isEmpty(entry) {
  return Object.keys(entry).length === 0;
}

/**
 * @param {(name: string) => unknown} read the value for a URL parameter / cookie key
 * @param {'url' | 'cookie'} keys
 * @param {unknown} entryArm
 * @param {string | undefined} ref
 * @returns {CherryEntry}
 */
function buildEntry(read, keys, entryArm, ref) {
  /** @type {CherryEntry} */
  const entry = {};
  for (const [field, param, short] of UTM_FIELDS) {
    const value = tag(read(keys === 'url' ? param : short));
    if (value) entry[field] = value;
  }
  const visitArm = arm(entryArm);
  if (visitArm) entry.arm = visitArm;
  if (ref) entry.ref = ref;
  return entry;
}

/**
 * Browser side: what this page view says about its visit.
 * @param {{ search: string, referrer: string, arm?: string | null }} visit
 * @returns {CherryEntry}
 */
export function cherryEntryFromVisit(visit) {
  const params = new URLSearchParams(visit.search);
  // As on the landing, a channel tag (utm_source=threads, say) outranks the ad arm: the link was shared there.
  const visitArm = parseReservationSource(params.get('utm_source')) ? undefined : visit.arm;
  return buildEntry(name => params.get(name), 'url', visitArm, referrerHost(visit.referrer));
}

/** @param {CherryEntry} entry */
export function encodeCherryEntry(entry) {
  const params = new URLSearchParams();
  for (const [field, , short] of UTM_FIELDS) if (entry[field]) params.set(short, /** @type {string} */ (entry[field]));
  if (entry.arm) params.set('a', entry.arm);
  if (entry.ref) params.set('r', entry.ref);
  // An empty visit is stored too, as "-": the first look was direct.
  return encodeURIComponent(params.toString() || '-');
}

/**
 * Anything unreadable is treated as no cookie at all; it never fails a lookup.
 * @param {string | null | undefined} value
 * @returns {CherryEntry | undefined}
 */
export function decodeCherryEntry(value) {
  if (typeof value !== 'string' || !value || value.length > 600) return undefined;
  let text;
  try {
    text = decodeURIComponent(value);
  } catch {
    return undefined;
  }
  if (text === '-') return {};
  const params = new URLSearchParams(text);
  const entry = buildEntry(name => params.get(name), 'cookie', params.get('a'), host(params.get('r')));
  // A cookie whose every field is unreadable counts as none, so it cannot hold a later visit back.
  return isEmpty(entry) ? undefined : entry;
}

/**
 * What is stored with a lookup and shown in the console: the utm tags, the ad arm (`v`) and the referrer host
 * (`ref`), under their URL names. Null when the visit said nothing.
 * @param {CherryEntry | undefined} entry
 * @returns {Record<string, string> | null}
 */
export function cherryEntryTags(entry) {
  if (!entry || isEmpty(entry)) return null;
  /** @type {Record<string, string>} */
  const tags = {};
  for (const [field, param] of UTM_FIELDS) if (entry[field]) tags[param] = /** @type {string} */ (entry[field]);
  if (entry.arm) tags.v = entry.arm;
  if (entry.ref) tags.ref = entry.ref;
  return tags;
}

/**
 * Console side: stored tags read back defensively, in a fixed order, e.g.
 * "utm_source=meta · utm_medium=paid_social · utm_campaign=cherry_ab_1124 · utm_content=c1_crush_v2 · v=crush".
 * @param {unknown} stored
 * @returns {string | null}
 */
export function cherryEntryTagsText(stored) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const record = /** @type {Record<string, unknown>} */ (stored);
  const parts = [];
  for (const [, param] of UTM_FIELDS) {
    const value = tag(record[param]);
    if (value) parts.push(`${param}=${value}`);
  }
  const storedArm = arm(record.v);
  if (storedArm) parts.push(`v=${storedArm}`);
  const ref = host(record.ref);
  if (ref) parts.push(`ref=${ref}`);
  return parts.length ? parts.join(' · ') : null;
}

/**
 * Cookie line for this visit, or null when an earlier one should stay: the first visit that says something wins,
 * and a visit that says nothing never replaces one that did. The parent domain lets the start screen on
 * yeosachin.com read what the landing on its subdomain saw.
 * @param {string | null | undefined} existing the current cookie value, if any
 * @param {CherryEntry} entry
 * @param {string} hostname
 */
export function cherryEntryCookieFor(existing, entry, hostname) {
  const earlier = decodeCherryEntry(existing);
  if (earlier && (!isEmpty(earlier) || isEmpty(entry))) return null;
  const shared = hostname === 'yeosachin.com' || hostname.endsWith('.yeosachin.com');
  return `${CHERRY_ENTRY_COOKIE}=${encodeCherryEntry(entry)}; Max-Age=${MAX_AGE_SECONDS}; Path=/; SameSite=Lax`
    + (shared ? '; Domain=yeosachin.com; Secure' : '');
}

/** @param {string} cookieHeader */
export function readCherryEntryCookie(cookieHeader) {
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === CHERRY_ENTRY_COOKIE) return rest.join('=');
  }
  return undefined;
}

/** @type {Readonly<Record<string, CherryEntrySource>>} */
const UTM_SOURCES = Object.freeze({
  google: 'google', naver: 'naver', daum: 'daum', kakao: 'kakao', kakaotalk: 'kakao',
  facebook: 'facebook', fb: 'facebook', instagram: 'instagram', twitter: 'x',
});

/** @param {string} host @returns {CherryEntrySource | undefined} */
function sourceFromHost(host) {
  const matches = (/** @type {string} */ domain) => host === domain || host.endsWith(`.${domain}`);
  if (/(^|\.)google\.[a-z.]{2,12}$/.test(host)) return 'google';
  if (matches('naver.com')) return 'naver';
  if (matches('daum.net')) return 'daum';
  if (matches('kakao.com')) return 'kakao';
  if (matches('threads.com') || matches('threads.net')) return 'threads';
  if (matches('instagram.com')) return 'instagram';
  if (matches('x.com') || matches('twitter.com') || host === 't.co') return 'x';
  if (matches('facebook.com') || host === 'fb.me') return 'facebook';
  if (matches('everytime.kr')) return 'everytime';
  return undefined;
}

/**
 * In-app browsers often send no referrer, so their user agent names the app. Threads ("Barcelona") is checked
 * before Instagram because its agent may mention Instagram too.
 * @param {string} userAgent
 * @returns {CherryEntrySource | undefined}
 */
function sourceFromUserAgent(userAgent) {
  if (/Barcelona/.test(userAgent)) return 'threads';
  if (/Instagram/.test(userAgent)) return 'instagram';
  if (/KAKAOTALK/i.test(userAgent)) return 'kakao';
  if (/FBAN|FBAV|FB_IAB/.test(userAgent)) return 'facebook';
  if (/NAVER\(inapp/.test(userAgent)) return 'naver';
  if (/DaumApps/.test(userAgent)) return 'daum';
  if (/ GSA\//.test(userAgent)) return 'google';
  return undefined;
}

/** @param {string | undefined} value */
function detail(value) {
  return value ? value.slice(0, 80) : null;
}

/**
 * @param {Readonly<Record<string, CherryEntrySource>>} table
 * @param {string | undefined} key
 * @returns {CherryEntrySource | undefined}
 */
function ownSource(table, key) {
  return key && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/** @type {Readonly<Record<string, CherryEntrySource>>} */
const RESERVATION_SOURCES = Object.freeze({ threads: 'threads', everytime: 'everytime', x: 'x', ig: 'instagram' });

/**
 * Server side. Order: a Meta ad tag, a channel tag, the referrer, the in-app browser, the older attribution
 * cookie, else a direct visit. `fbclid` is not used: Facebook adds it to organic links as well.
 * @param {{ entry?: CherryEntry, userAgent?: string | null, attribution?: { variant?: string, source?: string } }} input
 * @returns {{ source: CherryEntrySource, detail: string | null }}
 */
export function classifyCherryEntry(input) {
  const entry = input.entry ?? {};
  if (entry.utmSource === 'meta' || entry.utmMedium === 'paid_social' || entry.arm) {
    return { source: 'meta_ad', detail: detail([entry.arm, entry.utmContent].filter(Boolean).join(':')) };
  }
  if (entry.utmSource) {
    const reserved = parseReservationSource(entry.utmSource);
    // Own keys only: a tag such as "constructor" must not reach Object.prototype.
    const known = reserved ? RESERVATION_SOURCES[reserved] : ownSource(UTM_SOURCES, entry.utmSource);
    if (known) return { source: known, detail: detail(entry.utmContent) };
    return { source: 'other_referrer', detail: detail(`utm:${entry.utmSource}`) };
  }
  if (entry.ref) {
    const known = sourceFromHost(entry.ref);
    return known ? { source: known, detail: null } : { source: 'other_referrer', detail: detail(entry.ref) };
  }
  const app = sourceFromUserAgent(input.userAgent ?? '');
  if (app) return { source: app, detail: null };
  const attribution = input.attribution;
  const attributed = ownSource(RESERVATION_SOURCES, attribution?.source);
  if (attributed) return { source: attributed, detail: null };
  if (attribution?.variant && ARMS.has(attribution.variant)) return { source: 'meta_ad', detail: attribution.variant };
  return { source: 'direct', detail: null };
}

/**
 * Console label, e.g. "메타 광고 · 짝남 (c1_crush_v2)", "스레드", "기타 · www.bing.com".
 * @param {string | null | undefined} source
 * @param {string | null | undefined} entryDetail
 */
export function cherryEntryLabel(source, entryDetail) {
  if (!source || !Object.prototype.hasOwnProperty.call(cherryEntrySourceLabels, source)) return '기록 없음';
  const name = cherryEntrySourceLabels[/** @type {CherryEntrySource} */ (source)];
  if (!entryDetail) return name;
  if (source === 'meta_ad') {
    const [entryArm, content] = entryDetail.split(':');
    const armName = Object.prototype.hasOwnProperty.call(ARM_LABELS, entryArm) ? ARM_LABELS[/** @type {'bf' | 'crush' | 'ex'} */ (entryArm)] : null;
    const extra = armName ? content : entryDetail.replace(/^:/, '');
    return [name, armName].filter(Boolean).join(' · ') + (extra ? ` (${extra})` : '');
  }
  if (source === 'other_referrer') return `${name} · ${entryDetail}`;
  return `${name} (${entryDetail})`;
}
