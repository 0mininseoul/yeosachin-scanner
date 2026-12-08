/**
 * The earlybird discount ends at this instant: the earlybird_* offers stop at the same time (cherry_offers.ends_at)
 * and the list-price plans (regular_*) start. From then on the landing drops every mention of the discount.
 */
export const CHERRY_EARLYBIRD_ENDS_AT = Date.parse('2026-12-11T00:00:00+09:00');

const OFFER_LABEL = '\n          <p class="offer-label offer-label--private"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true">'
    + '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2"/><path d="M9.5 2.5h5"/></svg>'
    + '<span data-nosnippet>12월 10일까지 얼리버드 최대 35% 할인</span></p>';

/**
 * Exact strings of public/cherry/landing.html and what they become once the earlybird is over. Applied to the source
 * before the variant swaps, so 남친 in a new line still becomes 짝남 or 전남친. Each rule must match (see the test).
 */
export const AFTER_EARLYBIRD_COPY: readonly (readonly [from: string, to: string])[] = [
    // meta description, og:description, twitter:description
    [' 12월 10일까지 얼리버드 최대 35% 할인.">', '">'],
    // og:title, twitter:title
    [' · 12월 10일까지 얼리버드 최대 35% 할인">', '">'],
    ['체리 캐릭터와 12월 10일까지 얼리버드 최대 35% 할인">', '체리 캐릭터와 새 맞팔이 생기면 바로 알려드려요">'],
    // The hero and the closing section labels.
    [OFFER_LABEL, ''],
    ['\n          <p class="overline">얼리버드 할인 중</p>', ''],
    [' <b>12월 10일까지는 얼리버드 할인으로 최대 35% 저렴하게</b> 시작할 수 있어요.', ''],
    ['지금 등록해야<br>얼리버드 할인을<br>받을 수 있어요.', '지금 등록해야<br>새 맞팔을<br>바로 알 수 있어요.'],
    ['<p class="waitlist-lede">12월 10일까지 결제하면 얼리버드 할인으로 최대 35% 저렴하게 시작할 수 있어요.</p>',
        '<p class="waitlist-lede">남친이 맞팔하자마자 누군지 카톡으로 알려드려요.</p>'],
    ['<details><summary>얼리버드 할인은 언제까지인가요?</summary><p>12월 10일까지 결제하면 1개월 구독은 월 7,900원(21% 할인), '
        + '6개월 구독은 39,000원(35% 할인)으로 시작할 수 있어요. 언제든 해지할 수 있어요.</p></details>',
    '<details><summary>요금은 얼마인가요?</summary><p>1개월 구독은 월 10,000원, 6개월 구독은 60,000원이에요. 언제든 해지할 수 있어요.</p></details>'],
    ['<p class="dock-label"><span class="dock-when">12월 10일까지</span> <span class="dock-deal">얼리버드 최대 <b>35</b>% 할인</span></p>',
        '<p class="dock-label"><span class="dock-when">남친이 맞팔하자마자</span> <span class="dock-deal">누군지 알려드려요</span></p>'],
];

export function isCherryEarlybirdOver(now = Date.now()): boolean {
    return now >= CHERRY_EARLYBIRD_ENDS_AT;
}

/** The countdown boards (hero and floating bar) sit between these markers in the landing source. */
const COUNTDOWN_BLOCK = /\n[ \t]*<!-- earlybird-countdown -->[\s\S]*?<!-- \/earlybird-countdown -->/g;

/** The landing source without the discount copy and its countdown. */
export function dropEarlybirdCopy(html: string): string {
    return AFTER_EARLYBIRD_COPY.reduce((page, [from, to]) => page.replaceAll(from, to), html.replace(COUNTDOWN_BLOCK, ''));
}

/** After the variant swaps: the share cards whose pill named the discount have copies without it. */
export function withRegularShareImages(html: string): string {
    return html.replace(/https:\/\/yeosachin\.com\/cherry\/og(-crush|-ex)?\.jpg/g, (_, arm: string | undefined) =>
        `https://yeosachin.com/cherry/og${arm ?? ''}-regular.jpg`);
}

/**
 * The CDN keeps the earlybird page no later than the moment it ends: in the last 65 minutes (300s fresh
 * plus 3600s stale) the max-age is the whole seconds left, and the last second is not cached at all.
 */
export function cherryLandingCacheControl(now = Date.now()): string {
    const leftMs = CHERRY_EARLYBIRD_ENDS_AT - now;
    if (leftMs <= 0 || leftMs >= 3_900_000) return 'public, s-maxage=300, stale-while-revalidate=3600';
    if (leftMs < 1000) return 'private, no-store';
    return `public, s-maxage=${Math.min(300, Math.floor(leftMs / 1000))}`;
}
