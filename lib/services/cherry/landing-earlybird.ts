/**
 * The landing names a registration deadline and counts down to it. Registration itself stays open (owner decision
 * 2026-12-08); only the copy and the share cards change at each moment.
 *
 * - until CHERRY_EARLYBIRD_ENDS_AT (12/11 14:00 KST): "12월 11일 오후 2시 신규 등록 마감" — the source copy. The hero pill
 *   and the floating bar say "신규 등록이 곧 마감돼요" instead (owner decision 2026-12-09); the countdown names the date.
 *   The earlybird prices end at the same instant (cherry_offers earlybird_* ends_at, regular_* starts_at).
 * - until CHERRY_EXTENDED_DEADLINE_AT (12/31 23:59 KST): "12월 31일까지 신규 등록 특별 연장".
 * - after that: no deadline and no countdown.
 *
 * Discounts are named only in the FAQ, and only while the earlybird lasts.
 */
export const CHERRY_EARLYBIRD_ENDS_AT = Date.parse('2026-12-11T14:00:00+09:00');
export const CHERRY_EXTENDED_DEADLINE_AT = Date.parse('2027-01-01T00:00:00+09:00');

export type CherryLandingPhase = 'deadline' | 'extended' | 'open';

export function cherryLandingPhase(now = Date.now()): CherryLandingPhase {
    if (now < CHERRY_EARLYBIRD_ENDS_AT) return 'deadline';
    return now < CHERRY_EXTENDED_DEADLINE_AT ? 'extended' : 'open';
}

const DEADLINE_LABEL = '12월 11일 오후 2시 신규 등록 마감';
const SOON_LABEL = '신규 등록이 곧 마감돼요';
const EXTENDED_LABEL = '12월 31일까지 신규 등록 특별 연장';
const pill = (label: string) => '\n          <p class="offer-label offer-label--private"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true">'
    + '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2"/><path d="M9.5 2.5h5"/></svg>'
    + `<span data-nosnippet>${label}</span></p>`;
/** The waitlist pill keeps the date; the hero pill says it is closing soon. */
const LABEL_PILL = pill(DEADLINE_LABEL);
const HERO_PILL = pill(SOON_LABEL);
const EARLYBIRD_FAQ = '<details><summary>얼리버드 할인은 언제까지인가요?</summary><p>12월 11일 오후 2시까지 결제하면 1개월 구독은 월 7,900원(21% 할인), '
    + '6개월 구독은 39,000원(35% 할인)으로 시작할 수 있어요. 언제든 해지할 수 있어요.</p></details>';
const REGULAR_FAQ = '<details><summary>요금은 얼마인가요?</summary><p>1개월 구독은 월 10,000원, 6개월 구독은 60,000원이에요. 언제든 해지할 수 있어요.</p></details>';
const MISSED_TITLE = '<h2 id="missed-title">12월 11일 오후 2시,<br>신규 등록이 닫혀요<br><em>지금 등록해야 알 수 있어요</em></h2>';
const MISSED_BODY = '<p>체리는 <b>12월 11일 오후 2시에 신규 등록을 마감</b>하고, 그 뒤로는 당분간 새로 등록할 수 없어요. '
    + '등록하지 않으면 남친이 누구랑 맞팔하든 모르고 지나가요.</p>';
const WAITLIST_LEDE = '<p class="waitlist-lede">12월 11일 오후 2시가 지나면 당분간 신규 등록을 받지 않아요.</p>';
const DOCK_LABEL = `<p class="dock-label"><span class="dock-when">12월 11일 오후 2시</span> <span class="dock-deal">${SOON_LABEL}</span></p>`;

/**
 * Exact strings of public/cherry/landing.html and what they become once the first deadline passes. Applied to the
 * source before the variant swaps, so 남친 in a new line still becomes 짝남 or 전남친. Each rule must match (see the test).
 * The label is replaced everywhere it appears: meta tags, share-card alt text and the waitlist pill; the hero pill
 * names the extension too.
 */
export const EXTENDED_COPY: readonly (readonly [from: string, to: string])[] = [
    [DEADLINE_LABEL, EXTENDED_LABEL],
    [HERO_PILL, pill(EXTENDED_LABEL)],
    ['data-deadline-at="2026-12-11T14:00:00+09:00"', 'data-deadline-at="2027-01-01T00:00:00+09:00"'],
    ['<p class="countdown-caption"><span>신규 등록 마감까지</span><span>12월 11일 오후 2시</span></p>',
        '<p class="countdown-caption"><span>특별 연장 마감까지</span><span>12월 31일 밤 11시 59분</span></p>'],
    ['aria-label="신규 등록 마감까지 남은 시간"', 'aria-label="특별 연장 마감까지 남은 시간"'],
    ['<p class="overline">신규 등록 마감 임박</p>', '<p class="overline">신규 등록 특별 연장</p>'],
    [MISSED_TITLE, '<h2 id="missed-title">12월 31일까지,<br>신규 등록을 특별 연장했어요<br><em>지금 등록해야 알 수 있어요</em></h2>'],
    [MISSED_BODY, '<p>체리는 신규 등록을 <b>12월 31일 밤 11시 59분까지 특별 연장</b>했어요. 그 뒤로는 당분간 새로 등록할 수 없어요. '
        + '등록하지 않으면 남친이 누구랑 맞팔하든 모르고 지나가요.</p>'],
    [WAITLIST_LEDE, '<p class="waitlist-lede">12월 31일 밤 11시 59분이 지나면 당분간 신규 등록을 받지 않아요.</p>'],
    [EARLYBIRD_FAQ, REGULAR_FAQ],
    [DOCK_LABEL, '<p class="dock-label"><span class="dock-when">12월 31일까지</span> <span class="dock-deal">신규 등록 특별 연장</span></p>'],
];

/** The same source once no deadline is named any more: the copy from before the deadline, without a countdown. */
export const OPEN_COPY: readonly (readonly [from: string, to: string])[] = [
    [` ${DEADLINE_LABEL}.">`, '">'],
    [` · ${DEADLINE_LABEL}">`, '">'],
    [`체리 캐릭터와 ${DEADLINE_LABEL}">`, '체리 캐릭터와 새 맞팔이 생기면 바로 알려드려요">'],
    [LABEL_PILL, ''],
    [HERO_PILL, ''],
    ['\n          <p class="overline">신규 등록 마감 임박</p>', ''],
    [MISSED_TITLE, '<h2 id="missed-title">체리는 언제 닫힐지 몰라요<br><em>지금 등록해야 알 수 있어요</em></h2>'],
    [MISSED_BODY, '<p>체리는 예고 없이 신규 등록을 닫을 수 있어요. 등록하지 않으면 남친이 누구랑 맞팔하든 모르고 지나가요.</p>'],
    [WAITLIST_LEDE, '<p class="waitlist-lede">남친이 맞팔하자마자 누군지 카톡으로 알려드려요.</p>'],
    [EARLYBIRD_FAQ, REGULAR_FAQ],
    [DOCK_LABEL, '<p class="dock-label"><span class="dock-when">남친이 맞팔하자마자</span> <span class="dock-deal">누군지 알려드려요</span></p>'],
];

/** The countdown boards (hero and floating bar) sit between these markers in the landing source. */
const COUNTDOWN_BLOCK = /\n[ \t]*<!-- deadline-countdown -->[\s\S]*?<!-- \/deadline-countdown -->/g;

/** The landing source for a phase, before the variant swaps. */
export function landingCopyFor(html: string, phase: CherryLandingPhase): string {
    if (phase === 'deadline') return html;
    if (phase === 'extended') return EXTENDED_COPY.reduce((page, [from, to]) => page.replaceAll(from, to), html);
    return OPEN_COPY.reduce((page, [from, to]) => page.replaceAll(from, to), html.replace(COUNTDOWN_BLOCK, ''));
}

/** After the variant swaps: each phase has its own share cards, so a crawler never keeps a card past its moment. */
export function shareImagesFor(html: string, phase: CherryLandingPhase): string {
    if (phase === 'deadline') return html;
    return html.replace(/https:\/\/yeosachin\.com\/cherry\/og-closing(-crush|-ex)?\.jpg/g, (_, arm: string | undefined) =>
        phase === 'extended' ? `https://yeosachin.com/cherry/og-extended${arm ?? ''}.jpg` : `https://yeosachin.com/cherry/og${arm ?? ''}-regular.jpg`);
}

/**
 * The CDN keeps a phase's page no later than the moment it ends: in the last 65 minutes (300s fresh plus 3600s
 * stale) before each switch the max-age is the whole seconds left, and the last second is not cached at all.
 */
export function cherryLandingCacheControl(now = Date.now()): string {
    const next = [CHERRY_EARLYBIRD_ENDS_AT, CHERRY_EXTENDED_DEADLINE_AT].find(at => at > now);
    const leftMs = next === undefined ? Infinity : next - now;
    if (leftMs >= 3_900_000) return 'public, s-maxage=300, stale-while-revalidate=3600';
    if (leftMs < 1000) return 'private, no-store';
    return `public, s-maxage=${Math.min(300, Math.floor(leftMs / 1000))}`;
}
